/**
 * What the model is told about background tasks, and when.
 *
 * Two independent switches decide that:
 * - `report` decides when the model is told about tasks that are still running ("turn" inside the
 *   current run, "settle" when its response would end, "off" never proactively).
 * - `wakeOnComplete` decides whether a finished result is handed to the model by itself.
 *
 * The reporter only produces plain drafts; Pi entry/message shapes stay in index.ts so this policy is
 * unit testable. It never throws: reporting must not break a run.
 */

import type { BgConfig } from "./config.ts";
import { isTerminal, type BgTask, type TaskRegistry } from "./registry.ts";
import { completionNotice, statusBlock } from "./format.ts";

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

	constructor(deps: ReporterDeps) {
		this.#getRegistry = deps.getRegistry;
		this.#getConfig = deps.getConfig;
		this.#maxContinuations = deps.maxContinuations ?? 2;
	}

	/** Called at agent_start so one run cannot keep asking for continuations forever. */
	beginRun(): void {
		this.#continuations = 0;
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
			content: tasks.map((task) => completionNotice(task, now)).join("\n\n"),
			display: true,
			details: { taskIds: tasks.map((task) => task.id), statuses: tasks.map((task) => task.status), terminal: true },
		};
	}

	/**
	 * `report: "turn"`: one status block per turn. The run is already continuing here, so no
	 * continuation is requested. Terminal results are marked as reported so nothing repeats them.
	 */
	turnDrafts(): ReportDraft[] {
		const config = this.#getConfig();
		if (!config.enabled || config.report !== "turn") return [];
		const registry = this.#getRegistry();
		const tracked = this.#tracked();
		const running = tracked.filter((task) => !isTerminal(task.status));
		const unreported = registry.unreportedTerminal();
		if (running.length === 0 && unreported.length === 0) return [];
		const shown = [
			...unreported,
			...(config.reportRunning ? running : []),
		];
		if (shown.length === 0) return [];
		registry.markReported(unreported);
		const draft = this.#statusDraft(shown, false);
		return draft ? [draft] : [];
	}

	/**
	 * End of the model's response. Finished results reach the model here unless the wake-up path has
	 * already handed them over, and one bounded continuation lets the model act on them. Still-running
	 * tasks appear only when `report` is not "off" and running tasks are wanted.
	 */
	settleReport(options: { canContinue: boolean }): SettleReport {
		const config = this.#getConfig();
		if (!config.enabled || config.report === "off") return { drafts: [], requestContinue: false };
		const registry = this.#getRegistry();
		const unreported = registry.unreportedTerminal();
		const tracked = this.#tracked();
		const running = tracked.filter((task) => !isTerminal(task.status));
		const drafts: ReportDraft[] = [];
		let requestContinue = false;
		if (unreported.length > 0) {
			const notice = this.#noticeDraft(unreported);
			if (notice) drafts.push(notice);
			registry.markReported(unreported);
			if (this.#continuations < this.#maxContinuations && options.canContinue) {
				requestContinue = true;
				this.#continuations += 1;
			}
		}
		if (running.length > 0 && config.reportRunning && drafts.length === 0) {
			const status = this.#statusDraft(running, false);
			if (status) drafts.push(status);
		}
		return { drafts, requestContinue };
	}

	/** Wake-up: the notice for one finished task, handed over as soon as it lands. */
	wakeDraft(task: BgTask): ReportDraft | undefined {
		const config = this.#getConfig();
		if (!config.enabled || !config.wakeOnComplete) return undefined;
		if (!isTerminal(task.status) || task.detachedAt === null) return undefined;
		const draft = this.#noticeDraft([task]);
		if (draft) this.#getRegistry().markReported([task]);
		return draft;
	}
}
