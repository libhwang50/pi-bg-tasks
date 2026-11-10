import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG } from "../src/config.ts";
import { backgroundNotice, completionNotice, completionReport, formatDuration, oneLine, statusBlock, widgetLines } from "../src/format.ts";
import { TaskRegistry, type BgTask } from "../src/registry.ts";

function registry(): TaskRegistry {
	let clock = Date.now();
	return new TaskRegistry({
		dir: mkdtempSync(join(tmpdir(), "pi-bg-format-")),
		now: () => {
			clock += 1000;
			return clock;
		},
	});
}

function makeTask(store: TaskRegistry, command: string): BgTask {
	const task = store.create({ command, cwd: "/repo", source: "auto" });
	store.markDetached(task);
	return task;
}

test("durations stay readable and short", () => {
	assert.equal(formatDuration(0.4), "0s");
	assert.equal(formatDuration(12), "12s");
	assert.equal(formatDuration(75), "1m15s");
	assert.equal(formatDuration(3600 + 120), "1h02m");
});

test("oneLine keeps the last non-empty line, without escapes", () => {
	assert.equal(oneLine("first\nsecond\n\u001b[?25l\u001b[1;32mworking\u001b[0m\n\n"), "working");
	assert.equal(oneLine("0123456789", 6), "01234…");
	assert.equal(oneLine("", 20), "");
});

test("the status block lists tasks with their state, log path, and a next step", () => {
	const store = registry();
	const running = makeTask(store, "npm run build");
	store.appendOutput(running, Buffer.from("build step 1\ncompiling 42%\n"));
	const finished = makeTask(store, "npm test");
	store.appendOutput(finished, Buffer.from("2 tests passed\n"));
	store.finish(finished, { status: "completed", exitCode: 0 });

	const text = statusBlock({
		tasks: [running, finished],
		config: { ...DEFAULT_CONFIG, statusTailBytes: 200 },
		registry: store,
		now: Date.now(),
	});
	assert.match(text, /bg-1 running/);
	assert.match(text, /bg-2 completed exit=0/);
	assert.match(text, /last output: compiling 42%/);
	assert.ok(text.includes(finished.outputPath));
	assert.match(text, /even if you end this turn first/);
});

test("the status block obeys its own size limits", () => {
	const store = registry();
	const tasks: BgTask[] = [];
	for (let i = 0; i < 5; i += 1) tasks.push(makeTask(store, `cmd ${i}`));
	const text = statusBlock({
		tasks,
		config: { ...DEFAULT_CONFIG, statusMaxTasks: 2, statusTailBytes: 0 },
		registry: store,
		now: Date.now(),
	});
	assert.equal((text.match(/cmd \d/g) ?? []).length, 2);
	assert.match(text, /3 running tasks omitted/);
	assert.equal(text.includes("last output"), false);
});

test("finished tasks are never trimmed out of a status block", () => {
	const store = registry();
	const finished: BgTask[] = [];
	for (let i = 0; i < 4; i += 1) {
		const task = makeTask(store, `built ${i}`);
		store.finish(task, { status: "completed", exitCode: 0 });
		finished.push(task);
	}
	const running = [makeTask(store, "still going 0"), makeTask(store, "still going 1"), makeTask(store, "still going 2")];
	const text = statusBlock({
		tasks: [...running, ...finished],
		config: { ...DEFAULT_CONFIG, statusMaxTasks: 1 },
		registry: store,
		now: Date.now(),
	});
	for (let i = 0; i < 4; i += 1) {
		assert.match(text, new RegExp(`built ${i}`), "every finished task is listed");
	}
	assert.match(text, /still going 0/, "and one running row, the newest of them");
	assert.doesNotMatch(text, /still going 2/, "running rows are the ones kept short");
	assert.match(text, /2 running tasks omitted/);
});

test("one finished task keeps its own notice, several become one batched report", () => {
	const store = registry();
	const solo = makeTask(store, "npm test");
	store.finish(solo, { status: "completed", exitCode: 0 });
	assert.match(completionReport([solo], Date.now() + 30_000), /Background task bg-1 completed/);

	const build = makeTask(store, "npm run build");
	const tests = makeTask(store, "npm test");
	const make = makeTask(store, "make -j8");
	const batch = [build, tests, make];
	store.finish(build, { status: "completed", exitCode: 0 });
	store.finish(tests, { status: "failed", exitCode: 2 });
	store.finish(make, { status: "killed", note: "stopped by the user" });
	const text = completionReport(batch, Date.now() + 40_000);
	assert.match(text, /3 background tasks finished since the last report/);
	for (const id of ["bg-2", "bg-3", "bg-4"]) {
		assert.ok(text.includes(id), `the report names ${id}`);
	}
	assert.match(text, /bg-3 failed exit=2/);
	assert.ok(text.includes(make.outputPath), "and names where each log is");
	assert.match(text, /passing any id above/);
	assert.equal(completionReport([], Date.now()), "");
});

test("notices carry the task id, the log path, and no invented result", () => {
	const store = registry();
	const running = makeTask(store, "npm run build");
	const notice = backgroundNotice(running, Date.now() + 25_000);
	assert.match(notice, /task id bg-1/);
	assert.ok(notice.includes(running.outputPath));

	store.appendOutput(running, Buffer.from("ok\n"));
	store.finish(running, { status: "failed", exitCode: 1 });
	const done = completionNotice(running, Date.now() + 30_000);
	assert.match(done, /bg-1 failed \(exit 1\)/);
	assert.match(done, /read it with bg_output/);
});

test("an immediate background says so instead of claiming it waited", () => {
	const store = registry();
	const asked = store.create({ command: "npm run dev", cwd: "/repo", source: "model" });
	store.markDetached(asked);
	const notice = backgroundNotice(asked, Date.now() + 1_000);
	assert.match(notice, /started in background as asked, task id bg-1/);
	assert.equal(notice.includes("still running after"), false);
	assert.match(notice, /log file: .*bg-1\.log/);

	const automatic = makeTask(store, "npm run build");
	assert.match(backgroundNotice(automatic, Date.now() + 25_000), /still running after .* — moved to background/);
});

test("the notice and the status block say whether a finished task announces itself", () => {
	const store = registry();
	const task = makeTask(store, "npm run build");
	const settle = backgroundNotice(task, Date.now() + 5_000, "settle");
	assert.match(settle, /this call is not tied to it/);
	assert.match(settle, /even if you end this turn first/);
	assert.match(settle, /Do not poll it, wait for it, or run it again/);
	assert.match(backgroundNotice(task, Date.now() + 5_000, "turn"), /at the end of the current turn or as soon as it ends if you have already stopped/);
	assert.match(backgroundNotice(task, Date.now() + 5_000, "off"), /Nothing announces a backgrounded command when it ends/);
	for (const mode of ["settle", "turn", "off"] as const) {
		assert.match(backgroundNotice(task, Date.now() + 5_000, mode), /Task id for all three tools: "bg-1"/);
	}
	store.finish(task, { status: "completed", exitCode: 0 });

	const loud = statusBlock({ tasks: [task], config: DEFAULT_CONFIG, registry: store, now: Date.now() });
	assert.match(loud, /even if you end this turn first/);
	const turn = statusBlock({
		tasks: [task],
		config: { ...DEFAULT_CONFIG, reportComplete: "turn" },
		registry: store,
		now: Date.now(),
	});
	assert.match(turn, /at the end of the current turn/);
	const quiet = statusBlock({
		tasks: [task],
		config: { ...DEFAULT_CONFIG, reportComplete: "off" },
		registry: store,
		now: Date.now(),
	});
	assert.match(quiet, /Nothing announces a backgrounded command when it ends/);
	for (const text of [loud, turn, quiet]) {
		assert.equal(text.includes("bg_wait"), false, "there is no bg_wait tool any more");
	}
});

test("the widget shows running first and hides when there is nothing", () => {
	const store = registry();
	assert.deepEqual(widgetLines([], Date.now()), []);
	const running = makeTask(store, "npm run dev");
	const finished = makeTask(store, "npm test");
	store.finish(finished, { status: "completed", exitCode: 0 });
	const lines = widgetLines([finished, running], Date.now(), 3);
	assert.match(lines[0] ?? "", /1 running, 1 finished/);
	assert.match(lines[1] ?? "", /bg-1 \S+ npm run dev/);
});
