/**
 * The tools the model uses to read and control background shell tasks.
 *
 * They are pull-side companions to the bash tool: after a call returns early with a task id, these
 * tools show progress, read logs, wait for a result, or stop a task.
 */

import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { BgConfig } from "./config.ts";
import { isTerminal, type BgTask, type TaskRegistry } from "./registry.ts";
import { formatDuration, oneLine, statusBlock, toolTaskSummary } from "./format.ts";

export interface BgToolDeps {
	/** The live registry for the current session; tools are registered once per process. */
	getRegistry: () => TaskRegistry;
	getConfig: () => BgConfig;
	/** Lets the UI refresh after a state change the tools cause. */
	onChanged?: () => void;
}

const taskIdsSchema = Type.Object({
	task_id: Type.Optional(Type.String({ description: "Task id like \"bg-3\". Omit to list every task of this session." })),
});

const outputSchema = Type.Object({
	task_id: Type.String({ description: "Task id, e.g. \"bg-3\"." }),
	tail_lines: Type.Optional(Type.Integer({ description: "Number of last lines to return. Default 80, max 400." })),
	max_bytes: Type.Optional(Type.Integer({ description: "Maximum bytes to return. Default 8000, max 24000." })),
	from: Type.Optional(Type.Union([Type.Literal("tail"), Type.Literal("head")], { description: "Which end of the log to read. Default \"tail\"." })),
});

const waitSchema = Type.Object({
	task_id: Type.String({ description: "Task id, e.g. \"bg-3\"." }),
	max_wait_seconds: Type.Optional(Type.Integer({ description: "Give up waiting after this many seconds. Default 120, max 900." })),
});

const killSchema = Type.Object({
	task_id: Type.String({ description: "Task id, e.g. \"bg-3\"." }),
	reason: Type.Optional(Type.String({ description: "Short reason recorded in the task note." })),
});

const structuredTask = Type.Object({
	task_id: Type.String(),
	status: Type.String(),
	exit_code: Type.Optional(Type.Number()),
	runtime_seconds: Type.Number(),
	command: Type.String(),
	log_path: Type.String(),
	note: Type.Optional(Type.String()),
});

function asText(text: string) {
	return [{ type: "text" as const, text }];
}

/**
 * Wait for a task, but give up as soon as the harness cancels the tool call. The task itself keeps
 * running either way; only the wait ends.
 */
async function waitWithAbort(
	registry: TaskRegistry,
	task: BgTask,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<{ settled: boolean; aborted?: boolean }> {
	if (!signal) return registry.waitFor(task, timeoutMs);
	if (signal.aborted) return { settled: false, aborted: true };
	return new Promise((resolve) => {
		const onAbort = () => resolve({ settled: false, aborted: true });
		signal.addEventListener("abort", onAbort, { once: true });
		void registry.waitFor(task, timeoutMs).then((result) => {
			signal.removeEventListener("abort", onAbort);
			resolve(result);
		});
	});
}

function taskStruct(task: BgTask, now: number) {
	return {
		task_id: task.id,
		status: task.status,
		...(task.exitCode === null ? {} : { exit_code: task.exitCode }),
		runtime_seconds: Math.round(((task.finishedAt ?? now) - task.startedAt) / 100) / 10,
		command: task.command,
		log_path: task.outputPath,
		...(task.note ? { note: task.note } : {}),
	};
}

function unknownTask(id: string): Error {
	return new Error(
		`Unknown task id "${id}". Task ids are local to this Pi session. Use bg_status without arguments to list them.`,
	);
}

export function createBgTools(deps: BgToolDeps): ToolDefinition<any, any, any>[] {
	const status: ToolDefinition<any, any, any> = {
		name: "bg_status",
		label: "bg_status",
		description:
			"List the shell tasks this session moved to the background, with status, runtime, and log paths. " +
			"Returns immediately; it never waits.",
		promptSnippet: "List background shell tasks started by long-running bash commands.",
		parameters: taskIdsSchema,
		outputSchema: Type.Object({
			tasks: Type.Array(structuredTask),
			running: Type.Integer(),
			finished: Type.Integer(),
			text: Type.String(),
		}),
		annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
		execute: async (_toolCallId, params: { task_id?: string }) => {
			const registry = deps.getRegistry();
			const config = deps.getConfig();
			const now = registry.now();
			if (params.task_id !== undefined) {
				const task = registry.get(params.task_id);
				if (!task) throw unknownTask(params.task_id);
				registry.markReported([task]);
				deps.onChanged?.();
				const text = [toolTaskSummary(task, now), `last output: ${oneLine(registry.readTail(task, 800).text, 300) || "(none)"}`].join("\n");
				const terminalTask = isTerminal(task.status);
				return {
					content: asText(text),
					details: { taskIds: [task.id] },
					structuredContent: {
						tasks: [taskStruct(task, now)],
						running: terminalTask ? 0 : 1,
						finished: terminalTask ? 1 : 0,
						text,
					},
				};
			}
			const tasks = registry.list().filter((task) => task.detachedAt !== null);
			const running = tasks.filter((task) => !isTerminal(task.status));
			registry.markReported(tasks.filter((task) => isTerminal(task.status)));
			deps.onChanged?.();
			if (tasks.length === 0) {
				const text =
					`No background tasks in this session. bash commands that are still running after ${config.backgroundAfterSec}s ` +
					"are moved to the background automatically and their result tells you the task id.";
				return { content: asText(text), details: undefined, structuredContent: { tasks: [], running: 0, finished: 0, text } };
			}
			const text = statusBlock({ tasks, config, registry, now });
			return {
				content: asText(text),
				details: { taskIds: tasks.map((task) => task.id) },
				structuredContent: {
					tasks: tasks.slice(0, config.statusMaxTasks).map((task) => taskStruct(task, now)),
					running: running.length,
					finished: tasks.length - running.length,
					text,
				},
			};
		},
	};

	const output: ToolDefinition<any, any, any> = {
		name: "bg_output",
		label: "bg_output",
		description:
			"Read the captured output of a background shell task from its log file. Reads the tail by default; " +
			"the task keeps running while you read.",
		promptSnippet: "Read output captured from a background shell task.",
		parameters: outputSchema,
		outputSchema: Type.Object({
			task_id: Type.String(),
			status: Type.String(),
			text: Type.String(),
			truncated: Type.Boolean(),
			log_path: Type.String(),
		}),
		annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
		execute: async (_toolCallId, params: { task_id: string; tail_lines?: number; max_bytes?: number; from?: "tail" | "head" }) => {
			const registry = deps.getRegistry();
			const task = registry.get(params.task_id);
			if (!task) throw unknownTask(params.task_id);
			const maxBytes = Math.max(0, Math.min(params.max_bytes ?? 8000, 24_000));
			const tailLines = Math.max(1, Math.min(params.tail_lines ?? 80, 400));
			const from = params.from ?? "tail";
			const raw = from === "head" ? registry.readHead(task, maxBytes) : registry.readTail(task, maxBytes);
			const allLines = raw.text.split("\n");
			let body = raw.text;
			let lineCut = false;
			if (allLines.length > tailLines) {
				// A head read keeps its first lines; a tail read keeps its last ones.
				body = (from === "head" ? allLines.slice(0, tailLines) : allLines.slice(allLines.length - tailLines)).join("\n");
				lineCut = true;
			}
			registry.markReported([task]);
			deps.onChanged?.();
			const now = registry.now();
			const header = [
				`${task.id} ${task.status}${task.exitCode === null ? "" : ` (exit ${task.exitCode})`} ${formatDuration(((task.finishedAt ?? now) - task.startedAt) / 1000)} :: ${task.command}`,
				`log: ${task.outputPath} (${registry.logSize(task)} bytes captured)`,
			];
			const notes: string[] = [];
			if (raw.truncated || lineCut) notes.push("output truncated; read the log file directly for the full output");
			const text = `${header.join("\n")}\n\n${body.length > 0 ? body : "(no output captured yet)"}${notes.length > 0 ? `\n\n[${notes.join("; ")}]` : ""}`;
			return {
				content: asText(text),
				details: taskStruct(task, now),
				structuredContent: {
					task_id: task.id,
					status: task.status,
					text: body,
					truncated: raw.truncated || lineCut,
					log_path: task.outputPath,
				},
			};
		},
	};

	const wait: ToolDefinition<any, any, any> = {
		name: "bg_wait",
		label: "bg_wait",
		description:
			"Wait for one background shell task to finish, up to a bounded time. Returns its final status and output tail. " +
			"Prefer doing other work instead of waiting when the result is not needed yet.",
		promptSnippet: "Wait for a background shell task to finish.",
		parameters: waitSchema,
		outputSchema: Type.Object({
			task: structuredTask,
			settled: Type.Boolean(),
			waited_seconds: Type.Number(),
			output_tail: Type.String(),
		}),
		annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
		execute: async (_toolCallId, params: { task_id: string; max_wait_seconds?: number }, signal?: AbortSignal) => {
			const registry = deps.getRegistry();
			const task = registry.get(params.task_id);
			if (!task) throw unknownTask(params.task_id);
			const limit = Math.max(0, Math.min(params.max_wait_seconds ?? 120, 900));
			const startedAt = registry.now();
			const result = await waitWithAbort(registry, task, limit * 1000, signal);
			const now = registry.now();
			registry.markReported([task]);
			deps.onChanged?.();
			const tail = oneLine(registry.readTail(task, 4000).text, 2000);
			const waited = (now - startedAt) / 1000;
			const header = result.settled
				? `${task.id} ${task.status}${task.exitCode === null ? "" : ` (exit ${task.exitCode})`} after ${formatDuration(((task.finishedAt ?? now) - task.startedAt) / 1000)}`
				: result.aborted
					? `wait cancelled after ${formatDuration(waited)}; ${task.id} keeps running in the background and will report itself when it ends`
					: `${task.id} still running after waiting ${formatDuration(waited)} (task ${task.id} keeps running; use bg_wait again or bg_kill to stop it)`;
			const text = [header, `log: ${task.outputPath}`, "", tail.length > 0 ? tail : "(no output captured)"].join("\n");
			return {
				content: asText(text),
				details: taskStruct(task, now),
				structuredContent: {
					task: taskStruct(task, now),
					settled: result.settled,
					waited_seconds: Math.round(waited * 10) / 10,
					output_tail: tail,
				},
			};
		},
	};

	const kill: ToolDefinition<any, any, any> = {
		name: "bg_kill",
		label: "bg_kill",
		description:
			"Stop a background shell task (and its process tree). Use it when a backgrounded command is wrong, stuck, or no longer needed.",
		promptSnippet: "Stop a background shell task.",
		parameters: killSchema,
		outputSchema: Type.Object({ task: structuredTask, settled: Type.Boolean() }),
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		execute: async (_toolCallId, params: { task_id: string; reason?: string }) => {
			const registry = deps.getRegistry();
			const task = registry.get(params.task_id);
			if (!task) throw unknownTask(params.task_id);
			const requested = registry.requestKill(task, params.reason ?? "stopped by bg_kill");
			const result = await registry.waitFor(task, 5000);
			const now = registry.now();
			deps.onChanged?.();
			const text = requested
				? result.settled
					? `${task.id} stopped (${task.status}${task.exitCode === null ? "" : `, exit ${task.exitCode}`}).\nlog: ${task.outputPath}`
					: `${task.id} stop requested, but the process has not exited yet; it may ignore SIGTERM. Check bg_status again.\nlog: ${task.outputPath}`
				: `${task.id} already ${task.status}; nothing to stop.\nlog: ${task.outputPath}`;
			return {
				content: asText(text),
				details: taskStruct(task, now),
				structuredContent: { task: taskStruct(task, now), settled: result.settled },
			};
		},
	};

	return [status, output, wait, kill];
}
