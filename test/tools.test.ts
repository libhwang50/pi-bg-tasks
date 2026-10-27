/**
 * The companion tools. Also guards that everything handed back to Pi is plain data: Pi clones tool
 * details, and a live task object (which holds an abort function) breaks that clone.
 */

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

import { DEFAULT_CONFIG, type BgConfig } from "../src/config.ts";
import { TaskRegistry } from "../src/registry.ts";
import { createBgTools } from "../src/tools.ts";

const ctx = undefined as never;

type LooseResult = {
	content: Array<{ text?: string }>;
	structuredContent: Record<string, any>;
	details: unknown;
};

const textOf = (result: { content: Array<{ text?: string }> }): string =>
	result.content.map((part) => part.text ?? "").join("");

function harness(overrides: Partial<BgConfig> = {}) {
	const config: BgConfig = { ...DEFAULT_CONFIG, ...overrides };
	const registry = new TaskRegistry({ dir: mkdtempSync(join(tmpdir(), "pi-bg-tools-")) });
	const tools = new Map<string, ToolDefinition<any, any, any>>();
	for (const tool of createBgTools({ getRegistry: () => registry, getConfig: () => config })) {
		tools.set(tool.name, tool);
	}
	const call = async (name: string, params: Record<string, unknown>): Promise<LooseResult> => {
		const tool = tools.get(name);
		assert.ok(tool, `tool ${name} is registered`);
		return (await tool.execute("call-1", params, undefined, undefined, ctx)) as unknown as LooseResult;
	};
	const detached = (command: string) => {
		const task = registry.create({ command, cwd: "/repo", source: "auto" });
		registry.markDetached(task);
		return task;
	};
	return { registry, tools, call, detached, config };
}

test("four companion tools are registered with machine-readable results", () => {
	const h = harness();
	assert.deepEqual([...h.tools.keys()].sort(), ["bg_kill", "bg_output", "bg_status", "bg_wait"]);
	for (const tool of h.tools.values()) {
		assert.ok(tool.description.length > 0 && tool.promptSnippet, `${tool.name} is described`);
	}
});

test("bg_status explains itself when nothing has been backgrounded yet", async () => {
	const h = harness({ backgroundAfterSec: 30 });
	const result = await h.call("bg_status", {});
	assert.match(textOf(result), /No background tasks/);
	assert.match(textOf(result), /30s/);
	assert.deepEqual(result.structuredContent, { tasks: [], running: 0, finished: 0, text: textOf(result) });
});

test("bg_status lists running and finished tasks with their log paths", async () => {
	const h = harness();
	const running = h.detached("npm run dev");
	const finished = h.detached("npm test");
	h.registry.appendOutput(finished, Buffer.from("all good\n"));
	h.registry.finish(finished, { status: "completed", exitCode: 0 });

	const result = await h.call("bg_status", {});
	const text = textOf(result);
	assert.match(text, /bg-1 running/);
	assert.match(text, /bg-2 completed/);
	assert.ok(text.includes(finished.outputPath));
	assert.deepEqual(result.structuredContent.tasks.map((task: { task_id: string }) => task.task_id), ["bg-2", "bg-1"]);
	assert.equal(result.structuredContent.running, 1);
	assert.equal(h.registry.unreportedTerminal().length, 0, "reading the list counts as reporting it");
	void running;
});

test("an unknown task id says what to do instead", async () => {
	const h = harness();
	await assert.rejects(() => h.call("bg_status", { task_id: "bg-9" }), /Unknown task id "bg-9"/);
	await assert.rejects(() => h.call("bg_output", { task_id: "bg-9" }), /bg_status without arguments/);
});

test("bg_output reads the log tail within the requested limits", async () => {
	const h = harness();
	const task = h.detached("npm run build");
	for (let i = 1; i <= 300; i += 1) h.registry.appendOutput(task, Buffer.from(`line ${i}\n`));
	const small = await h.call("bg_output", { task_id: "1", tail_lines: 5 });
	const text = textOf(small);
	assert.match(text, /line 300/);
	assert.equal(text.includes("line 294"), false);
	assert.match(text, /output truncated/);
	assert.equal(small.structuredContent.truncated, true);

	const bigger = await h.call("bg_output", { task_id: "bg-1", tail_lines: 400, max_bytes: 100_000 });
	assert.match(textOf(bigger), /line 1\n/);
	const head = await h.call("bg_output", { task_id: "bg-1", from: "head", tail_lines: 1 });
	assert.match(textOf(head), /line 1\n/);
});

test("bg_wait returns the result of a task that finishes while waiting", async () => {
	const h = harness();
	const task = h.detached("npm test");
	setTimeout(() => {
		h.registry.appendOutput(task, Buffer.from("2 passed\n"));
		h.registry.finish(task, { status: "completed", exitCode: 0 });
	}, 10);
	const result = await h.call("bg_wait", { task_id: "bg-1", max_wait_seconds: 5 });
	assert.match(textOf(result), /bg-1 completed/);
	assert.match(textOf(result), /2 passed/);
	assert.equal(result.structuredContent.settled, true);
});

test("bg_wait gives up without touching the task and says so", async () => {
	const h = harness();
	const task = h.detached("npm run dev");
	const result = await h.call("bg_wait", { task_id: "bg-1", max_wait_seconds: 0 });
	assert.match(textOf(result), /still running/);
	assert.equal(result.structuredContent.settled, false);
	assert.equal(task.status, "running", "waiting does not disturb the command");
});

test("a cancelled bg_wait stops waiting but leaves the command alone", async () => {
	const h = harness();
	const task = h.detached("npm run dev");
	const tool = h.tools.get("bg_wait");
	assert.ok(tool);
	const controller = new AbortController();
	const pending = tool.execute("call-1", { task_id: "bg-1", max_wait_seconds: 30 }, controller.signal, undefined, ctx) as unknown as Promise<LooseResult>;
	setTimeout(() => controller.abort(), 20);
	const result = (await pending) as LooseResult;
	assert.match(textOf(result), /wait cancelled/);
	assert.match(textOf(result), /keeps running in the background/);
	assert.equal(result.structuredContent.settled, false);
	assert.equal(task.status, "running");
});

test("bg_kill stops a running task and is honest about one that is gone", async () => {
	const h = harness();
	const task = h.detached("watch something");
	task.abort = () => h.registry.finish(task, { status: "killed", note: task.note });
	const stopped = await h.call("bg_kill", { task_id: "bg-1", reason: "wrong command" });
	assert.match(textOf(stopped), /bg-1 stopped/);
	assert.equal(stopped.structuredContent.settled, true);
	const again = await h.call("bg_kill", { task_id: "bg-1" });
	assert.match(textOf(again), /already killed; nothing to stop/);
});

test("bg_kill reports a process that ignores the stop request", async () => {
	const h = harness();
	const task = h.detached("sleep 30");
	task.abort = () => {
		/* the process refuses to die within the short wait */
	};
	const result = await h.call("bg_kill", { task_id: "bg-1" });
	assert.match(textOf(result), /has not exited yet/);
	assert.equal(result.structuredContent.settled, false);
	assert.equal(task.status, "running");
});

test("tool results only contain plain data that Pi can clone and store", async () => {
	const h = harness();
	const task = h.detached("npm test");
	h.registry.appendOutput(task, Buffer.from("boom\n"));
	// A task object carries an abort function; nothing may hand it to Pi by reference.
	task.abort = () => {
		throw new Error("unused");
	};
	h.registry.finish(task, { status: "failed", exitCode: 1 });
	writeFileSync(task.outputPath, "boom\n");

	const cases: Array<[string, Record<string, unknown>]> = [
		["bg_status", {}],
		["bg_status", { task_id: "bg-1" }],
		["bg_output", { task_id: "bg-1" }],
		["bg_wait", { task_id: "bg-1", max_wait_seconds: 0 }],
		["bg_kill", { task_id: "bg-1" }],
	];
	for (const [name, params] of cases) {
		const result = await h.call(name, params);
		assert.doesNotThrow(() => structuredClone(result.details), `${name} details must be cloneable`);
		assert.doesNotThrow(() => structuredClone(result.structuredContent), `${name} structuredContent must be cloneable`);
		assert.doesNotThrow(() => JSON.parse(JSON.stringify(result.details ?? null)), `${name} details must be JSON safe`);
	}
});
