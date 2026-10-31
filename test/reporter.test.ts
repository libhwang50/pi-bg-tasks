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

test('report = "turn" adds one status block per turn while a task runs', () => {
	const h = harness({ report: "turn" });
	const task = h.start("npm run build");
	const drafts = h.reporter.turnDrafts();
	assert.equal(drafts.length, 1);
	assert.equal(drafts[0]?.customType, STATUS_MESSAGE_TYPE);
	assert.equal(drafts[0]?.display, false, "repeated status blocks stay out of the visible transcript");
	assert.match(String(drafts[0]?.content), /bg-1 running/);

	// Nothing to report once the task list is empty of interesting state.
	h.registry.finish(task, { status: "completed", exitCode: 0 });
	h.registry.markReported([task]);
	assert.deepEqual(h.reporter.turnDrafts(), []);
});

test('report = "settle" stays quiet during the run', () => {
	const h = harness({ report: "settle" });
	h.start("npm run build");
	assert.deepEqual(h.reporter.turnDrafts(), [], "no per-turn spam in settle mode");
});

test("settle always delivers finished results and asks for one continuation", () => {
	const h = harness({ report: "settle" });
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

test("settle reports still-running tasks without forcing another turn", () => {
	const h = harness({ report: "settle" });
	h.start("npm run dev");
	const report = h.reporter.settleReport({ canContinue: true });
	assert.equal(report.drafts.length, 1);
	assert.match(String(report.drafts[0]?.content), /bg-1 running/);
	assert.equal(report.requestContinue, false, "waiting must not keep the agent spinning");
});

test("reportRunning=false hides running tasks but still delivers results", () => {
	const h = harness({ report: "settle", reportRunning: false });
	const task = h.start("npm run dev");
	assert.deepEqual(h.reporter.settleReport({ canContinue: true }).drafts, []);
	h.registry.finish(task, { status: "killed", exitCode: null });
	const report = h.reporter.settleReport({ canContinue: true });
	assert.equal(report.drafts.length, 1);
	assert.match(String(report.drafts[0]?.content), /bg-1 stopped/);
});

test("continuations are bounded per run", () => {
	const h = harness({ report: "settle" }, 1);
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
	const h = harness({ report: "settle" });
	const task = h.start("npm test");
	h.registry.finish(task, { status: "completed", exitCode: 0 });
	const report = h.reporter.settleReport({ canContinue: false });
	assert.equal(report.drafts.length, 1);
	assert.equal(report.requestContinue, false);
});

test('report = "settle" says once per run that tasks are still running', () => {
	const h = harness({ report: "settle" });
	h.start("npm run build");
	assert.equal(h.reporter.settleReport({ canContinue: false }).drafts.length, 1);
	assert.deepEqual(h.reporter.settleReport({ canContinue: false }).drafts, [], "one run is told once");
	h.reporter.beginRun();
	assert.equal(h.reporter.settleReport({ canContinue: false }).drafts.length, 1, "a new run hears it again");
});

test("wake on hands over a finished task once, and nothing repeats it", () => {
	const h = harness({ report: "turn", wakeOnComplete: true });
	const task = h.start("npm test");
	assert.equal(h.reporter.wakeBatch(), undefined, "still running");
	h.registry.finish(task, { status: "completed", exitCode: 0 });
	const draft = h.reporter.wakeBatch();
	assert.ok(draft);
	assert.match(String(draft?.content), /bg-1 completed/);
	// Handed over as soon as it finished, so neither the turn block nor settle repeats it.
	assert.deepEqual(h.reporter.turnDrafts(), []);
	assert.deepEqual(h.reporter.settleReport({ canContinue: true }).drafts, []);
});

test("tasks that finish together are reported once, all of them", () => {
	const h = harness({ report: "off", wakeOnComplete: true });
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

test("wake off leaves finished results to the report mode", () => {
	const h = harness({ report: "settle", wakeOnComplete: false });
	const task = h.start("npm test");
	h.registry.finish(task, { status: "failed", exitCode: 7 });
	assert.equal(h.reporter.wakeBatch(), undefined, "nothing is volunteered on completion");
	const report = h.reporter.settleReport({ canContinue: true });
	assert.equal(report.drafts.length, 1, "settle is where the result lands instead");
	assert.equal(report.requestContinue, true);
});

test('report "off" with wake on stays quiet about running tasks', () => {
	const h = harness({ report: "off", wakeOnComplete: true });
	const task = h.start("npm test");
	assert.deepEqual(h.reporter.turnDrafts(), []);
	assert.deepEqual(h.reporter.settleReport({ canContinue: true }).drafts, []);
	h.registry.finish(task, { status: "completed", exitCode: 0 });
	assert.ok(h.reporter.wakeBatch(), "the finished result still reaches the model");
});

test("off and off is silent: nothing proactive at all", () => {
	const h = harness({ report: "off", wakeOnComplete: false });
	const task = h.start("npm test");
	h.registry.finish(task, { status: "failed", exitCode: 7 });
	assert.deepEqual(h.reporter.turnDrafts(), []);
	assert.deepEqual(h.reporter.settleReport({ canContinue: true }).drafts, []);
	assert.equal(h.reporter.wakeBatch(), undefined);
});

test("disabling the extension disables all reporting", () => {
	const h = harness({ report: "turn", enabled: false });
	h.start("npm test");
	assert.deepEqual(h.reporter.turnDrafts(), []);
	assert.deepEqual(h.reporter.settleReport({ canContinue: true }).drafts, []);
});

test("a task that never reached the background is never reported", () => {
	const h = harness({ report: "settle" });
	const quick = h.registry.create({ command: "ls", cwd: "/repo", source: "auto" });
	h.registry.finish(quick, { status: "completed", exitCode: 0 });
	const report = h.reporter.settleReport({ canContinue: true });
	assert.deepEqual(report.drafts, []);
	assert.equal(report.requestContinue, false);
});
