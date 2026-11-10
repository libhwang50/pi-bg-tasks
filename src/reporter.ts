/**
 * What the model is told about background tasks, and when.
 *
 * Two independent switches decide that:
 * - `reportRunning` decides when the model is told about tasks that are still running ("turn" at the
 *   end of the current turn, "settle" when its response would end, "off" never proactively). Neither
 *   one asks for a continuation: a status block is attached to work the model was already going to do,
 *   so a long build cannot keep the agent spinning.
 * - `reportComplete` decides when a finished result is handed over ("turn" inside the current run,
 *   "settle" through the follow-up queue, "off" never proactively). Results are the one thing worth
 *   waking the model for, so this switch may extend a run or start one.
 *
 * `displayRunning` / `displayComplete` decide whether those blocks are also shown to the user; the
 * model receives them either way.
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

	#running(): BgTask[] {
		return this.#tracked().filter((task) => !isTerminal(task.status));
	}

	#statusDraft(tasks: readonly BgTask[]): ReportDraft | undefined {
		if (tasks.length === 0) return undefined;
		const config = this.#getConfig();
		const registry = this.#getRegistry();
		const content = statusBlock({ tasks, config, registry, now: registry.now() });
		return {
			customType: STATUS_MESSAGE_TYPE,
			content,
			display: config.displayRunning,
			details: { taskIds: tasks.map((task) => task.id), statuses: tasks.map((task) => task.status) },
		};
	}

	#noticeDraft(tasks: readonly BgTask[]): ReportDraft | undefined {
		if (tasks.length === 0) return undefined;
		const now = this.#getRegistry().now();
		return {
			customType: STATUS_MESSAGE_TYPE,
			content: completionReport(tasks, now),
			display: this.#getConfig().displayComplete,
			details: { taskIds: tasks.map((task) => task.id), statuses: tasks.map((task) => task.status), terminal: true },
		};
	}

	/**
	 * End of a turn, inside the current run.
	 *
	 * A running-task block never asks for a continuation: the run is already continuing, or the model
	 * has decided to stop. A *result* does ask, because attaching it to the turn that ends the run
	 * would otherwise leave it unread: `resultsAttached` is what tells the caller to ask for the one
	 * request that shows it. Nothing loops - the results are marked reported here, so a following turn
	 * has none left to attach.
	 */
	turnDrafts(): { drafts: ReportDraft[]; resultsAttached: boolean } {
		const config = this.#getConfig();
		if (!config.enabled) return { drafts: [], resultsAttached: false };
		const registry = this.#getRegistry();
		const drafts: ReportDraft[] = [];
		let resultsAttached = false;

		if (config.reportComplete === "turn") {
			const unreported = registry.unreportedTerminal();
			if (unreported.length > 0) {
				const notice = this.#noticeDraft(unreported);
				if (notice) {
					drafts.push(notice);
					registry.markReported(unreported);
					resultsAttached = true;
				}
			}
		}

		if (config.reportRunning === "turn") {
			const status = this.#statusDraft(this.#running());
			if (status) drafts.push(status);
		}

		return { drafts, resultsAttached };
	}

	/**
	 * The point where the model's response would end. Finished results belong here for
	 * `reportComplete: "settle"`, and a bounded number of continuations per run lets the model act on
	 * them.
	 *
	 * A running-task block is attached for `reportRunning: "settle"` without asking for a continuation,
	 * once per run: the model reads it in the next run, and a task that never ends must not keep this
	 * one alive.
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
			const status = this.#statusDraft(this.#running());
			if (status) {
				drafts.push(status);
				this.#runningAtSettle = true;
			}
		}

		return { drafts, requestContinue };
	}

	/**
	 * One report covering every detached task that finished since the last one was sent, for the moment
	 * the model is not in a run: `reportComplete: "settle"` always uses this path, and "turn" uses it
	 * as a fallback for a result that appeared after the run had already settled. The caller decides
	 * when to ask for it - a short window after a task lands, so commands finishing at roughly the same
	 * time share a message.
	 */
	wakeBatch(): ReportDraft | undefined {
		const config = this.#getConfig();
		if (!config.enabled || config.reportComplete === "off") return undefined;
		const registry = this.#getRegistry();
		const batch = registry.unreportedTerminal();
		if (batch.length === 0) return undefined;
		const draft = this.#noticeDraft(batch);
		if (draft) registry.markReported(batch);
		return draft;
	}
}
