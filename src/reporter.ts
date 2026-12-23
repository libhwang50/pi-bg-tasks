/**
 * What the model is told about background tasks, and when.
 *
 * Two independent switches decide that:
 * - `reportRunning` decides when the model is told about tasks that are still running ("turn" at the
 *   end of the current turn, "settle" when its response would end, "off" never proactively). Neither
 *   one asks for a continuation: a status block is attached to work the model was already going to do,
 *   so a long build cannot keep the agent spinning.
 * - `reportComplete` decides when a finished result is handed over ("turn" inside the current run,
 *   "settle" at the end of the response, "off" never proactively). Results are the one thing worth
 *   waking the model for, so this switch may extend a run or start one. A result is only ever handed
 *   over where a request follows it: a boundary that can ask for one, or a turn of its own after the
 *   run settles. Pushing it into Pi's queue from a timer is not enough - the run may already have
 *   passed the point where that queue is read.
 *
 * `displayRunning` / `displayComplete` decide whether those blocks are also shown to the user; the
 * model receives them either way.
 *
 * The reporter only produces plain drafts; Pi entry/message shapes stay in index.ts so this policy is
 * unit testable. It never throws: reporting must not break a run.
 */

import type { BgConfig, ReportMode } from "./config.ts";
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

/**
 * Whether the batching window may hand finished results over on its own right now.
 *
 * Only when the session is idle, so delivery starts a turn the model will read. While a run is going the
 * boundaries decide instead: a message pushed into Pi's queue from a timer can land behind the point in
 * the run where that queue is drained, and then nothing ever reads it - while a boundary is attached
 * just before a request, or hands the result over in a message the run goes on to answer.
 */
export function mayDeliverFromWindow(reportComplete: ReportMode, idle: boolean): boolean {
	return reportComplete !== "off" && idle;
}

export interface SettleReport {
	/** Finished results. The caller hands these over in a message the run goes on to answer. */
	results: ReportDraft[];
	/** Running-task status. The caller attaches these and asks for nothing. */
	status: ReportDraft[];
	/**
	 * Whether this run still has room in its budget to be handed the results. Handing them over *is*
	 * the continuation - the message is what makes the run ask again - so this replaces asking the
	 * boundary for one. Out of budget the results still go to the transcript, to be read next run.
	 */
	handOff: boolean;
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
	 * A running-task block never asks for a continuation: the run is already continuing, or the model has
	 * decided to stop, and either way the model reads the block in its next run.
	 *
	 * A result is only attached when the boundary is followed by a request that can read it
	 * (`canContinue`), and then `resultsAttached` tells the caller to ask for that request. Attaching a
	 * result to the turn that ends the run would leave it in the transcript unread, so when there is no
	 * such request the result stays unreported: the end of the response hands it over, or, if the run is
	 * already over, it starts a turn of its own. Nothing loops - a result that has been handed over is
	 * marked reported, so no later boundary has one left to attach.
	 */
	turnDrafts(options: { canContinue: boolean }): { drafts: ReportDraft[]; resultsAttached: boolean } {
		const config = this.#getConfig();
		if (!config.enabled) return { drafts: [], resultsAttached: false };
		const registry = this.#getRegistry();
		const drafts: ReportDraft[] = [];
		let resultsAttached = false;

		if (config.reportComplete === "turn" && options.canContinue) {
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
	 * The point where the model's response would end. For `reportComplete: "settle"` this is where
	 * finished results are delivered, a bounded number of them per run so the model can act on a result
	 * without a broken report looping the agent.
	 *
	 * The results come back apart from the running-task block because they are handled differently: a
	 * result has to reach the model in a message the run goes on to answer, while a status block is
	 * attached and asked about by nobody. At this boundary the transcript ends with the model's own reply,
	 * so the run cannot continue on its own - attaching a block here would leave it unread, which is what
	 * used to happen. A queued message is what makes the run ask again.
	 *
	 * A running-task block is attached for `reportRunning: "settle"`, once per run: the model reads it in
	 * its next run, and a task that never ends must not keep this one alive.
	 */
	settleReport(): SettleReport {
		const config = this.#getConfig();
		if (!config.enabled) return { results: [], status: [], handOff: false };
		const registry = this.#getRegistry();
		const results: ReportDraft[] = [];
		const status: ReportDraft[] = [];
		let handOff = false;

		if (config.reportComplete === "settle") {
			const unreported = registry.unreportedTerminal();
			if (unreported.length > 0) {
				const notice = this.#noticeDraft(unreported);
				if (notice) results.push(notice);
				registry.markReported(unreported);
				// Handing a result over is the continuation itself - the model is asked about it. Past
				// the budget the notice still goes into the transcript, to be read in the model's next run.
				handOff = this.#continuations < this.#maxContinuations;
				if (handOff) this.#continuations += 1;
			}
		}

		if (config.reportRunning === "settle" && !this.#runningAtSettle) {
			const block = this.#statusDraft(this.#running());
			if (block) {
				status.push(block);
				this.#runningAtSettle = true;
			}
		}

		return { results, status, handOff };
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
