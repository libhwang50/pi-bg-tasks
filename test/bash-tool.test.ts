/**
 * End-to-end for the tool itself: the real Pi bash implementation, a fake shell backend, and an
 * in-memory clock. This is what proves the wrapper keeps built-in behaviour for everything except the
 * moment a command is detached.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createBackgroundingBashTool } from "../src/bash-tool.ts";
import { DEFAULT_CONFIG, type BgConfig } from "../src/config.ts";
import { TaskRegistry } from "../src/registry.ts";
import { FakeTimers, fakeInner, tick } from "./fakes.ts";

const cwd = process.cwd();

const contextStub = {
	cwd,
	model: undefined,
	thinkingLevel: undefined,
	sessionManager: { getSessionId: () => "unit-test", getSessionFile: () => undefined },
};

function setup(options: { config?: Partial<BgConfig> } = {}) {
	let config: BgConfig = { ...DEFAULT_CONFIG, ...options.config };
	const registry = new TaskRegistry({ dir: mkdtempSync(join(tmpdir(), "pi-bg-tool-")) });
	const inner = fakeInner();
	const timers = new FakeTimers();
	const tool = createBackgroundingBashTool({
		getRegistry: () => registry,
		getConfig: () => config,
		operations: inner.ops,
		timers,
	});
	const call = (params: { command: string; timeout?: number; background?: "auto" | "now" | "never" }) => {
		const promise = tool.execute("call-1", params, undefined, undefined, contextStub as never);
		let settled: unknown = "pending";
		void promise.then(
			(result) => {
				settled = result;
			},
			(error: unknown) => {
				settled = { thrown: error };
			},
		);
		return {
			promise,
			get settled() {
				return settled as never;
			},
		};
	};
	return { registry, inner, timers, call, setConfig: (next: Partial<BgConfig>) => (config = { ...config, ...next }) };
}

test("the replacement keeps the built-in name and tells the model what changed", () => {
	const { call } = setup();
	void call;
	const tool = createBackgroundingBashTool({
		getRegistry: () => new TaskRegistry({ dir: mkdtempSync(join(tmpdir(), "pi-bg-desc-")) }),
		getConfig: () => ({ ...DEFAULT_CONFIG, backgroundAfterSec: 12 }),
	});
	assert.equal(tool.name, "bash");
	assert.match(tool.description, /still running after 12s .*moved to the background/);
	assert.match(tool.description, /background="now"/);
	assert.ok(tool.promptSnippet?.includes("Execute bash commands"));
	assert.ok(
		tool.promptGuidelines?.some((line) => /do not run it again/i.test(line)),
		"the guidelines teach the model not to re-run backgrounded commands",
	);
});

test("a command that finishes in time behaves exactly like the built-in tool", async () => {
	const run = setup();
	const call = run.call({ command: "echo hi" });
	await tick();
	run.inner.write("hi\n");
	run.inner.finish(0);
	const result = await call.promise;
	assert.equal(result.isError, undefined);
	assert.match(JSON.stringify(result.content), /hi/);
	assert.equal(result.structuredContent?.backgrounded, false);
	assert.equal(result.structuredContent?.exit_code, 0);
	assert.deepEqual(run.registry.stats(), { total: 0, running: 0, terminal: 0 }, "no task is left behind");
});

test("a command that runs too long is detached and keeps its partial output", async () => {
	const run = setup({ config: { backgroundAfterSec: 2 } });
	const call = run.call({ command: "npm run build" });
	await tick();
	run.inner.write("build started\ncompiling 40%\n");
	run.timers.advance(2000);
	const result = await call.promise;

	assert.equal(result.isError, false, "a running command is not an error");
	const text = result.content.map((part) => part.text ?? "").join("");
	assert.match(text, /compiling 40%/);
	assert.match(text, /moved to background, task id bg-1/);
	assert.match(text, /log file: .*bg-1\.log/);
	assert.equal(result.structuredContent?.backgrounded, true);
	assert.equal(result.structuredContent?.task_id, "bg-1");
	assert.equal(result.structuredContent?.exit_code, undefined, "no exit code is invented");
	assert.equal(typeof result.structuredContent?.output === "string" && result.structuredContent.output.includes("compiling 40%"), true);

	const task = run.registry.get("bg-1");
	assert.ok(task);
	assert.equal(task.status, "running");
	assert.equal(task.command, "npm run build");

	// The process is still owned by the extension after the tool call is over.
	run.inner.write("build ok\n");
	run.inner.finish(0);
	await tick();
	assert.equal(task.status, "completed");
	assert.equal(task.exitCode, 0);
});

test("the task limit counts running tasks, not finished ones", async () => {
	const run = setup({ config: { backgroundAfterSec: 2, maxTasks: 1 } });
	const finished = run.registry.create({ command: "make", cwd, source: "auto" });
	run.registry.markDetached(finished);
	run.registry.finish(finished, { status: "completed", exitCode: 0 });

	// A task has already finished in this session, so the one slot is free.
	const first = run.call({ command: "npm run build" });
	await tick();
	run.timers.advance(2000);
	const detached = await first.promise;
	assert.equal(detached.structuredContent?.backgrounded, true, "a finished task does not hold a slot");

	// Now one task is running, which is the limit, so the next command waits in the foreground.
	const second = run.call({ command: "npm test" });
	await tick();
	run.timers.advance(2000);
	run.inner.finish(0);
	const foreground = await second.promise;
	assert.equal(foreground.structuredContent?.backgrounded, false, "the running command is what fills the limit");
	assert.equal(run.inner.calls.length, 2, "both commands really ran");
});

test('background="now" detaches before the command has done anything', async () => {
	const run = setup();
	const call = run.call({ command: "npm run dev", background: "now" });
	await tick();
	const result = await call.promise;
	assert.equal(result.structuredContent?.backgrounded, true);
	assert.match(result.content.map((part) => part.text ?? "").join(""), /task id bg-1/);
	assert.equal(run.registry.get("bg-1")?.status, "running");
	assert.equal(run.inner.calls.length, 1);
});

test('background="never" waits past the threshold like the built-in tool', async () => {
	const run = setup({ config: { backgroundAfterSec: 1 } });
	const call = run.call({ command: "sleep 5", background: "never" });
	await tick();
	run.timers.advance(10_000);
	await tick();
	assert.equal(call.settled, "pending", "the call is still waiting for the command");
	run.inner.write("done\n");
	run.inner.finish(0);
	const result = await call.promise;
	assert.equal(result.structuredContent?.backgrounded, false);
	assert.deepEqual(run.registry.stats(), { total: 0, running: 0, terminal: 0 });
});

test("a neverBackground command never detaches", async () => {
	const run = setup({ config: { backgroundAfterSec: 1, neverBackground: ["^tail -f"] } });
	const call = run.call({ command: "tail -f log" });
	await tick();
	run.timers.advance(5000);
	await tick();
	assert.equal(call.settled, "pending");
	run.inner.finish(0);
	const result = await call.promise;
	assert.equal(result.structuredContent?.backgrounded, false);
});

test("a failing foreground command keeps the built-in error result", async () => {
	const run = setup();
	const call = run.call({ command: "false" });
	await tick();
	run.inner.write("boom\n");
	run.inner.finish(1);
	const result = await call.promise;
	assert.equal(result.isError, true);
	assert.match(result.content.map((part) => part.text ?? "").join(""), /exited with code 1/);
	assert.equal(result.structuredContent?.exit_code, 1);
	assert.equal(result.structuredContent?.backgrounded, false);
});

test("a foreground timeout keeps the built-in timeout message", async () => {
	const run = setup();
	const call = run.call({ command: "sleep 100", timeout: 3 });
	await tick();
	run.timers.advance(3000);
	// The built-in tool reports timeouts as a failed call that carries the output so far.
	let message = "";
	try {
		await call.promise;
		assert.fail("expected the tool call to fail");
	} catch (error) {
		message = error instanceof Error ? error.message : String(error);
	}
	assert.match(message, /Command timed out after 3 seconds/);
	assert.deepEqual(run.registry.stats(), { total: 0, running: 0, terminal: 0 }, "no task or log is left behind");
});

test("disabled extension leaves bash behaviour untouched", async () => {
	const run = setup({ config: { enabled: false, backgroundAfterSec: 1 } });
	const call = run.call({ command: "sleep 5" });
	await tick();
	run.timers.advance(10_000);
	await tick();
	assert.equal(call.settled, "pending");
	const logDir = run.registry.dir;
	run.inner.finish(0);
	await call.promise;
	assert.deepEqual(run.registry.stats(), { total: 0, running: 0, terminal: 0 });
	assert.equal(existsSync(join(logDir, "bg-1.log")), false);
});
