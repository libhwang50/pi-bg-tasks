import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createDetachedOperations, type DetachThreshold } from "../src/exec.ts";
import { TaskRegistry } from "../src/registry.ts";
import { FakeTimers, fakeInner, tick } from "./fakes.ts";


function setup(options: {
	threshold: DetachThreshold;
	backgroundTimeoutSec?: number;
	signal?: AbortSignal;
	timeout?: number;
}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-bg-exec-"));
	let clock = 0;
	const registry = new TaskRegistry({ dir, now: () => clock });
	const task = registry.create({ command: "npm test", cwd: "/repo", source: "auto" });
	const timers = new FakeTimers();
	const inner = fakeInner();
	const handle = createDetachedOperations({
		inner: inner.ops,
		registry,
		task,
		threshold: options.threshold,
		backgroundTimeoutSec: options.backgroundTimeoutSec,
		timers,
	});
	const seen: string[] = [];
	let settled: unknown = "pending";
	let failure: Error | undefined;
	const execPromise = handle.operations.exec!("npm test", "/repo", {
		onData: (data) => seen.push(data.toString()),
		signal: options.signal,
		timeout: options.timeout,
		env: {},
	});
	void execPromise.then(
		(result) => {
			settled = result;
		},
		(error: Error) => {
			failure = error;
		},
	);
	return {
		registry,
		task,
		inner,
		timers,
		handle,
		seen,
		get settled() {
			return settled;
		},
		get failure() {
			return failure;
		},
		dir,
	};
}

test("a fast command behaves exactly like the built-in tool", async () => {
	const run = setup({ threshold: 5000 });
	await tick();
	run.inner.write("hello\n");
	assert.deepEqual(run.seen, ["hello\n"], "partial output still streams to the tool");
	run.inner.finish(0);
	await tick();
	assert.deepEqual(run.settled, { exitCode: 0 });
	assert.equal(run.handle.isDetached(), false);
	assert.equal(run.task.status, "completed");
	assert.equal(run.task.exitCode, 0);
	assert.equal(run.timers.pending(), 0, "timers are cleaned up");
});

test("the wrapper owns the timeout and reports it as a timeout", async () => {
	const run = setup({ threshold: "never", timeout: 5 });
	await tick();
	assert.equal(run.inner.calls[0]?.hasTimeout, false, "the shell backend is not given a timeout");
	run.timers.advance(5000);
	await tick();
	assert.equal(run.handle.isDetached(), false);
	assert.equal(run.failure?.message, "timeout:5");
});

test("the turn's abort aborts a foreground command and is reported as an abort", async () => {
	const controller = new AbortController();
	const run = setup({ threshold: 5000, signal: controller.signal });
	await tick();
	controller.abort();
	await tick();
	assert.equal(run.handle.isDetached(), false);
	assert.equal(run.failure?.message, "aborted");
	assert.equal(run.task.status, "aborted");
});

test("a command that outlives the threshold is detached and keeps running", async () => {
	const run = setup({ threshold: 2000 });
	await tick();
	run.inner.write("building 10%\n");
	run.timers.advance(2000);
	await tick();

	assert.equal(run.handle.isDetached(), true);
	assert.deepEqual(run.settled, { exitCode: 0 }, "the tool call finishes with a placeholder exit code");
	assert.equal(run.task.status, "running");
	assert.ok(run.task.detachedAt !== null);

	// Output keeps flowing to the log, and no longer to the finished tool call.
	run.inner.write("building 60%\n");
	assert.match(readFileSync(run.task.outputPath, "utf8"), /building 60%/);
	assert.deepEqual(run.seen, ["building 10%\n"], "the tool call no longer receives updates");

	run.inner.finish(3);
	await tick();
	assert.equal(run.task.status, "failed");
	assert.equal(run.task.exitCode, 3);
});

test("a detached task is not killed when the turn that started it is aborted", async () => {
	const controller = new AbortController();
	const run = setup({ threshold: 1000, signal: controller.signal });
	await tick();
	run.timers.advance(1000);
	await tick();
	assert.equal(run.handle.isDetached(), true);
	controller.abort();
	await tick();
	assert.equal(run.task.status, "running", "a background task survives the turn being aborted");
	run.inner.finish(0);
	await tick();
	assert.equal(run.task.status, "completed");
});

test("killing a detached task records it as killed", async () => {
	const run = setup({ threshold: 1000 });
	await tick();
	run.timers.advance(1000);
	await tick();
	run.registry.requestKill(run.task, "user asked");
	await tick();
	assert.equal(run.task.status, "killed");
	assert.equal(run.task.note, "user asked");
});

test("a background time limit stops a detached task and records a timeout", async () => {
	const run = setup({ threshold: 1000, backgroundTimeoutSec: 4 });
	await tick();
	run.timers.advance(1000);
	await tick();
	assert.equal(run.task.status, "running");
	run.timers.advance(4000);
	await tick();
	assert.equal(run.task.status, "timeout");
	assert.match(run.task.note ?? "", /background time limit of 4s/);
});

test('"now" detaches immediately, before the command has produced anything', async () => {
	const run = setup({ threshold: "immediate" });
	await tick();
	assert.equal(run.handle.isDetached(), true);
	assert.deepEqual(run.settled, { exitCode: 0 });
	assert.equal(run.task.status, "running");
	run.inner.finish(0);
	await tick();
	assert.equal(run.task.status, "completed");
});

test("a spawn error is recorded as an error and rethrown unchanged", async () => {
	const run = setup({ threshold: 5000 });
	await tick();
	run.inner.reject(new Error("Working directory does not exist: /repo"));
	await tick();
	assert.equal(run.failure?.message, "Working directory does not exist: /repo");
	assert.equal(run.task.status, "error");
	assert.match(run.task.note ?? "", /Working directory/);
});
