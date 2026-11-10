/**
 * Pi's bash tool with automatic backgrounding.
 *
 * The tool keeps every part of the built-in implementation by building it with
 * `createBashToolDefinition()` and only replacing the shell backend with a detaching one. When the
 * threshold elapses, the built-in implementation finishes normally with the output collected so far,
 * and this wrapper rewrites that result into "the command moved to the background".
 */

import { Type } from "typebox";
import { createBashToolDefinition, createLocalBashOperations, type BashOperations } from "@earendil-works/pi-coding-agent";
import type { BgConfig, ReportMode } from "./config.ts";
import { decide } from "./policy.ts";
import type { BgTask, TaskRegistry } from "./registry.ts";
import { backgroundNotice } from "./format.ts";
import { createDetachedOperations, type Timers } from "./exec.ts";

const bashParameters = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
	background: Type.Optional(
		Type.Union([Type.Literal("auto"), Type.Literal("now"), Type.Literal("never")], {
			description:
				'Override automatic backgrounding: "now" returns immediately and keeps the command running, "never" always waits, "auto" uses the configured threshold.',
		}),
	),
});

const bashOutputSchema = Type.Object({
	output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
	truncated: Type.Boolean(),
	full_output_path: Type.Optional(Type.String({ description: "Full output file, when truncated" })),
	wall_time_seconds: Type.Number(),
	exit_code: Type.Optional(Type.Number({ description: "Exit code, only present when the command finished in the foreground" })),
	backgrounded: Type.Boolean({ description: "True when the command was moved to the background and is still running" }),
	task_id: Type.Optional(Type.String({ description: "Background task id, when backgrounded" })),
	log_path: Type.Optional(Type.String({ description: "Task log file, when backgrounded" })),
});

export interface BashToolDeps {
	/** The live registry for the current session; the tool is registered once per process. */
	getRegistry: () => TaskRegistry;
	getConfig: () => BgConfig;
	onDetached?: (task: BgTask) => void;
	/** Injectable shell backend; defaults to Pi's local shell. */
	operations?: BashOperations;
	/** Injectable clock, so tests do not have to wait in real time. */
	timers?: Timers;
}

type ToolResult = {
	content: Array<{ type: string; text?: string }>;
	details?: unknown;
	structuredContent?: Record<string, unknown>;
	isError?: boolean;
};

function textOf(result: ToolResult): string {
	return result.content
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text as string)
		.join("\n");
}

function nonTextParts(result: ToolResult) {
	return result.content.filter((part) => part.type !== "text");
}

function withForegroundMetadata(result: ToolResult): ToolResult {
	if (!result.structuredContent) return result;
	return { ...result, structuredContent: { ...result.structuredContent, backgrounded: false } };
}

function backgroundResult(result: ToolResult, task: BgTask, registry: TaskRegistry, reportComplete: ReportMode): ToolResult {
	const now = registry.now();
	const partial = textOf(result);
	const notice = backgroundNotice(task, now, reportComplete);
	const text = `${partial.length > 0 ? `${partial}\n\n` : ""}${notice}`;
	const inner = result.structuredContent ?? {};
	const innerOutput = typeof inner.output === "string" ? inner.output : partial;
	const details = typeof result.details === "object" && result.details !== null ? (result.details as Record<string, unknown>) : {};
	return {
		content: [...nonTextParts(result), { type: "text", text }],
		details: { ...details, backgrounded: true, task_id: task.id, log_path: task.outputPath },
		structuredContent: {
			output: innerOutput,
			truncated: inner.truncated === true,
			...(typeof inner.full_output_path === "string" ? { full_output_path: inner.full_output_path } : {}),
			wall_time_seconds: Math.round((now - task.startedAt) / 100) / 10,
			backgrounded: true,
			task_id: task.id,
			log_path: task.outputPath,
		},
		isError: false,
	};
}

export function createBackgroundingBashTool(deps: BashToolDeps) {
	const config = deps.getConfig();
	// A definition created for the session cwd is used for its description, prompt contribution, and
	// renderers; execution always uses a fresh definition bound to `ctx.cwd`.
	const shape = createBashToolDefinition(process.cwd());
	const autoText =
		config.enabled && config.backgroundAfterSec > 0
			? ` Commands still running after ${config.backgroundAfterSec}s are moved to the background automatically: the call then returns the output captured so far plus a task id, and the command keeps running.`
			: " Automatic backgrounding is off; use background=\"now\" to move a command to the background yourself.";
	const usage =
		` Pass background="now" to return immediately and keep the command running, or background="never" to always wait.` +
		` Read moved tasks with bg_status, bg_output, and bg_kill passing their task id.`;
	const guidelines = [...(shape.promptGuidelines ?? [])];
	if (config.enabled) {
		// One line per idea: what to do with a running task, and whether its result announces itself.
		// Tasks that finish together are reported in one message, which the model should expect.
		guidelines.push(
			"A command you moved to the background keeps running; do not run it again. Check it with bg_status, read its log with bg_output, stop it with bg_kill.",
		);
		guidelines.push(
			config.reportComplete === "off"
				? "Nothing announces a finished task: read its log with bg_output before relying on the result."
				: "You are told when a backgrounded command finishes, even if you end the turn first, so do not poll it or wait for it; results that land together come in one message.",
		);
	}

	return {
		...shape,
		name: "bash",
		label: "bash",
		description: `${shape.description}${autoText}${usage}`,
		promptGuidelines: guidelines.length > 0 ? guidelines : undefined,
		parameters: bashParameters,
		outputSchema: bashOutputSchema,
		execute: async (
			toolCallId: string,
			params: { command: string; timeout?: number; background?: "auto" | "now" | "never" },
			signal: AbortSignal | undefined,
			onUpdate: any,
			ctx: any,
		): Promise<ToolResult> => {
			const current = deps.getConfig();
			const registry = deps.getRegistry();
			const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
			const decision = decide({
				requested: params.background,
				command: params.command,
				config: current,
				activeTasks: registry.countActive(),
			});

			if (decision.directive === "never") {
				const plain = createBashToolDefinition(cwd, deps.operations ? { operations: deps.operations } : undefined);
				return withForegroundMetadata(
					(await plain.execute(toolCallId, { command: params.command, timeout: params.timeout }, signal, onUpdate, ctx)) as ToolResult,
				);
			}

			const task = registry.create({
				command: params.command,
				cwd,
				source: params.background === "now" ? "model" : "auto",
			});
			const handle = createDetachedOperations({
				inner: deps.operations ?? createLocalBashOperations(),
				registry,
				task,
				threshold: decision.directive === "now" ? "immediate" : current.backgroundAfterSec * 1000,
				backgroundTimeoutSec: current.maxTaskSec,
				onDetached: deps.onDetached,
				...(deps.timers ? { timers: deps.timers } : {}),
			});
			const tool = createBashToolDefinition(cwd, { operations: handle.operations });
			try {
				const result = (await tool.execute(
					toolCallId,
					{ command: params.command, timeout: params.timeout },
					signal,
					onUpdate,
					ctx,
				)) as ToolResult;
				if (!handle.isDetached()) return withForegroundMetadata(result);
				return backgroundResult(result, task, registry, current.reportComplete);
			} finally {
				// A command that finished in the foreground leaves no task and no log behind.
				if (!handle.isDetached()) registry.forget(task);
			}
		},
	};
}
