/**
 * In-memory registry of shell tasks this extension owns, with one plain text log file per task.
 *
 * Logs live in `<tmpdir>/pi-bg-tasks/<session id>/<task id>.log` so the user and the model can read
 * them with ordinary tools. Ids are session-local (`bg-1`, `bg-2`, ...).
 *
 * No Pi imports: this module is unit tested on its own.
 */

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

export type TaskStatus = "running" | "completed" | "failed" | "timeout" | "killed" | "aborted" | "error";

export const TERMINAL_STATUSES: readonly TaskStatus[] = ["completed", "failed", "timeout", "killed", "aborted", "error"];

export function isTerminal(status: TaskStatus): boolean {
	return TERMINAL_STATUSES.includes(status);
}

export interface FinishPatch {
	status: TaskStatus;
	exitCode?: number | null;
	note?: string;
}

export interface BgTask {
	id: string;
	command: string;
	cwd: string;
	/** What asked for the task: automatic policy, the model, or the user through a command. */
	source: "auto" | "model" | "user";
	status: TaskStatus;
	exitCode: number | null;
	note?: string;
	startedAt: number;
	/** When the call was detached from the model's tool call, or null if it never detached. */
	detachedAt: number | null;
	finishedAt: number | null;
	outputPath: string;
	outputBytes: number;
	/** When a terminal result was last shown to the model, so it is never reported twice. */
	reportedAt: number | null;
	killRequested: boolean;
	/** Set by the executor so the registry can stop the running process tree. */
	abort?: () => void;
}

export interface RegistryOptions {
	dir: string;
	now?: () => number;
	/** Terminal tasks kept in the list; older ones are dropped (their log files stay). */
	maxHistory?: number;
	/** Maximum bytes written to one task log. */
	maxLogBytes?: number;
}

// CSI and OSC escape sequences, written with escapes so the source stays plain ASCII.
const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g;

export function stripAnsi(text: string): string {
	return text.replace(ANSI_PATTERN, "");
}

function decodeTailText(buffer: Buffer): string {
	// Drop a leading partial UTF-8 sequence so the tail starts on a character boundary.
	let start = 0;
	let byte = buffer.length > 0 ? buffer[0] : undefined;
	while (byte !== undefined && start < buffer.length && (byte & 0xc0) === 0x80) {
		start += 1;
		byte = buffer[start];
	}
	return buffer.subarray(start).toString("utf8");
}

export class TaskRegistry {
	#dir: string;
	#now: () => number;
	#maxHistory: number;
	#maxLogBytes: number;
	#seq = 0;
	#tasks: BgTask[] = [];
	#fds = new Map<string, number>();
	#settled = new Set<(task: BgTask) => void>();
	#dirReady = false;

	constructor(options: RegistryOptions) {
		this.#dir = options.dir;
		this.#now = options.now ?? Date.now;
		this.#maxHistory = options.maxHistory ?? 32;
		this.#maxLogBytes = options.maxLogBytes ?? 32 * 1024 * 1024;
	}

	get dir(): string {
		return this.#dir;
	}

	now(): number {
		return this.#now();
	}

	#ensureDir(): void {
		if (this.#dirReady) return;
		mkdirSync(this.#dir, { recursive: true });
		this.#dirReady = true;
	}

	#fd(task: BgTask): number | undefined {
		const existing = this.#fds.get(task.id);
		if (existing !== undefined) return existing;
		if (isTerminal(task.status)) {
			// Late output from detached descendants can arrive after the shell exited; reopen the log.
			if (!this.#dirReady) return undefined;
			const fd = openSync(task.outputPath, "a");
			this.#fds.set(task.id, fd);
			return fd;
		}
		this.#ensureDir();
		const fd = openSync(task.outputPath, "a");
		this.#fds.set(task.id, fd);
		return fd;
	}

	create(input: { command: string; cwd: string; source: BgTask["source"] }): BgTask {
		this.#seq += 1;
		const id = `bg-${this.#seq}`;
		const task: BgTask = {
			id,
			command: input.command,
			cwd: input.cwd,
			source: input.source,
			status: "running",
			exitCode: null,
			startedAt: this.#now(),
			detachedAt: null,
			finishedAt: null,
			outputPath: join(this.#dir, `${id}.log`),
			outputBytes: 0,
			reportedAt: null,
			killRequested: false,
		};
		this.#tasks.push(task);
		this.#trimHistory();
		return task;
	}

	appendOutput(task: BgTask, chunk: Buffer): void {
		task.outputBytes += chunk.length;
		if (task.outputBytes > this.#maxLogBytes) {
			task.note = `log truncated at ${this.#maxLogBytes} bytes`;
			return;
		}
		const fd = this.#fd(task);
		if (fd === undefined) return;
		try {
			writeSync(fd, chunk);
		} catch {
			// Reading and writing logs must never break a tool call.
		}
	}

	markDetached(task: BgTask): void {
		if (task.detachedAt !== null) return;
		task.detachedAt = this.#now();
		// The tool result promises this path to the model, so it must exist even if the command never
		// prints anything. Foreground commands stay lazy and leave no file behind.
		try {
			this.#fd(task);
		} catch {
			// An unwritable log must not stop the command from being detached.
		}
	}

	finish(task: BgTask, patch: FinishPatch): void {
		if (isTerminal(task.status)) return;
		task.status = patch.status;
		if (patch.exitCode !== undefined) task.exitCode = patch.exitCode;
		if (patch.note !== undefined) task.note = patch.note;
		task.finishedAt = this.#now();
		this.#closeFd(task.id);
		for (const listener of [...this.#settled]) {
			try {
				listener(task);
			} catch {
				// A listener failure must not change task state.
			}
		}
		this.#trimHistory();
	}

	/** Ask the running command to stop. Returns false when the task is already terminal. */
	requestKill(task: BgTask, note?: string): boolean {
		if (isTerminal(task.status)) return false;
		task.killRequested = true;
		if (note !== undefined) task.note = note;
		try {
			task.abort?.();
		} catch {
			// The executor may already have finished; finish() arrives from its own path.
		}
		return true;
	}

	/** Accepts `bg-12`, `12`, or an unambiguous id suffix. */
	get(id: string): BgTask | undefined {
		const raw = id.trim();
		if (raw.length === 0) return undefined;
		const direct = this.#tasks.find((task) => task.id === raw);
		if (direct) return direct;
		const numeric = raw.replace(/^#?bg-?/, "");
		if (/^\d+$/.test(numeric)) {
			const byNumber = this.#tasks.find((task) => task.id === `bg-${Number(numeric)}`);
			if (byNumber) return byNumber;
		}
		const matches = this.#tasks.filter((task) => task.id.endsWith(raw));
		return matches.length === 1 ? matches[0] : undefined;
	}

	/** Newest first. */
	list(): BgTask[] {
		return [...this.#tasks].reverse();
	}

	running(): BgTask[] {
		return this.#tasks.filter((task) => !isTerminal(task.status));
	}

	/** Tasks holding a background slot. Finished ones stay listed for inspection but do not count. */
	countActive(): number {
		return this.running().length;
	}

	unreportedTerminal(): BgTask[] {
		return this.#tasks.filter((task) => isTerminal(task.status) && task.reportedAt === null && task.detachedAt !== null);
	}

	markReported(tasks: readonly BgTask[]): void {
		const at = this.#now();
		for (const task of tasks) {
			if (isTerminal(task.status)) task.reportedAt = at;
		}
	}

	/** Drop finished tasks from the list, keeping their log files. Returns how many were dropped. */
	clearFinished(): number {
		const keep = this.#tasks.filter((task) => !isTerminal(task.status));
		const removed = this.#tasks.length - keep.length;
		for (const task of this.#tasks) {
			if (!isTerminal(task.status)) continue;
			this.#closeFd(task.id);
		}
		this.#tasks = keep;
		return removed;
	}

	/** Remove a task entirely, including its log. Used for commands that never reached the background. */
	forget(task: BgTask): void {
		this.#tasks = this.#tasks.filter((item) => item.id !== task.id);
		this.#closeFd(task.id);
		try {
			if (existsSync(task.outputPath)) unlinkSync(task.outputPath);
		} catch {
			// Best effort.
		}
	}

	#closeFd(id: string): void {
		const fd = this.#fds.get(id);
		if (fd === undefined) return;
		this.#fds.delete(id);
		try {
			closeSync(fd);
		} catch {
			// Already closed.
		}
	}

	#trimHistory(): void {
		const terminal = this.#tasks.filter((task) => isTerminal(task.status));
		if (terminal.length <= this.#maxHistory) return;
		const drop = terminal.slice(0, terminal.length - this.#maxHistory);
		this.#tasks = this.#tasks.filter((task) => !drop.includes(task));
		for (const task of drop) this.#closeFd(task.id);
	}

	#readRange(path: string, maxBytes: number, from: "head" | "tail"): { text: string; truncated: boolean } {
		let size = 0;
		try {
			size = statSync(path).size;
		} catch {
			return { text: "", truncated: false };
		}
		if (size === 0) return { text: "", truncated: false };
		const length = Math.max(0, Math.min(maxBytes, size));
		const buffer = Buffer.alloc(length);
		const fd = openSync(path, "r");
		try {
			const position = from === "head" ? 0 : size - length;
			readSync(fd, buffer, 0, length, position);
		} finally {
			closeSync(fd);
		}
		const text = from === "head" ? buffer.toString("utf8") : decodeTailText(buffer);
		return { text, truncated: length < size };
	}

	/** Last bytes of a task log, decoded on a character boundary. */
	readTail(task: BgTask, maxBytes: number): { text: string; truncated: boolean } {
		return this.#readRange(task.outputPath, maxBytes, "tail");
	}

	readHead(task: BgTask, maxBytes: number): { text: string; truncated: boolean } {
		return this.#readRange(task.outputPath, maxBytes, "head");
	}

	logSize(task: BgTask): number {
		try {
			return statSync(task.outputPath).size;
		} catch {
			return task.outputBytes;
		}
	}

	/** Last non-empty line of a task log, for compact status lines. */
	lastLine(task: BgTask, maxChars: number): string {
		if (maxBytesForLine(maxChars) <= 0) return "";
		const { text } = this.readTail(task, maxBytesForLine(maxChars));
		const lines = stripAnsi(text)
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.length > 0);
		const line = lines[lines.length - 1] ?? "";
		return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
	}

	onSettled(listener: (task: BgTask) => void): () => void {
		this.#settled.add(listener);
		return () => this.#settled.delete(listener);
	}

	/**
	 * Resolve when the task reaches a terminal state. `timeoutMs` bounds the wait; use "forever" to
	 * wait until it ends, and 0 for a single check that never blocks.
	 */
	waitFor(task: BgTask, timeoutMs: number | "forever"): Promise<{ settled: boolean }> {
		if (isTerminal(task.status)) return Promise.resolve({ settled: true });
		if (typeof timeoutMs === "number" && timeoutMs <= 0) return Promise.resolve({ settled: false });
		return new Promise((resolve) => {
			let done = false;
			const finish = (settled: boolean) => {
				if (done) return;
				done = true;
				unsubscribe();
				if (timer !== undefined) clearTimeout(timer);
				resolve({ settled });
			};
			const unsubscribe = this.onSettled((settledTask) => {
				if (settledTask.id === task.id) finish(true);
			});
			const timer = typeof timeoutMs === "number" ? setTimeout(() => finish(false), timeoutMs) : undefined;
		});
	}

	/** Ask every running task to stop. Returns how many were signalled. */
	stopAll(note?: string): number {
		let stopped = 0;
		for (const task of this.running()) {
			if (this.requestKill(task, note)) stopped += 1;
		}
		return stopped;
	}

	closeAll(): void {
		for (const id of [...this.#fds.keys()]) this.#closeFd(id);
		this.#settled.clear();
	}

	/** Delete task log files older than `maxAgeMs` in this registry's directory. */
	pruneLogs(maxAgeMs: number): number {
		let removed = 0;
		const now = this.#now();
		try {
			if (!existsSync(this.#dir)) return 0;
			for (const name of readdirSync(this.#dir)) {
				if (!name.endsWith(".log")) continue;
				const path = join(this.#dir, name);
				try {
					if (now - statSync(path).mtimeMs < maxAgeMs) continue;
					unlinkSync(path);
					removed += 1;
				} catch {
					// Best effort.
				}
			}
		} catch {
			// Never fail a session because of cleanup.
		}
		return removed;
	}

	stats(): { total: number; running: number; terminal: number } {
		const running = this.running().length;
		return { total: this.#tasks.length, running, terminal: this.#tasks.length - running };
	}
}

function maxBytesForLine(maxChars: number): number {
	return maxChars <= 0 ? 0 : Math.min(4000, maxChars * 4);
}

