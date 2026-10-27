/**
 * Shared test doubles: an in-memory clock and a shell backend the test controls.
 */

import type { BashOperations } from "@earendil-works/pi-coding-agent";
import type { Timers } from "../src/exec.ts";

export class FakeTimers implements Timers {
	#now = 0;
	#next = 1;
	#jobs = new Map<number, { at: number; handler: () => void }>();

	setTimeout(handler: () => void, ms: number): unknown {
		const id = this.#next;
		this.#next += 1;
		this.#jobs.set(id, { at: this.#now + ms, handler });
		return id;
	}

	clearTimeout(handle: unknown): void {
		if (typeof handle === "number") this.#jobs.delete(handle);
	}

	pending(): number {
		return this.#jobs.size;
	}

	advance(ms: number): void {
		const target = this.#now + ms;
		const due = [...this.#jobs.entries()]
			.filter(([, job]) => job.at <= target)
			.sort((a, b) => a[1].at - b[1].at);
		this.#now = target;
		for (const [id, job] of due) {
			if (!this.#jobs.delete(id)) continue;
			job.handler();
		}
	}
}

export interface FakeInner {
	ops: BashOperations;
	/** Commands the shell backend was asked to run. */
	calls: Array<{ command: string; cwd: string; hasTimeout: boolean }>;
	/** Send a chunk of output, as the shell would. */
	write(text: string): void;
	/** The command exits. */
	finish(exitCode: number | null): void;
	/** The shell backend fails (spawn error, abort, timeout). */
	reject(error: Error): void;
	/** Abort signal the wrapper passed down, for asserting who may stop the process. */
	signal(): AbortSignal | undefined;
}

export function fakeInner(): FakeInner {
	const calls: FakeInner["calls"] = [];
	let onData: ((data: Buffer) => void) | undefined;
	let signal: AbortSignal | undefined;
	let resolveFn: ((value: { exitCode: number | null }) => void) | undefined;
	let rejectFn: ((error: unknown) => void) | undefined;
	const ops: BashOperations = {
		exec: async (command, cwd, options) => {
			calls.push({ command, cwd, hasTimeout: options.timeout !== undefined });
			onData = options.onData;
			signal = options.signal;
			signal?.addEventListener("abort", () => rejectFn?.(new Error("aborted")));
			return new Promise((resolve, reject) => {
				resolveFn = resolve;
				rejectFn = reject;
			});
		},
	};
	return {
		calls,
		ops,
		write: (text) => onData?.(Buffer.from(text)),
		finish: (exitCode) => resolveFn?.({ exitCode }),
		reject: (error) => rejectFn?.(error),
		signal: () => signal,
	};
}

/** Let queued promises and immediates run so the wrapper's continuation code executes. */
export async function tick(): Promise<void> {
	for (let i = 0; i < 20; i += 1) await Promise.resolve();
	await new Promise((resolve) => setImmediate(resolve));
}
