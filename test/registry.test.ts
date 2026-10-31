import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { isTerminal, TaskRegistry } from "../src/registry.ts";

function makeRegistry(overrides = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-bg-registry-"));
	const registry = new TaskRegistry({ dir, now: () => 1_000, ...overrides });
	return { registry, dir };
}

test("tasks get sequential ids and their own log file", () => {
	const { registry } = makeRegistry();
	const a = registry.create({ command: "npm test", cwd: "/tmp", source: "auto" });
	const b = registry.create({ command: "npm run build", cwd: "/tmp", source: "model" });
	assert.equal(a.id, "bg-1");
	assert.equal(b.id, "bg-2");
	assert.ok(a.outputPath.endsWith("bg-1.log"));
	registry.appendOutput(a, Buffer.from("hello\n"));
	assert.equal(readFileSync(a.outputPath, "utf8"), "hello\n");
	assert.equal(a.status, "running");
});

test("a detached command's log file exists even if it never prints anything", () => {
	const { registry, dir } = makeRegistry();
	const silent = registry.create({ command: "sleep 40", cwd: "/tmp", source: "auto" });
	assert.equal(existsSync(join(dir, "bg-1.log")), false, "a foreground command leaves nothing behind");
	registry.markDetached(silent);
	assert.ok(existsSync(silent.outputPath), "the path named in the tool result must be readable");
	assert.equal(readFileSync(silent.outputPath, "utf8"), "");
	const tail = registry.readTail(silent, 100);
	assert.equal(tail.text, "");
	assert.equal(tail.truncated, false);
});

test("ids can be addressed by full name, bare number, and unique suffix", () => {
	const { registry } = makeRegistry();
	const a = registry.create({ command: "one", cwd: "/tmp", source: "auto" });
	registry.create({ command: "two", cwd: "/tmp", source: "auto" });
	assert.equal(registry.get("bg-1"), a);
	assert.equal(registry.get("1"), a);
	assert.equal(registry.get("#bg-1"), a);
	assert.equal(registry.get("nope"), undefined);
});

test("readTail returns the end of the log and reports truncation", () => {
	const { registry } = makeRegistry();
	const task = registry.create({ command: "seq", cwd: "/tmp", source: "auto" });
	registry.appendOutput(task, Buffer.from("line 1\nline 2\nline 3\n"));
	const tail = registry.readTail(task, 8);
	assert.ok(tail.truncated);
	assert.match(tail.text, /line [23]\n$/);
	assert.equal(registry.readTail(task, 4096).truncated, false);
});

test("readTail never starts in the middle of a multi-byte character", () => {
	const { registry, dir } = makeRegistry();
	const task = registry.create({ command: "printf", cwd: "/tmp", source: "auto" });
	// A run of ASCII bytes followed by a 3-byte character at the end, so a 2-byte tail cuts it in half.
	void dir;
	writeFileSync(task.outputPath, `${"a".repeat(100)}é\n`);
	const tail = registry.readTail(task, 2);
	assert.equal(tail.text, "\n", `unexpected tail: ${JSON.stringify(tail.text)}`);
	assert.equal(tail.text.includes("\uFFFD"), false);
	assert.equal(registry.readTail(task, 3).text, "é\n");
});

test("terminal results are reported once", () => {
	const { registry } = makeRegistry();
	const foreground = registry.create({ command: "ls", cwd: "/tmp", source: "auto" });
	registry.finish(foreground, { status: "completed", exitCode: 0 });
	assert.deepEqual(registry.unreportedTerminal(), [], "foreground tasks are never reported");
	const background = registry.create({ command: "npm test", cwd: "/tmp", source: "auto" });
	registry.markDetached(background);
	registry.finish(background, { status: "failed", exitCode: 2 });
	assert.deepEqual(
		registry.unreportedTerminal().map((task) => task.id),
		["bg-2"],
	);
	registry.markReported([background]);
	assert.deepEqual(registry.unreportedTerminal(), []);
	assert.equal(isTerminal(background.status), true);
	assert.equal(background.exitCode, 2);
	assert.ok(background.finishedAt !== null);
});

test("waitFor resolves when the task finishes", async () => {
	const { registry } = makeRegistry();
	const task = registry.create({ command: "sleep 1", cwd: "/tmp", source: "auto" });
	const waiting = registry.waitFor(task, 5000);
	registry.finish(task, { status: "completed", exitCode: 0 });
	assert.deepEqual(await waiting, { settled: true });
	const settledFirst = await registry.waitFor(task, 10);
	assert.deepEqual(settledFirst, { settled: true });
});

test("waitFor gives up after its own timeout", async () => {
	const { registry } = makeRegistry();
	const task = registry.create({ command: "sleep 100", cwd: "/tmp", source: "auto" });
	const started = Date.now();
	const result = await registry.waitFor(task, 20);
	assert.deepEqual(result, { settled: false });
	assert.ok(Date.now() - started < 2000);
});

test("requestKill asks the executor to stop and records why", () => {
	const { registry } = makeRegistry();
	const task = registry.create({ command: "watch", cwd: "/tmp", source: "auto" });
	let aborted = false;
	task.abort = () => {
		aborted = true;
		registry.finish(task, { status: "killed", note: task.note });
	};
	assert.equal(registry.requestKill(task, "stopped with bg_kill"), true);
	assert.equal(aborted, true);
	assert.equal(task.status, "killed");
	assert.equal(registry.requestKill(task), false, "already terminal");
});

test("finished tasks stay listed but do not hold a background slot", () => {
	const { registry } = makeRegistry();
	const running = registry.create({ command: "npm run dev", cwd: "/tmp", source: "auto" });
	const done = registry.create({ command: "npm test", cwd: "/tmp", source: "auto" });
	registry.markDetached(done);
	registry.finish(done, { status: "completed", exitCode: 0 });
	assert.equal(registry.list().length, 2, "both stay inspectable");
	assert.deepEqual(
		registry.running().map((task) => task.id),
		[running.id],
	);
	assert.equal(registry.countActive(), 1, "only the running one counts against the limit");
});

test("forget removes the task and its log; clearFinished keeps running tasks", () => {
	const { registry } = makeRegistry();
	const running = registry.create({ command: "watch", cwd: "/tmp", source: "auto" });
	const done = registry.create({ command: "ls", cwd: "/tmp", source: "auto" });
	registry.appendOutput(done, Buffer.from("x"));
	registry.finish(done, { status: "completed", exitCode: 0 });
	assert.equal(running.outputPath !== done.outputPath, true);
	registry.forget(done);
	assert.equal(existsSync(done.outputPath), false);
	assert.deepEqual(
		registry.list().map((task) => task.id),
		["bg-1"],
	);
	registry.finish(running, { status: "completed", exitCode: 0 });
	assert.equal(registry.clearFinished(), 1);
	assert.deepEqual(registry.list(), []);
});

test("history is trimmed but running tasks are never dropped", () => {
	const { registry } = makeRegistry({ maxHistory: 2 });
	const keep = registry.create({ command: "watch", cwd: "/tmp", source: "auto" });
	for (let i = 0; i < 4; i += 1) {
		const task = registry.create({ command: `cmd ${i}`, cwd: "/tmp", source: "auto" });
		registry.finish(task, { status: "completed", exitCode: 0 });
	}
	const ids = registry.list().map((task) => task.id);
	assert.ok(ids.includes(keep.id), "running task survives trimming");
	assert.equal(registry.list().filter((task) => isTerminal(task.status)).length, 2);
});

test("late output after the process exited is still captured", () => {
	const { registry } = makeRegistry();
	const task = registry.create({ command: "nohup child", cwd: "/tmp", source: "auto" });
	registry.appendOutput(task, Buffer.from("first\n"));
	registry.finish(task, { status: "completed", exitCode: 0 });
	registry.appendOutput(task, Buffer.from("late from a detached child\n"));
	assert.match(readFileSync(task.outputPath, "utf8"), /late from a detached child/);
});

test("pruneLogs deletes old logs and keeps recent ones", () => {
	const { registry } = makeRegistry({ now: () => Date.now() });
	const old = registry.create({ command: "old", cwd: "/tmp", source: "auto" });
	const fresh = registry.create({ command: "fresh", cwd: "/tmp", source: "auto" });
	registry.appendOutput(old, Buffer.from("out"));
	registry.appendOutput(fresh, Buffer.from("out"));
	registry.finish(old, { status: "completed", exitCode: 0 });
	registry.finish(fresh, { status: "completed", exitCode: 0 });
	const past = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
	utimesSync(old.outputPath, past, past);
	assert.equal(registry.pruneLogs(7 * 24 * 60 * 60 * 1000), 1);
	assert.equal(existsSync(old.outputPath), false);
	assert.equal(existsSync(fresh.outputPath), true);
});

test("stopAll signals every running task", () => {
	const { registry } = makeRegistry();
	const a = registry.create({ command: "a", cwd: "/tmp", source: "auto" });
	const b = registry.create({ command: "b", cwd: "/tmp", source: "auto" });
	registry.finish(a, { status: "completed", exitCode: 0 });
	let signalled = 0;
	b.abort = () => {
		signalled += 1;
	};
	assert.equal(registry.stopAll("session ended"), 1);
	assert.equal(signalled, 1);
});
