/**
 * Argument completion for `/bg`, as plain data.
 *
 * Pi calls `getArgumentCompletions(argumentPrefix)` with everything typed after the command name and
 * replaces that text with the returned `value`, so a value always names the whole argument string
 * (for example `report turn`). A trailing space in `value` leaves the cursor ready for the next word.
 */

import type { BgConfig, ReportMode } from "./config.ts";
import { REPORT_MODES } from "./config.ts";
import { presetChoices, reportMeaning } from "./config-ui.ts";
import { isTerminal, type TaskStatus } from "./registry.ts";

export interface CompletionItem {
	value: string;
	label: string;
	description?: string;
}

export interface CompletionTask {
	id: string;
	status: TaskStatus;
	command: string;
}

export interface CompletionContext {
	config: BgConfig;
	tasks: readonly CompletionTask[];
}

export interface SubCommand {
	name: string;
	description: string;
	/** What follows in the menu, if anything. Shown in the completion description. */
	takes?: "task" | "seconds" | "mode" | "switch" | "none";
}

export const BG_SUBCOMMANDS: readonly SubCommand[] = [
	{ name: "list", description: "list tasks of this session", takes: "none" },
	{ name: "status", description: "status and log tail of one task", takes: "task" },
	{ name: "kill", description: "stop a running task", takes: "task" },
	{ name: "clear", description: "drop finished tasks from the list", takes: "none" },
	{ name: "on", description: "enable automatic backgrounding", takes: "none" },
	{ name: "off", description: "disable automatic backgrounding", takes: "none" },
	{ name: "after", description: "detach after N seconds, 0 = only when asked", takes: "seconds" },
	{ name: "report", description: "how running tasks reach the model", takes: "mode" },
	{ name: "wake", description: "wake the model when a task finishes", takes: "switch" },
	{ name: "config", description: "open the settings panel", takes: "none" },
];

function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1))}…`;
}

function taskCompletion(head: string, partial: string, ctx: CompletionContext, onlyRunning: boolean): CompletionItem[] {
	const items: CompletionItem[] = [];
	for (const task of ctx.tasks) {
		if (!task.id.startsWith(partial)) continue;
		if (onlyRunning && isTerminal(task.status)) continue;
		items.push({
			value: `${head} ${task.id}`,
			label: task.id,
			description: `${task.status} · ${oneLine(task.command, 48)}`,
		});
	}
	return items;
}

function firstWordCompletion(typed: string, ctx: CompletionContext): CompletionItem[] {
	const subcommands = BG_SUBCOMMANDS.filter((sub) => sub.name.startsWith(typed)).map((sub) => ({
		value: `${sub.name} `,
		label: sub.name,
		description: sub.description,
	}));
	const ids = ctx.tasks
		.filter((task) => task.id.startsWith(typed))
		.map((task) => ({
			value: `${task.id} `,
			label: task.id,
			description: `${task.status} · ${oneLine(task.command, 48)}`,
		}));
	return [...subcommands, ...ids];
}

/** Suggestions for the argument text typed after `/bg`. Empty when nothing fits. */
export function completeArgs(argumentPrefix: string, ctx: CompletionContext): CompletionItem[] {
	const trailingSpace = /\s$/.test(argumentPrefix);
	const trimmed = argumentPrefix.trim();
	const tokens = trimmed.length === 0 ? [] : trimmed.split(/\s+/);

	// Still typing (or about to type) the first word.
	if (tokens.length === 0) return firstWordCompletion("", ctx);
	if (tokens.length === 1 && !trailingSpace) return firstWordCompletion(tokens[0] ?? "", ctx);

	const sub = BG_SUBCOMMANDS.find((candidate) => candidate.name === tokens[0]);
	if (!sub) return [];
	const head = sub.name;
	if (sub.takes === "none") return [];
	if (tokens.length >= 3) return [];
	const partial = trailingSpace ? "" : (tokens[1] ?? "");

	switch (sub.takes) {
		case "task":
			return taskCompletion(head, partial, ctx, sub.name === "kill");
		case "seconds":
			return presetChoices("backgroundAfterSec", ctx.config.backgroundAfterSec)
				.filter((value) => value.startsWith(partial))
				.map((value) => ({
					value: `${head} ${value}`,
					label: value,
					description: value === "0" ? "only when the model asks" : `detach after ${value}s`,
				}));
		case "mode":
			return REPORT_MODES.filter((mode: ReportMode) => mode.startsWith(partial)).map((mode: ReportMode) => ({
				value: `${head} ${mode}`,
				label: mode,
				description: reportMeaning(mode),
			}));
		case "switch":
			return ["on", "off"]
				.filter((value) => value.startsWith(partial))
				.map((value) => ({
					value: `${head} ${value}`,
					label: value,
					description:
						value === (ctx.config.wakeOnComplete ? "on" : "off")
							? `already ${value}`
							: value === "on"
								? "hand the result to the model when it finishes"
								: "stay silent about finished tasks",
				}));
		default:
			return [];
	}
}
