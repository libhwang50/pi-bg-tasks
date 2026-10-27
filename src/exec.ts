/**
 * A `BashOperations` wrapper that lets a still-running command be detached from the model's tool call.
 *
 * The wrapper runs Pi's own shell backend (`createLocalBashOperations`) and keeps feeding its output
 * to the task log. When the configured threshold elapses, `exec()` resolves early, which makes the
 * built-in bash implementation return the output collected so far; the process keeps running and the
 * task's final state is recorded when it exits.
 *
 * Foreground semantics are preserved exactly: the caller's timeout is enforced by us so it stops only
 * the foreground wait, and aborts from the turn still abort the command until it is detached.
 */

import type { BashOperations } from "@earendil-works/pi-coding-agent";
import type { BgTask, TaskRegistry } from "./registry.ts";

export interface Timers {
	setTimeout(handler: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

export const realTimers: Timers = {
	setTimeout: (handler, ms) => setTimeout(handler, ms),
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** When a running command is detached: never, immediately, or after `ms` of running time. */
export type DetachThreshold = "never" | "immediate" | number;

export interface DetachOptions {
	inner: BashOperations;
	registry: TaskRegistry;
	task: BgTask;
	threshold: DetachThreshold;
	/** Lifetime cap for the detached process, in seconds. 0 means no cap. */
	backgroundTimeoutSec?: number;
	timers?: Timers;
	onDetached?: (task: BgTask) => void;
}

export interface DetachedHandle {
	operations: BashOperations;
	/** True once `exec()` resolved while the command keeps running. */
	isDetached(): boolean;
}

type SettledResult = { ok: { exitCode: number | null } } | { err: unknown };

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function createDetachedOperations(options: DetachOptions): DetachedHandle {
	const timers = options.timers ?? realTimers;
	const backgroundTimeoutSec = options.backgroundTimeoutSec ?? 0;
	let detached = false;

	type FinishState = { capped: boolean; killedByTurn: boolean };

	const finishFromResult = (task: BgTask, result: SettledResult, state: FinishState): void => {
		if ("err" in result) {
			const message = errorMessage(result.err);
			if (task.killRequested) {
				options.registry.finish(task, { status: "killed", note: task.note ?? "stopped before the process reported an exit code" });
				return;
			}
			if (state.capped) {
				options.registry.finish(task, { status: "timeout", note: `background time limit of ${backgroundTimeoutSec}s reached` });
				return;
			}
			if (message === "aborted") {
				options.registry.finish(task, { status: "aborted", note: state.killedByTurn ? "the turn was aborted" : undefined });
				return;
			}
			options.registry.finish(task, { status: "error", note: message });
			return;
		}
		const exitCode = result.ok.exitCode;
		if (task.killRequested) {
			options.registry.finish(task, { status: "killed", note: task.note ?? "stopped on request" });
			return;
		}
		if (state.capped) {
			options.registry.finish(task, { status: "timeout", note: `background time limit of ${backgroundTimeoutSec}s reached` });
			return;
		}
		if (exitCode === null) {
			options.registry.finish(task, { status: "error", note: "the command terminated without an exit code" });
			return;
		}
		options.registry.finish(task, { status: exitCode === 0 ? "completed" : "failed", exitCode });
	};

	return {
		isDetached: () => detached,
		operations: {
			exec: async (command, cwd, execOptions) => {
				const { onData, signal, timeout, env } = execOptions;
				// Match the built-in tool's timeout validation, since we handle the timeout ourselves.
				let foregroundTimeoutMs: number | undefined;
				if (timeout !== undefined) {
					if (!Number.isFinite(timeout) || timeout <= 0) {
						throw new Error("Invalid timeout: must be a finite number of seconds");
					}
					foregroundTimeoutMs = Math.min(timeout, 2_147_483) * 1000;
				}

				const controller = new AbortController();
				const task = options.task;
				let timedOutByUs = false;
				let cappedByLimit = false;
				let killedByTurn = false;
				const abortFromTurn = () => {
					killedByTurn = true;
					controller.abort();
				};
				if (signal) {
					if (signal.aborted) abortFromTurn();
					else signal.addEventListener("abort", abortFromTurn);
				}
				task.abort = () => controller.abort();

				const onChunk = (chunk: Buffer) => {
					options.registry.appendOutput(task, chunk);
					// After detaching, the tool call is over: keep the log, stop pushing partial results.
					if (!detached) onData(chunk);
				};

				const settled: Promise<SettledResult> = options.inner
					.exec(command, cwd, { onData: onChunk, signal: controller.signal, env })
					.then((result) => ({ ok: { exitCode: result.exitCode } }))
					.catch((error) => ({ err: error }));

				let foregroundTimer: unknown;
				let backgroundTimer: unknown;
				let gateTimer: unknown;
				const clearAll = () => {
					if (foregroundTimer !== undefined) timers.clearTimeout(foregroundTimer);
					if (gateTimer !== undefined) timers.clearTimeout(gateTimer);
				};
				if (foregroundTimeoutMs !== undefined) {
					foregroundTimer = timers.setTimeout(() => {
						timedOutByUs = true;
						controller.abort();
					}, foregroundTimeoutMs);
				}

				if (options.threshold === "never") {
					const result = await settled;
					clearAll();
					signal?.removeEventListener("abort", abortFromTurn);
					finishFromResult(task, result, { capped: false, killedByTurn });
					if ("err" in result) {
						if (timedOutByUs) throw new Error(`timeout:${timeout}`);
						throw result.err;
					}
					return { exitCode: result.ok.exitCode };
				}

				const gate: Promise<"detached"> = new Promise((resolve) => {
					if (options.threshold === "immediate") resolve("detached");
					else gateTimer = timers.setTimeout(() => resolve("detached"), options.threshold as number);
				});

				const first = await Promise.race([settled, gate]);
				if (first === "detached") {
					detached = true;
					clearAll();
					if (foregroundTimer !== undefined) timers.clearTimeout(foregroundTimer);
					// Detached work must not die with the turn that started it.
					signal?.removeEventListener("abort", abortFromTurn);
					task.abort = () => {
						cappedByLimit = false;
						controller.abort();
					};
					options.registry.markDetached(task);
					if (backgroundTimeoutSec > 0) {
						backgroundTimer = timers.setTimeout(() => {
							cappedByLimit = true;
							controller.abort();
						}, backgroundTimeoutSec * 1000);
					}
					void settled.then((result) => {
						if (backgroundTimer !== undefined) timers.clearTimeout(backgroundTimer);
						finishFromResult(task, result, { capped: cappedByLimit, killedByTurn: false });
					});
					options.onDetached?.(task);
					// The built-in tool finishes this call; the caller rewrites the result as "running in background".
					return { exitCode: 0 };
				}

				clearAll();
				signal?.removeEventListener("abort", abortFromTurn);
				finishFromResult(task, first, { capped: false, killedByTurn });
				if ("err" in first) {
					if (timedOutByUs) throw new Error(`timeout:${timeout}`);
					throw first.err;
				}
				return { exitCode: first.ok.exitCode };
			},
		},
	};
}
