import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG, type BgConfig } from "../src/config.ts";
import { TaskRegistry } from "../src/registry.ts";
import { STATUS_MESSAGE_TYPE, StatusReporter } from "../src/reporter.ts";

function harness(overrides: Partial<BgConfig> = {}, maxContinuations?: number) {
	let clock = 0;
	const registry = new TaskRegistry({
		dir: mkdtempSync(join(tmpdir(), "pi-bg-report-")),
		now: () => {
			clock += 1000;
			return clock;
		},
	});
	let config: BgConfig = { ...DEFAULT_CONFIG, ...overrides };
	const reporter = new StatusReporter({
		getRegistry: () => registry,
		getConfig: () => config,
		...(maxContinuations === undefined ? {} : { maxContinuations }),
	});
	const start = (command: string) => {
		const task = registry.create({ command, cwd: "/repo", source: "auto" });
		registry.markDetached(task);
		return task;
	};
	return { registry, reporter, config, setConfig: (next: Partial<BgConfig>) => (config = { ...config, ...next }), start };
}

test('reportRunning = "turn" adds one status block per turn while a task runs', () => {
	const h = harness({ reportRunning: "turn", reportComplete: "off" });
	const task = h.start("npm run build");
	const { drafts, resultsAttached } = h.reporter.turnDrafts();
	assert.equal(resultsAttached, false, "a running block alone must not ask for another request");
	assert.equal(drafts.length, 1);
	assert.equal(drafts[0]?.customType, STATUS_MESSAGE_TYPE);
	assert.equal(drafts[0]?.display, false, "repeated status blocks stay out of the visible transcript");
	assert.match(String(drafts[0]?.content), /bg-1 running/);

	// Nothing to report once the task has finished and completions are off.
	h.registry.finish(task, { status: "completed", exitCode: 0 });
	assert.deepEqual(h.reporter.turnDrafts().drafts, []);
});

test('reportRunning = "settle" stays quiet during the run', () => {
	const h = harness({ reportRunning: "settle" });
	h.start("npm run build");
	assert.deepEqual(h.reporter.turnDrafts().drafts, [], "no per-turn spam in settle mode");
});

test("reportComplete = settle delivers finished results and asks for one continuation", () => {
	const h = harness({ reportRunning: "off", reportComplete: "settle" });
	const task = h.start("npm test");
	h.registry.appendOutput(task, Buffer.from("1 test passed\n"));
	h.registry.finish(task, { status: "failed", exitCode: 1 });

	const first = h.reporter.settleReport({ canContinue: true });
	assert.equal(first.drafts.length, 1);
	assert.equal(first.drafts[0]?.display, true, "the result is visible to the user too");
	assert.match(String(first.drafts[0]?.content), /bg-1 failed \(exit 1\)/);
	assert.equal(first.requestContinue, true);

	// The same result is never delivered twice, so the next settle adds nothing and loops cannot form.
	const second = h.reporter.settleReport({ canContinue: true });
	assert.deepEqual(second.drafts, []);
	assert.equal(second.requestContinue, false);
});

test("reportRunning = settle reports still-running tasks without forcing another turn", () => {
	const h = harness({ reportRunning: "settle", reportComplete: "off" });
	h.start("npm run dev");
	const report = h.reporter.settleReport({ canContinue: true });
	assert.equal(report.drafts.length, 1);
	assert.match(String(report.drafts[0]?.content), /bg-1 running/);
	assert.equal(report.requestContinue, false, "waiting must not keep the agent spinning");
});

test("the running and finished reports are independent when both are at settle", () => {
	const h = harness({ reportRunning: "settle", reportComplete: "settle" });
	const finished = h.start("npm test");
	const running = h.start("npm run dev");
	h.registry.finish(finished, { status: "completed", exitCode: 0 });

	const report = h.reporter.settleReport({ canContinue: true });
	assert.equal(report.drafts.length, 2, "one notice for the result and one status block for the running task");
	assert.match(String(report.drafts[0]?.content), /bg-1 completed/);
	assert.match(String(report.drafts[1]?.content), /bg-2 running/);
	assert.equal(report.requestContinue, true);
	void running;
});

test("reportRunning off hides running tasks but reportComplete still delivers results", () => {
	const h = harness({ reportRunning: "off", reportComplete: "settle" });
	const task = h.start("npm run dev");
	assert.deepEqual(h.reporter.settleReport({ canContinue: true }).drafts, []);
	h.registry.finish(task, { status: "killed", exitCode: null });
	const report = h.reporter.settleReport({ canContinue: true });
	assert.equal(report.drafts.length, 1);
	assert.match(String(report.drafts[0]?.content), /bg-1 stopped/);
});

test("continuations are bounded per run", () => {
	const h = harness({ reportComplete: "settle", reportRunning: "off" }, 1);
	const a = h.start("one");
	h.registry.finish(a, { status: "completed", exitCode: 0 });
	assert.equal(h.reporter.settleReport({ canContinue: true }).requestContinue, true);
	h.reporter.beginRun();
	const b = h.start("two");
	h.registry.finish(b, { status: "completed", exitCode: 0 });
	assert.equal(h.reporter.settleReport({ canContinue: true }).requestContinue, true);
	const c = h.start("three");
	h.registry.finish(c, { status: "completed", exitCode: 0 });
	assert.equal(h.reporter.settleReport({ canContinue: true }).requestContinue, false);
});

test("no continuation is requested when the context has no room", () => {
	const h = harness({ reportComplete: "settle" });
	const task = h.start("npm test");
	h.registry.finish(task, { status: "completed", exitCode: 0 });
	const report = h.reporter.settleReport({ canContinue: false });
	assert.equal(report.drafts.length, 1);
	assert.equal(report.requestContinue, false);
});

test('reportRunning = "settle" says once per run that tasks are still running', () => {
	const h = harness({ reportRunning: "settle", reportComplete: "off" });
	h.start("npm run build");
	assert.equal(h.reporter.settleReport({ canContinue: false }).drafts.length, 1);
	assert.deepEqual(h.reporter.settleReport({ canContinue: false }).drafts, [], "one run is told once");
	h.reporter.beginRun();
	assert.equal(h.reporter.settleReport({ canContinue: false }).drafts.length, 1, "a new run hears it again");
});

test('reportComplete = "turn" reports a finished task at the end of a turn', () => {
	const h = harness({ reportComplete: "turn", reportRunning: "off" });
	const task = h.start("npm test");
	assert.deepEqual(h.reporter.turnDrafts().drafts, [], "nothing finished yet");
	h.registry.finish(task, { status: "completed", exitCode: 0 });
	const first = h.reporter.turnDrafts();
	assert.equal(first.drafts.length, 1);
	assert.match(String(first.drafts[0]?.content), /bg-1 completed/);
	assert.equal(first.resultsAttached, true, "a result needs the request that reads it");
	const again = h.reporter.turnDrafts();
	assert.deepEqual(again.drafts, [], "the result is not repeated");
	assert.equal(again.resultsAttached, false, "so it cannot ask twice");
	assert.equal(h.reporter.wakeBatch(), undefined, "turn does not wake a follow-up turn");
});

test("reportComplete = settle hands over a finished task once, and nothing repeats it", () => {
	const h = harness({ reportComplete: "settle", reportRunning: "turn" });
	const task = h.start("npm test");
	assert.equal(h.reporter.wakeBatch(), undefined, "still running");
	h.registry.finish(task, { status: "completed", exitCode: 0 });
	const draft = h.reporter.wakeBatch();
	assert.ok(draft);
	assert.match(String(draft?.content), /bg-1 completed/);
	// Handed over as soon as it finished, so neither the turn block nor settle repeats it.
	assert.deepEqual(h.reporter.turnDrafts().drafts, []);
	assert.deepEqual(h.reporter.settleReport({ canContinue: true }).drafts, []);
});

test("tasks that finish together are reported once, all of them", () => {
	const h = harness({ reportComplete: "settle", reportRunning: "off" });
	const tests = h.start("npm test");
	const build = h.start("npm run build");
	const make = h.start("make -j8");
	h.registry.finish(tests, { status: "completed", exitCode: 0 });
	h.registry.finish(build, { status: "failed", exitCode: 2 });
	h.registry.finish(make, { status: "killed", note: "stopped by the user" });

	const draft = h.reporter.wakeBatch();
	assert.ok(draft, "one message for the whole batch");
	const text = String(draft?.content);
	assert.match(text, /3 background tasks finished since the last report/);
	for (const id of ["bg-1", "bg-2", "bg-3"]) {
		assert.match(text, new RegExp(id), "every finished task is named");
	}
	assert.deepEqual((draft?.details as { taskIds: string[] } | undefined)?.taskIds, ["bg-1", "bg-2", "bg-3"]);

	// The batch is spent: a later finish is reported on its own, without repeating the old results.
	const later = h.start("npm run lint");
	h.registry.finish(later, { status: "completed", exitCode: 0 });
	const next = String(h.reporter.wakeBatch()?.content ?? "");
	assert.match(next, /Background task bg-4 completed/);
	assert.doesNotMatch(next, /npm run build/, "the earlier batch is not repeated");
	assert.equal(h.reporter.wakeBatch(), undefined, "nothing is left to report");
});

test("reportComplete off leaves finished results quiet", () => {
	const h = harness({ reportComplete: "off", reportRunning: "settle" });
	const task = h.start("npm test");
	h.registry.finish(task, { status: "failed", exitCode: 7 });
	assert.equal(h.reporter.wakeBatch(), undefined, "nothing is volunteered on completion");
	assert.deepEqual(h.reporter.settleReport({ canContinue: true }).drafts, [], "no finished notice either");
});

test("off and off is silent: nothing proactive at all", () => {
	const h = harness({ reportRunning: "off", reportComplete: "off" });
	const task = h.start("npm test");
	h.registry.finish(task, { status: "failed", exitCode: 7 });
	assert.deepEqual(h.reporter.turnDrafts().drafts, []);
	assert.deepEqual(h.reporter.settleReport({ canContinue: true }).drafts, []);
	assert.equal(h.reporter.wakeBatch(), undefined);
});

test("disabling the extension disables all reporting", () => {
	const h = harness({ reportRunning: "turn", reportComplete: "settle", enabled: false });
	h.start("npm test");
	assert.deepEqual(h.reporter.turnDrafts().drafts, []);
	assert.deepEqual(h.reporter.settleReport({ canContinue: true }).drafts, []);
	assert.equal(h.reporter.wakeBatch(), undefined);
});

test("the two display switches decide who else sees a block", () => {
	const visible = harness({ reportRunning: "turn", reportComplete: "turn", displayRunning: true, displayComplete: true });
	visible.start("npm run build");
	const shown = visible.reporter.turnDrafts().drafts;
	assert.equal(shown.length, 1);
	assert.equal(shown[0]?.display, true, "the running block is in the transcript as well");

	const hidden = harness({ reportRunning: "settle", reportComplete: "settle", displayRunning: false, displayComplete: false });
	const task = hidden.start("npm test");
	hidden.registry.finish(task, { status: "completed", exitCode: 0 });
	const quiet = hidden.reporter.settleReport({ canContinue: true });
	assert.equal(quiet.drafts.length, 1, "the model is still told");
	assert.equal(quiet.drafts[0]?.display, false, "the transcript is not");
});

test('a running task never extends the run, whichever running mode is on', () => {
	for (const reportRunning of ["turn", "settle"] as const) {
		const h = harness({ reportRunning, reportComplete: "off" });
		h.start("npm run build");
		assert.equal(h.reporter.settleReport({ canContinue: true }).requestContinue, false, `${reportRunning} does not ask for more`);
		h.reporter.beginRun();
		assert.equal(h.reporter.settleReport({ canContinue: true }).requestContinue, false, `${reportRunning} does not loop`);
		assert.ok(h.reporter.turnDrafts().drafts.length <= 1, `${reportRunning} adds at most one block per turn`);
	}
});

test('reportComplete = "turn" also reaches a model that has already settled', () => {
	const h = harness({ reportComplete: "turn", reportRunning: "off" });
	const task = h.start("npm test");
	// The run settled without ever reaching a turn boundary that could carry the result.
	h.registry.finish(task, { status: "completed", exitCode: 0 });
	const draft = h.reporter.wakeBatch();
	assert.ok(draft, "the result is not stranded until some later request");
	assert.match(String(draft?.content), /bg-1 completed/);
	assert.deepEqual(h.reporter.turnDrafts().drafts, [], "and it is not delivered twice");
});

test("a task that never reached the background is never reported", () => {
	const h = harness({ reportComplete: "settle" });
	const quick = h.registry.create({ command: "ls", cwd: "/repo", source: "auto" });
	h.registry.finish(quick, { status: "completed", exitCode: 0 });
	const report = h.reporter.settleReport({ canContinue: true });
	assert.deepEqual(report.drafts, []);
	assert.equal(report.requestContinue, false);
});
