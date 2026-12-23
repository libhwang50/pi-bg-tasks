/**
 * The settings list shown by `/bg config`, as plain data.
 *
 * The panel (src/settings-panel.ts) only maps these rows onto Pi's settings-list component, so what
 * is editable, in what order, with which preset choices, and what a choice does to the config all
 * lives here and is unit tested without a terminal.
 */

import { DEFAULT_CONFIG, REPORT_MODES, type BgConfig, type ReportMode } from "./config.ts";

export interface SettingSpec {
	id: string;
	label: string;
	description: string;
	/** Shown on the right. Editable rows round-trip this through `values`. */
	currentValue: string;
	/** Choices cycled by Enter/Space. Omitted for read-only rows. */
	values?: string[];
}

export interface SettingInfo {
	/** Where task logs live; shown as a read-only row. */
	logDir: string;
}

export interface ApplyResult {
	config: BgConfig;
	/** Value to show in the row after applying. */
	display: string;
	note: string;
}

type RowKind = "bool" | "number" | "report";
type ReportTarget = "running" | "complete";

interface RowDef {
	/** Config key this row edits. */
	id: keyof BgConfig;
	label: string;
	description: string;
	kind: RowKind;
	/** Sensible choices for numeric rows; the value in use is always offered first. */
	presets?: number[];
	/** Overrides the description for the current value (used by report rows). */
	describe?: (config: BgConfig) => string;
}

// What each mode does, in one line. The running modes deliberately say what they do not do: a
// reader who thinks a status block wakes the model will expect a build to loop the agent forever.
const RUNNING_MEANING: Record<ReportMode, string> = {
	turn: "a status block at the end of each turn; it never continues or wakes the model",
	settle: "a status block when the response ends; it never continues or wakes the model",
	off: "nothing about running tasks; pull with bg_status",
};

const COMPLETE_MEANING: Record<ReportMode, string> = {
	turn: "a result at the end of each turn, with the request that reads it; wakes a stopped model",
	settle: "a result the model is asked about when its response ends; bounded per run; wakes a stopped model",
	off: "nothing about finished tasks; pull with bg_status or bg_output",
};

/** Panel order. */
const ROWS: readonly RowDef[] = [
	{
		id: "enabled",
		label: "Background long commands",
		description: "off leaves Pi's built-in bash untouched",
		kind: "bool",
	},
	{
		id: "backgroundAfterSec",
		label: "Background after (s)",
		description: "seconds before detaching, 0 = only when asked",
		kind: "number",
		presets: [5, 10, 30, 45, 60, 120, 300, 0],
	},
	{
		id: "reportRunning",
		label: "Report running tasks",
		description: "how the model hears about tasks that are still running",
		kind: "report",
		describe: (config) => RUNNING_MEANING[config.reportRunning],
	},
	{
		id: "reportComplete",
		label: "Report finished tasks",
		description: "how the model hears about tasks that have finished",
		kind: "report",
		describe: (config) => COMPLETE_MEANING[config.reportComplete],
	},
	{
		id: "displayRunning",
		label: "Show running blocks to you",
		description: "the model gets them either way; off keeps a long build out of your transcript",
		kind: "bool",
	},
	{
		id: "displayComplete",
		label: "Show finished notices to you",
		description: "the model gets them either way; off keeps results out of your transcript",
		kind: "bool",
	},
	{
		id: "batchWindowMs",
		label: "Batch finished tasks (ms)",
		description: "gather tasks that finish together into one report, 0 = report each as it lands",
		kind: "number",
		presets: [0, 500, 1500, 3000, 6000, 15000],
	},
	{
		id: "maxTasks",
		label: "Max running tasks",
		description: "at once; finished tasks do not hold a slot",
		kind: "number",
		presets: [2, 4, 6, 12, 16, 24, 32],
	},
	{
		id: "maxTaskSec",
		label: "Task lifetime cap (s)",
		description: "0 = no cap",
		kind: "number",
		presets: [600, 1800, 3600, 7200, 86400],
	},
	{
		id: "statusMaxTasks",
		label: "Running rows per status block",
		description: "finished tasks are always all listed; running rows are trimmed",
		kind: "number",
		presets: [3, 5, 10, 16, 32],
	},
	{
		id: "statusTailBytes",
		label: "Output bytes per task",
		description: "tail included in status blocks, 0 = none",
		kind: "number",
		presets: [0, 120, 600, 1200, 4000],
	},
	{
		id: "keepOnShutdown",
		label: "Keep tasks after shutdown",
		description: "stop background commands when the session ends",
		kind: "bool",
	},
	{
		id: "keepForegroundLogs",
		label: "Keep foreground logs",
		description: "background logs are always kept",
		kind: "bool",
	},
	{
		id: "ui",
		label: "Terminal widget and notices",
		description: "widget above the editor, status line, notifications",
		kind: "bool",
	},
];

const READ_ONLY_IDS = new Set(["neverBackground", "logDir", "reset"]);

const boolText = (value: boolean): string => (value ? "true" : "false");
const rowById = (id: string): RowDef | undefined => ROWS.find((row) => row.id === id);

/** Choices for a numeric row, starting from the value in use so cycling stays predictable. */
function numericChoices(row: RowDef, current: number): string[] {
	const presets = (row.presets ?? []).filter((value) => value !== current);
	return [current, ...presets].map(String);
}

export function settingSpecs(config: BgConfig, info: SettingInfo): SettingSpec[] {
	const specs: SettingSpec[] = ROWS.map((row) => {
		const stored = config[row.id];
		const currentValue =
			row.kind === "bool" ? boolText(Boolean(stored)) : row.kind === "report" ? String(stored) : String(stored);
		const values =
			row.kind === "bool"
				? ["true", "false"]
				: row.kind === "report"
					? [...REPORT_MODES]
					: numericChoices(row, Number(stored));
		return {
			id: String(row.id),
			label: row.label,
			description: row.describe ? row.describe(config) : row.description,
			currentValue,
			values,
		};
	});
	specs.push(
		{
			id: "reset",
			label: "Reset to defaults",
			description: `defaults: after=${DEFAULT_CONFIG.backgroundAfterSec}s reportRunning=${DEFAULT_CONFIG.reportRunning} reportComplete=${DEFAULT_CONFIG.reportComplete} maxTasks=${DEFAULT_CONFIG.maxTasks}`,
			currentValue: "press enter",
			values: ["press enter"],
		},
		{
			id: "neverBackground",
			label: "Never-background patterns",
			description: "set them in the config file, they are matched against each command",
			currentValue: config.neverBackground.length === 0 ? "none" : String(config.neverBackground.length),
		},
		{
			id: "logDir",
			label: "Task logs",
			description: "one file per task, removed after 7 days",
			currentValue: info.logDir,
		},
	);
	return specs;
}

/**
 * Apply one choice from the settings list to a copy of `current`. Returns undefined for read-only or
 * unknown rows, and for values that are not sensible, so the panel can refuse the change.
 */
export function applySetting(current: BgConfig, id: string, chosen: string): ApplyResult | undefined {
	if (id === "reset") {
		return {
			config: { ...DEFAULT_CONFIG, neverBackground: current.neverBackground },
			display: "press enter",
			note: "reset settings to defaults for this session",
		};
	}
	const row = rowById(id);
	if (!row || READ_ONLY_IDS.has(id)) return undefined;
	if (row.kind === "bool") {
		const value = chosen === "true";
		return { config: { ...current, [row.id]: value } as BgConfig, display: boolText(value), note: `${String(row.id)}=${boolText(value)}` };
	}
	if (row.kind === "report") {
		if (!(REPORT_MODES as readonly string[]).includes(chosen)) return undefined;
		const key = row.id as "reportRunning" | "reportComplete";
		return { config: { ...current, [key]: chosen as ReportMode }, display: chosen, note: `${key}=${chosen}` };
	}
	const value = Number(chosen);
	// Only plain non-negative integers: "", "0x10", "1e3" and friends are not values a row offers.
	if (!/^\d+$/.test(chosen.trim()) || !Number.isFinite(value) || value < 0) return undefined;
	return { config: { ...current, [row.id]: value } as BgConfig, display: String(value), note: `${String(row.id)}=${value}` };
}

/** What a report mode does, for the panel row and for argument completion. */
export function reportMeaning(mode: ReportMode, target: ReportTarget): string {
	return target === "running" ? RUNNING_MEANING[mode] : COMPLETE_MEANING[mode];
}

/** Sensible choices for a numeric setting, starting with the value in use. */
export function presetChoices(id: keyof BgConfig, current: number): string[] {
	const row = rowById(id);
	if (!row || row.kind !== "number") return [String(current)];
	return numericChoices(row, current);
}

/** Every editable row id, for tests and for callers that want to validate ids. */
export function settingIds(): string[] {
	return [...ROWS.map((row) => String(row.id)), ...READ_ONLY_IDS];
}
