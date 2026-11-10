/**
 * pi-bg-tasks — Pi extension.
 *
 * Replaces the built-in `bash` tool with one that stops blocking on long-running commands: a command
 * still running after a configured time is detached, the tool call returns the output captured so far
 * plus a task id, and the command keeps running. Task status reaches the model either on every turn,
 * or when the run settles (the end of the model's response), or as soon as a task finishes, or never.
 *
 * Everything else about bash stays Pi's own implementation: truncation, temp files, PI_* environment
 * variables, renderers, error text. See src/bash-tool.ts.
 */

import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";

import { REPORT_MODES, resolveConfig, type BgConfig, type FlagValues } from "./src/config.ts";
import { reportMeaning } from "./src/config-ui.ts";
import { openSettingsPanel, settingsText } from "./src/settings-panel.ts";
import { BG_SUBCOMMANDS, completeArgs } from "./src/completions.ts";
import { isTerminal, TaskRegistry, type BgTask } from "./src/registry.ts";
import { StatusReporter, type ReportDraft } from "./src/reporter.ts";
import { createBgTools } from "./src/tools.ts";
import { createBackgroundingBashTool } from "./src/bash-tool.ts";
import { commandLabel, formatDuration, statusWord, widgetLines } from "./src/format.ts";

const WIDGET_KEY = "pi-bg-tasks";
const STATUS_KEY = "bg-tasks";
const LOG_ROOT = join(tmpdir(), "pi-bg-tasks");
const LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function sanitizeTag(value: string): string {
	return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "session";
}

function flagValues(pi: ExtensionAPI): FlagValues {
	const flags: FlagValues = {};
	if (pi.getFlag("bg-off") === true) flags.off = true;
	const after = pi.getFlag("bg-after");
	if (typeof after === "string" && after.length > 0) {
		const parsed = Number(after);
		flags.afterSec = Number.isFinite(parsed) ? parsed : Number.NaN;
	}
	const reportRunning = pi.getFlag("bg-report-running");
	if (typeof reportRunning === "string" && reportRunning.length > 0) flags.reportRunning = reportRunning;
	const reportComplete = pi.getFlag("bg-report-complete");
	if (typeof reportComplete === "string" && reportComplete.length > 0) flags.reportComplete = reportComplete;
	const batch = pi.getFlag("bg-batch-ms");
	if (typeof batch === "string" && batch.length > 0) {
		const parsed = Number(batch);
		flags.batchMs = Number.isFinite(parsed) ? parsed : Number.NaN;
	}
	return flags;
}

function toEntryDraft(draft: ReportDraft) {
	return {
		type: "custom_message" as const,
		customType: draft.customType,
		content: draft.content,
		display: draft.display,
		details: draft.details,
	};
}

/**
 * Only conversational modes can act on a message this extension adds: print and JSON modes send one
 * prompt, then read the last assistant message, so appending a status message there would hide the
 * answer and a requested continuation would be dropped. Those modes get a stderr notification instead.
 */
function conversationalMode(ctx: ExtensionContext): boolean {
	return ctx.mode === "tui" || ctx.mode === "rpc";
}

/** Best-effort cleanup of task logs left behind by older sessions. */
function pruneOldLogs(): void {
	try {
		if (!existsSync(LOG_ROOT)) return;
		const now = Date.now();
		for (const entry of readdirSync(LOG_ROOT)) {
			const dir = join(LOG_ROOT, entry);
			let files: string[];
			try {
				files = readdirSync(dir);
			} catch {
				continue;
			}
			for (const file of files) {
				if (!file.endsWith(".log")) continue;
				const path = join(dir, file);
				try {
					if (now - statSync(path).mtimeMs < LOG_RETENTION_MS) continue;
					unlinkSync(path);
				} catch {
					// Ignore files that vanished or are still in use.
				}
			}
		}
	} catch {
		// Cleanup must never fail a session.
	}
}

export default function (pi: ExtensionAPI): void {
	pi.registerFlag("bg-off", {
		type: "boolean",
		description: "Run this session without automatic backgrounding (background=\"now\" still works).",
	});
	pi.registerFlag("bg-after", {
		type: "string",
		description: "Seconds a bash command may run before it is moved to the background.",
	});
	pi.registerFlag("bg-report-running", {
		type: "string",
		description: `When running tasks are reported to the model: ${REPORT_MODES.join(" | ")}.`,
	});
	pi.registerFlag("bg-report-complete", {
		type: "string",
		description: `When finished tasks are reported to the model: ${REPORT_MODES.join(" | ")}.`,
	});
	pi.registerFlag("bg-batch-ms", {
		type: "string",
		description: "Milliseconds spent gathering finished tasks into one report (0 reports each task as it lands).",
	});

	// Flags are not available while the extension loads, so the first pass ignores them and is redone
	// on session_start. Tool descriptions are refreshed then as well.
	const initial = resolveConfig({ cwd: process.cwd(), env: process.env });
	let config: BgConfig = initial.config;
	let configWarnings: string[] = initial.warnings;
	let registry: TaskRegistry | undefined;
	let reporter = new StatusReporter({ getRegistry: () => currentRegistry(), getConfig: () => config });
	let lastCtx: ExtensionContext | undefined;
	let unsubscribeSettled: (() => void) | undefined;
	let wakeTimer: ReturnType<typeof setTimeout> | undefined;
	// Whether a run is in progress right now, which decides where a finished result belongs: at a turn
	// boundary inside the run, or as a turn of its own once the model has stopped.
	let runActive = false;

	/** Tools and the reporter ask for the registry instead of capturing one, so /new and /resume work. */
	function currentRegistry(): TaskRegistry {
		if (!registry) {
			// Defensive fallback for tool calls that happen before session_start.
			registry = new TaskRegistry({ dir: join(LOG_ROOT, sanitizeTag(`pid-${process.pid}`)) });
			bindRegistryEvents(registry);
		}
		return registry;
	}

	function trackedTasks(): BgTask[] {
		return (registry?.list() ?? []).filter((task) => task.detachedAt !== null);
	}

	function refreshUi(): void {
		const ctx = lastCtx;
		if (!ctx || ctx.mode !== "tui") return;
		if (!config.enabled || !config.ui) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const owned = trackedTasks();
		const lines = widgetLines(owned, Date.now());
		ctx.ui.setWidget(WIDGET_KEY, lines.length > 0 ? lines : undefined);
		const running = owned.filter((task) => !isTerminal(task.status)).length;
		ctx.ui.setStatus(STATUS_KEY, running > 0 ? `bg: ${running} running` : undefined);
	}

	function registerBashTool(): void {
		pi.registerTool(
			createBackgroundingBashTool({
				getRegistry: () => currentRegistry(),
				getConfig: () => config,
				onDetached: () => refreshUi(),
			}) as unknown as ToolDefinition,
		);
}

	function cancelWakeFlush(): void {
		if (wakeTimer === undefined) return;
		clearTimeout(wakeTimer);
		wakeTimer = undefined;
	}

	/**
	 * Whether a finished result may be handed to the model by itself at this moment.
	 *
	 * `reportComplete: "settle"` always may: that is what the follow-up queue is for.
	 * `reportComplete: "turn"` is delivered inside the run at a turn boundary while one is going, and
	 * only starts a turn of its own once the model has settled - which is what keeps a result that
	 * arrives late from being stranded until some later request.
	 */
	function mayWakeNow(): boolean {
		if (config.reportComplete === "off") return false;
		return config.reportComplete === "settle" || !runActive;
	}

	/** One message for everything that has finished since the last one, then nothing is pending. */
	function flushWake(): void {
		cancelWakeFlush();
		const ctx = lastCtx;
		if (!ctx || !conversationalMode(ctx)) return;
		// A run is in progress and "turn" owns the report: its next turn boundary, or the one below at
		// run end, delivers it. Nothing to do here.
		if (!mayWakeNow()) return;
		const draft = reporter.wakeBatch();
		if (draft) pi.sendMessage(draft, { triggerTurn: true, deliverAs: "followUp" });
	}

	/** Open the batching window. Later finishes join it instead of opening a new one. */
	function armWakeWindow(): void {
		if (wakeTimer !== undefined || config.batchWindowMs <= 0) return;
		wakeTimer = setTimeout(flushWake, config.batchWindowMs);
	}

	/**
	 * A finished task starts a short window instead of sending at once: commands that finish together - a
	 * build fan-out, several tests - are acted on as one set, so they are reported as one set. Later
	 * arrivals join the open window rather than reopening it, which keeps the wait bounded.
	 */
	function scheduleWakeFlush(): void {
		if (config.batchWindowMs <= 0) {
			flushWake();
			return;
		}
		armWakeWindow();
	}

	function bindRegistryEvents(target: TaskRegistry): void {
		unsubscribeSettled?.();
		unsubscribeSettled = target.onSettled((task: BgTask) => {
			if (task.detachedAt === null) return; // a foreground command leaves nothing behind
			refreshUi();
			const ctx = lastCtx;
			if (ctx && config.ui) {
				// In print and JSON modes this writes to stderr, which keeps stdout clean.
				ctx.ui.notify(
					`${task.id} ${statusWord(task.status)} · ${commandLabel(task.command, 60)} · log: ${task.outputPath}`,
					task.status === "completed" ? "info" : "warning",
				);
			}
			// A finished result is worth the model's attention: `reportComplete` decides whether it goes
			// into Pi's follow-up queue, is attached to the current run, or stays quiet.
			if (config.reportComplete !== "off" && ctx && conversationalMode(ctx)) scheduleWakeFlush();
		});
	}

	registerBashTool();
	for (const tool of createBgTools({
		getRegistry: () => currentRegistry(),
		getConfig: () => config,
		onChanged: () => refreshUi(),
	})) {
		pi.registerTool(tool);
	}

	pi.on("session_start", (_event, ctx) => {
		lastCtx = ctx;
		const resolved = resolveConfig({ cwd: ctx.cwd, env: process.env, flags: flagValues(pi) });
		config = resolved.config;
		configWarnings = resolved.warnings;
		// A fresh registry per session: task ids and logs belong to the session that created them.
		registry = new TaskRegistry({ dir: join(LOG_ROOT, sanitizeTag(ctx.sessionManager.getSessionId())) });
		reporter = new StatusReporter({ getRegistry: () => currentRegistry(), getConfig: () => config });
		bindRegistryEvents(registry);
		pruneOldLogs();
		registerBashTool();
		if (configWarnings.length > 0) ctx.ui.notify(`pi-bg-tasks: ${configWarnings[0]}`, "warning");
		refreshUi();
	});

	pi.on("session_shutdown", (_event, ctx) => {
		lastCtx = ctx;
		if (registry) {
			if (!config.keepOnShutdown) registry.stopAll("session ended");
			registry.closeAll();
		}
		unsubscribeSettled?.();
		unsubscribeSettled = undefined;
		cancelWakeFlush();
		ctx.ui.setWidget(WIDGET_KEY, undefined);
		ctx.ui.setStatus(STATUS_KEY, undefined);
	});

	pi.on("agent_start", (_event, ctx) => {
		lastCtx = ctx;
		runActive = true;
		reporter.beginRun();
	});

	// The run has settled: nothing of ours is going to run again on its own. Under
	// `reportComplete: "turn"` a result that finished too late for a turn boundary to carry it must not
	// wait for some later request, so the window is opened here.
	pi.on("agent_settled", () => {
		runActive = false;
		if (config.reportComplete === "turn" && (registry?.unreportedTerminal().length ?? 0) > 0) scheduleWakeFlush();
	});

	// Elapsed times are part of the widget, so refresh at turn boundaries rather than by timer.
	pi.on("turn_start", (_event, ctx) => {
		lastCtx = ctx;
		refreshUi();
	});

	// report-running / report-complete = "turn": notices at the end of a turn, before the next request.
	// A result attached here must be followed by the request that reads it: attaching it to the last
	// turn of a run would leave it in the transcript unread. The marker makes this one request per
	// batch, never a loop.
	pi.on("turn_end", (event) => {
		const { drafts, resultsAttached } = reporter.turnDrafts();
		if (drafts.length === 0) return;
		if (!resultsAttached || !event.context.canContinue) return { entries: [...event.entries, ...drafts.map(toEntryDraft)] };
		return { entries: [...event.entries, ...drafts.map(toEntryDraft)], continue: true };
	});

	// End of the model's response: finished results reach the model here, with at most a bounded
	// number of extra continuations. Single-shot modes already received the stderr notification, so
	// nothing is appended and no extra turn is forced.
	pi.on("agent_before_settle", (event, ctx) => {
		if (!conversationalMode(ctx)) return;
		const report = reporter.settleReport({ canContinue: event.context.canContinue });
		if (report.drafts.length === 0 && !report.requestContinue) return;
		// The settle path just handed over the finished results, so a pending wake window is redundant.
		// Under "turn" the window stays open: this path does not deliver them.
		if (config.reportComplete === "settle") cancelWakeFlush();
		return {
			entries: [...event.entries, ...report.drafts.map(toEntryDraft)],
			continue: event.continue === true || report.requestContinue,
		};
	});

	pi.registerCommand("bg", {
		description: "Background shell tasks: list, inspect, stop, and change settings",
		getArgumentCompletions: (argumentPrefix) => {
			const items = completeArgs(argumentPrefix, {
				config,
				tasks: currentRegistry()
					.list()
					.filter((task) => task.detachedAt !== null)
					.map((task) => ({ id: task.id, status: task.status, command: task.command })),
			});
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			lastCtx = ctx;
			const parts = args.trim().length === 0 ? [] : args.trim().split(/\s+/);
			const command = parts[0] ?? "";
			const tasks = currentRegistry();
			const owned = trackedTasks();
			const findTask = (id: string | undefined): BgTask | undefined => {
				if (!id) {
					ctx.ui.notify("usage: /bg <id>; /bg lists the task ids", "warning");
					return undefined;
				}
				const task = tasks.get(id);
				if (!task) ctx.ui.notify(`no task "${id}" in this session (ids look like bg-3)`, "warning");
				return task;
			};
			const show = (lines: string[], summary: string) => {
				ctx.ui.setWidget(WIDGET_KEY, lines.length > 0 ? lines : undefined);
				ctx.ui.notify(summary, "info");
				refreshUi();
			};
			const applyConfig = (next: BgConfig, note?: string) => {
				config = next;
				if (note) configWarnings = [...configWarnings, note];
				registerBashTool();
				refreshUi();
			};

			switch (command) {
				case "":
				case "list": {
					if (owned.length === 0) {
						ctx.ui.notify(
							`no background tasks; bash commands still running after ${config.backgroundAfterSec}s move to the background automatically`,
							"info",
						);
						return;
					}
					const running = owned.filter((task) => !isTerminal(task.status)).length;
					show(
						widgetLines(owned, Date.now(), Math.max(3, config.statusMaxTasks)),
						`${owned.length} task(s): ${running} running, ${owned.length - running} finished · logs in ${tasks.dir}`,
					);
					return;
				}
				case "status": {
					const task = findTask(parts[1]);
					if (!task) return;
					const tail = tasks.readTail(task, 2000).text.split("\n").slice(-20);
					show(
						[
							`${task.id} ${statusWord(task.status)} · ${formatDuration(((task.finishedAt ?? Date.now()) - task.startedAt) / 1000)} · ${task.command}`,
							`log: ${task.outputPath}`,
							...tail.map((line) => `  ${line}`),
						],
						`${task.id} ${statusWord(task.status)} · log: ${task.outputPath}`,
					);
					return;
				}
				case "kill": {
					const task = findTask(parts[1]);
					if (!task) return;
					const requested = tasks.requestKill(task, "stopped with /bg kill");
					ctx.ui.notify(
						requested ? `stop requested for ${task.id}` : `${task.id} already ${statusWord(task.status)}`,
						requested ? "info" : "warning",
					);
					refreshUi();
					return;
				}
				case "clear": {
					const removed = tasks.clearFinished();
					ctx.ui.notify(`cleared ${removed} finished task(s) from the list (log files kept)`, "info");
					refreshUi();
					return;
				}
				case "on":
				case "off": {
					applyConfig({ ...config, enabled: command === "on" }, "enable change applies to this session only; set \"enabled\" in the config file to keep it");
					ctx.ui.notify(`automatic backgrounding ${command === "on" ? "enabled" : "disabled"} for this session`, "info");
					return;
				}
				case "after": {
					const value = Number(parts[1]);
					if (!Number.isFinite(value) || value < 0) {
						ctx.ui.notify("usage: /bg after <seconds>; 0 disables automatic backgrounding", "warning");
						return;
					}
					applyConfig({ ...config, backgroundAfterSec: value });
					ctx.ui.notify(`commands are backgrounded after ${value}s in this session`, "info");
					return;
				}
				case "report-running": {
					const mode = parts[1];
					if (!REPORT_MODES.includes(mode as (typeof REPORT_MODES)[number])) {
						ctx.ui.notify(
							`usage: /bg report-running <${REPORT_MODES.join(" | ")}> (${REPORT_MODES.map((name) => `${name}: ${reportMeaning(name, "running")}`).join("; ")})`,
							"warning",
						);
						return;
					}
					applyConfig({ ...config, reportRunning: mode as BgConfig["reportRunning"] });
					ctx.ui.notify(`running-task reporting set to "${mode}" for this session`, "info");
					return;
				}
				case "report-complete": {
					const mode = parts[1];
					if (!REPORT_MODES.includes(mode as (typeof REPORT_MODES)[number])) {
						ctx.ui.notify(
							`usage: /bg report-complete <${REPORT_MODES.join(" | ")}> (${REPORT_MODES.map((name) => `${name}: ${reportMeaning(name, "complete")}`).join("; ")})`,
							"warning",
						);
						return;
					}
					applyConfig({ ...config, reportComplete: mode as BgConfig["reportComplete"] });
					ctx.ui.notify(`finished-task reporting set to "${mode}" for this session`, "info");
					return;
				}
				case "config": {
					// Same component Pi's own settings screen uses, so the panel behaves like /settings:
					// arrows move, enter or space changes a value, esc closes. Other modes get the same rows as text.
					if (ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
						const result = await openSettingsPanel(ctx, {
							getConfig: () => config,
							onApply: (next) => applyConfig(next),
							logDir: tasks.dir,
						});
						refreshUi();
						const changed = result?.changed ?? [];
						if (changed.length > 0) {
							ctx.ui.notify(`changed for this session: ${changed.join(", ")} · set them in the config file to keep`, "info");
						}
						return;
					}
					const rows = settingsText(config, { logDir: tasks.dir });
					ctx.ui.notify(["pi-bg-tasks settings for this session:", ...rows].join("\n"), "info");
					return;
				}
				default: {
					const task = tasks.get(command);
					if (task) {
						ctx.ui.notify(`${task.id} ${statusWord(task.status)} · log: ${task.outputPath}`, "info");
						show(widgetLines([task], Date.now(), 2), `${task.id} ${statusWord(task.status)} · log: ${task.outputPath}`);
						return;
					}
					ctx.ui.notify(
						`usage: /bg ${BG_SUBCOMMANDS.map((sub) => sub.name).join(" | ")} | <id>  (tab completes arguments)`,
						"info",
					);
				}
			}
		},
	});
}
