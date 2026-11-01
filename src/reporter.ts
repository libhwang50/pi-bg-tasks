/**
 * What the model is told about background tasks, and when.
 *
 * Two independent switches decide that:
 * - `reportRunning` decides when the model is told about tasks that are still running ("turn" inside
 *   the current run, "settle" when its response would end, "off" never proactively).
 * - `reportComplete` decides when a finished result is handed to the model ("turn" at the end of a
 *   turn, "settle" when its response would end as a follow-up, "off" never proactively).
 *
 * The reporter only produces plain drafts; Pi entry/message shapes stay in index.ts so this policy is
 * unit testable. It never throws: reporting must not break a run.
 */

import type { BgConfig } from "./config.ts";
import { isTerminal, type BgTask, type TaskRegistry } from "./registry.ts";
import { completionReport, statusBlock } from "./format.ts";

export const STATUS_MESSAGE_TYPE = "bg-tasks";

export interface ReportDraft {
	customType: string;
	content: string;
	display: boolean;
	details: unknown;
}

export interface ReporterDeps {
	getRegistry: () => TaskRegistry;
	getConfig: () => BgConfig;
	/** Upper bound on continuations requested at settle, so a broken report cannot loop the agent. */
	maxContinuations?: number;
}

export interface SettleReport {
	drafts: ReportDraft[];
	requestContinue: boolean;
}

export class StatusReporter {
	#getRegistry: () => TaskRegistry;
	#getConfig: () => BgConfig;
	#maxContinuations: number;
	#continuations = 0;
	#runningAtSettle = false;

	constructor(deps: ReporterDeps) {
		this.#getRegistry = deps.getRegistry;
		this.#getConfig = deps.getConfig;
		this.#maxContinuations = deps.maxContinuations ?? 2;
	}

	/** Called at agent_start so one run cannot keep asking for continuations forever. */
	beginRun(): void {
		this.#continuations = 0;
		// Pi can evaluate the end of a response more than once; the running-task list must not be
		// repeated within the same run because of that.
		this.#runningAtSettle = false;
	}

	/** Detached tasks only, newest first. */
	#tracked(): BgTask[] {
		return this.#getRegistry().list().filter((task) => task.detachedAt !== null);
	}

	#statusDraft(tasks: readonly BgTask[], display: boolean): ReportDraft | undefined {
		if (tasks.length === 0) return undefined;
		const registry = this.#getRegistry();
		const content = statusBlock({ tasks, config: this.#getConfig(), registry, now: registry.now() });
		return {
			customType: STATUS_MESSAGE_TYPE,
			content,
			display,
			details: { taskIds: tasks.map((task) => task.id), statuses: tasks.map((task) => task.status) },
		};
	}

	#noticeDraft(tasks: readonly BgTask[]): ReportDraft | undefined {
		if (tasks.length === 0) return undefined;
		const now = this.#getRegistry().now();
		return {
			customType: STATUS_MESSAGE_TYPE,
			content: completionReport(tasks, now),
			display: true,
			details: { taskIds: tasks.map((task) => task.id), statuses: tasks.map((task) => task.status), terminal: true },
		};
	}

	/**
	 * `reportComplete: "turn"`: a completion report at the end of each turn, inside the current run.
	 * `reportRunning: "turn"`: a status block for running tasks at the same boundary.
	 */
	turnDrafts(): ReportDraft[] {
		const config = this.#getConfig();
		if (!config.enabled) return [];
		const registry = this.#getRegistry();
		const drafts: ReportDraft[] = [];

		if (config.reportComplete === "turn") {
			const unreported = registry.unreportedTerminal();
			if (unreported.length > 0) {
				const notice = this.#noticeDraft(unreported);
				if (notice) {
					drafts.push(notice);
					registry.markReported(unreported);
				}
			}
		}

		if (config.reportRunning === "turn") {
			const running = this.#tracked().filter((task) => !isTerminal(task.status));
			if (running.length > 0) {
				const status = this.#statusDraft(running, false);
				if (status) drafts.push(status);
			}
		}

		return drafts;
	}

	/**
	 * End of the model's response. Finished results are delivered here when `reportComplete` is
	 * "settle"; one bounded continuation lets the model act on them. Running tasks are delivered here
	 * when `reportRunning` is "settle" and have not already been shown in this run.
	 */
	settleReport(options: { canContinue: boolean }): SettleReport {
		const config = this.#getConfig();
		if (!config.enabled) return { drafts: [], requestContinue: false };
		const registry = this.#getRegistry();
		const drafts: ReportDraft[] = [];
		let requestContinue = false;

		if (config.reportComplete === "settle") {
			const unreported = registry.unreportedTerminal();
			if (unreported.length > 0) {
				const notice = this.#noticeDraft(unreported);
				if (notice) drafts.push(notice);
				registry.markReported(unreported);
				if (this.#continuations < this.#maxContinuations && options.canContinue) {
					requestContinue = true;
					this.#continuations += 1;
				}
			}
		}

		if (config.reportRunning === "settle" && !this.#runningAtSettle) {
			const running = this.#tracked().filter((task) => !isTerminal(task.status));
			if (running.length > 0) {
				const status = this.#statusDraft(running, false);
				if (status) {
					drafts.push(status);
					this.#runningAtSettle = true;
				}
			}
		}

		return { drafts, requestContinue };
	}

	/**
	 * Wake-up: one report covering every detached task that finished since the last one was sent.
	 * This is the `reportComplete: "settle"` path. The caller decides when to ask for it - a short
	 * window after a task lands, so commands finishing at roughly the same time share a message.
	 */
	wakeBatch(): ReportDraft | undefined {
		const config = this.#getConfig();
		if (!config.enabled || config.reportComplete !== "settle") return undefined;
		const registry = this.#getRegistry();
		const batch = registry.unreportedTerminal();
		if (batch.length === 0) return undefined;
		const draft = this.#noticeDraft(batch);
		if (draft) registry.markReported(batch);
		return draft;
	}
}
