/**
 * Configuration for pi-bg-tasks.
 *
 * Layers, lowest precedence first:
 *   1. defaults
 *   2. `$PI_BG_CONFIG_FILE`, or `~/.pi/agent/bg-tasks.json` (user)
 *   3. `.pi/bg-tasks.json` (project, overrides the user file key by key)
 *   4. environment variables (`PI_BG_*`)
 *   5. command-line flags (`--bg-off`, `--bg-after`, `--bg-report-running`, `--bg-report-complete`)
 *
 * This module has no Pi imports so it can be unit tested on its own.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type ReportMode = "turn" | "settle" | "off";

export const REPORT_MODES: readonly ReportMode[] = ["turn", "settle", "off"];

export interface BgConfig {
	/** Master switch. When false the bash tool behaves exactly like Pi's built-in bash. */
	enabled: boolean;
	/**
	 * Seconds a foreground command may run before it is moved to the background.
	 * 0 disables automatic backgrounding (the model can still ask for it).
	 */
	backgroundAfterSec: number;
	/**
	 * When the model is told about tasks that are still running:
	 * - "turn": a status block at the end of every turn, before the next model request. This is where
	 *   a steering message lands, so the model sees it inside the run it is already doing.
	 * - "settle": a status block when the model's response would end, as a follow-up would.
	 * - "off": never proactively; the model and the user pull status themselves.
	 */
	reportRunning: ReportMode;
	/**
	 * When the model is told about tasks that have finished:
	 * - "turn": a completion report at the end of every turn, inside the current run.
	 * - "settle": a completion report when the model's response would end; it goes through Pi's
	 *   follow-up queue, so it starts a turn when the model is already idle. This is the wake-up path.
	 * - "off": never proactively; finished results stay quiet until the model asks with bg_status or
	 *   bg_output.
	 */
	reportComplete: ReportMode;
	/**
	 * How long to gather finished tasks before reporting them, in milliseconds. Tasks that finish inside
	 * one window are reported together, because the model acts on the set of results rather than on one
	 * command at a time. 0 reports each task the moment it lands.
	 */
	batchWindowMs: number;
	/**
	 * Concurrent background tasks. A command that would be one more than this stays in the foreground;
	 * finished tasks are kept for inspection but do not hold a slot, and an explicit
	 * `background: "now"` is honoured past the limit.
	 */
	maxTasks: number;
	/** Hard lifetime cap for backgrounded tasks, in seconds. 0 means no cap. */
	maxTaskSec: number;
	/** Kill background tasks when the session shuts down. */
	keepOnShutdown: boolean;
	/** Keep task log files after a foreground command completes (background logs are always kept). */
	keepForegroundLogs: boolean;
	/** Maximum tasks listed in one status block. */
	statusMaxTasks: number;
	/** Bytes of log tail included per task in status blocks. 0 omits output. */
	statusTailBytes: number;
	/** Regex sources for commands that must never be moved to the background. */
	neverBackground: string[];
	/** Show the terminal widget and notifications (interactive modes only). */
	ui: boolean;
}

export const DEFAULT_CONFIG: BgConfig = {
	enabled: true,
	backgroundAfterSec: 20,
	reportRunning: "settle",
	reportComplete: "settle",
	batchWindowMs: 1500,
	maxTasks: 8,
	maxTaskSec: 0,
	keepOnShutdown: false,
	keepForegroundLogs: false,
	statusMaxTasks: 8,
	statusTailBytes: 300,
	neverBackground: [],
	ui: true,
};

export interface ConfigLayer {
	source: string;
	values: Partial<BgConfig>;
	warnings: string[];
}

export interface ResolvedConfig {
	config: BgConfig;
	warnings: string[];
	sources: string[];
}

const NUMBER_FIELDS = [
	"backgroundAfterSec",
	"maxTasks",
	"maxTaskSec",
	"statusMaxTasks",
	"statusTailBytes",
	"batchWindowMs",
] as const;
const BOOLEAN_FIELDS = ["enabled", "keepOnShutdown", "keepForegroundLogs", "ui"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReportMode(value: unknown): value is ReportMode {
	return typeof value === "string" && (REPORT_MODES as readonly string[]).includes(value);
}

function applyModeValue(
	value: unknown,
	key: "reportRunning" | "reportComplete",
	values: Record<string, unknown>,
	warnings: string[],
	where: string,
): void {
	if (!isReportMode(value)) {
		warnings.push(`${where}: "${key}" must be one of ${REPORT_MODES.join(", ")}, ignored.`);
		return;
	}
	values[key] = value;
}

/**
 * Apply the old `report` key. It described running-task reporting, so it maps onto `reportRunning`;
 * the removed `complete` mode also implies a finish report, so it maps onto `reportComplete`.
 */
function applyLegacyReport(value: unknown, values: Record<string, unknown>, warnings: string[], where: string): void {
	if (typeof value !== "string") {
		warnings.push(`${where}: "report" must be one of ${REPORT_MODES.join(", ")}, ignored.`);
		return;
	}
	if (value === "complete") {
		if (values.reportRunning === undefined) values.reportRunning = "settle";
		if (values.reportComplete === undefined) values.reportComplete = "settle";
		warnings.push(
			`${where}: "report": "complete" is not a mode any more; using reportRunning "settle" and reportComplete "settle".`,
		);
		return;
	}
	if (!isReportMode(value)) {
		warnings.push(`${where}: "report" must be one of ${REPORT_MODES.join(", ")}, ignored.`);
		return;
	}
	if (values.reportRunning === undefined) values.reportRunning = value;
	warnings.push(`${where}: "report" is now "reportRunning"; using "${value}".`);
}

/** Validate one untrusted object into a partial config, collecting human-readable problems. */
export function parseConfigValues(raw: unknown, source: string): ConfigLayer {
	const values: Record<string, unknown> = {};
	const warnings: string[] = [];
	if (!isRecord(raw)) {
		return { source, values: {}, warnings: [`${source}: expected a JSON object, ignored.`] };
	}

	let legacyReport: unknown;
	let legacyWake: boolean | undefined;
	let legacyRunningFlag: boolean | undefined;

	for (const [key, value] of Object.entries(raw)) {
		if ((NUMBER_FIELDS as readonly string[]).includes(key)) {
			if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
				values[key] = value;
			} else {
				warnings.push(`${source}: "${key}" must be a number >= 0, ignored.`);
			}
			continue;
		}
		if ((BOOLEAN_FIELDS as readonly string[]).includes(key)) {
			if (typeof value === "boolean") {
				values[key] = value;
			} else {
				warnings.push(`${source}: "${key}" must be true or false, ignored.`);
			}
			continue;
		}
		if (key === "reportRunning") {
			if (isReportMode(value)) {
				values.reportRunning = value;
			} else if (typeof value === "boolean") {
				legacyRunningFlag = value;
			} else {
				warnings.push(`${source}: "reportRunning" must be one of ${REPORT_MODES.join(", ")}, ignored.`);
			}
			continue;
		}
		if (key === "reportComplete") {
			applyModeValue(value, "reportComplete", values, warnings, source);
			continue;
		}
		if (key === "report") {
			legacyReport = value;
			continue;
		}
		if (key === "wakeOnComplete") {
			if (typeof value === "boolean") legacyWake = value;
			else warnings.push(`${source}: "wakeOnComplete" must be true or false, ignored.`);
			continue;
		}
		if (key === "neverBackground") {
			if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
				const patterns = value as string[];
				for (const pattern of patterns) {
					try {
						new RegExp(pattern);
					} catch {
						warnings.push(`${source}: "neverBackground" has an invalid regex ${JSON.stringify(pattern)}, ignored.`);
					}
				}
				values.neverBackground = patterns.filter((pattern) => {
					try {
						new RegExp(pattern);
						return true;
					} catch {
						return false;
					}
				});
			} else {
				warnings.push(`${source}: "neverBackground" must be an array of regex strings, ignored.`);
			}
			continue;
		}
		warnings.push(`${source}: unknown setting "${key}", ignored.`);
	}

	if (legacyReport !== undefined) applyLegacyReport(legacyReport, values, warnings, source);
	if (legacyWake !== undefined) {
		if (values.reportComplete === undefined) values.reportComplete = legacyWake ? "settle" : "off";
		warnings.push(`${source}: "wakeOnComplete" is now "reportComplete"; using "${String(values.reportComplete)}".`);
	}
	if (legacyRunningFlag !== undefined) {
		if (values.reportRunning === undefined) {
			const fromReport = isReportMode(legacyReport) ? legacyReport : "settle";
			values.reportRunning = legacyRunningFlag ? fromReport : "off";
		}
		warnings.push(`${source}: "reportRunning" used to be a boolean; use the reportRunning mode instead.`);
	}

	return { source, values: values as Partial<BgConfig>, warnings };
}

/** Shallow key-by-key merge; later layers win. */
export function mergeLayers(layers: readonly ConfigLayer[]): ResolvedConfig {
	const config = { ...DEFAULT_CONFIG };
	const neverBackground = [...DEFAULT_CONFIG.neverBackground];
	const warnings: string[] = [];
	const sources: string[] = [];
	for (const layer of layers) {
		sources.push(layer.source);
		warnings.push(...layer.warnings);
		for (const [key, value] of Object.entries(layer.values)) {
			if (value === undefined) continue;
			if (key === "neverBackground") {
				neverBackground.length = 0;
				neverBackground.push(...(value as string[]));
				continue;
			}
			(config as unknown as Record<string, unknown>)[key] = value;
		}
	}
	config.neverBackground = neverBackground;
	return { config, warnings, sources };
}

export function userConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.PI_BG_CONFIG_FILE;
	if (explicit) return explicit;
	return join(homedir(), ".pi", "agent", "bg-tasks.json");
}

export function projectConfigPath(cwd: string): string {
	return join(cwd, ".pi", "bg-tasks.json");
}

function readJsonFile(path: string): { raw: unknown } | undefined {
	try {
		if (!existsSync(path)) return undefined;
		return { raw: JSON.parse(readFileSync(path, "utf8")) as unknown };
	} catch (error) {
		return { raw: { __invalid: error instanceof Error ? error.message : String(error) } };
	}
}

/** Environment overrides. Unknown or malformed values produce warnings, never hard failures. */
export function envLayer(env: NodeJS.ProcessEnv): ConfigLayer {
	const values: Record<string, unknown> = {};
	const warnings: string[] = [];
	const numeric = (name: string, key: (typeof NUMBER_FIELDS)[number]) => {
		const raw = env[name];
		if (raw === undefined || raw === "") return;
		const parsed = Number(raw);
		if (!Number.isFinite(parsed) || parsed < 0) {
			warnings.push(`environment ${name}: expected a number >= 0, ignored.`);
			return;
		}
		values[key] = parsed;
	};
	numeric("PI_BG_AFTER_SEC", "backgroundAfterSec");
	numeric("PI_BG_MAX_TASKS", "maxTasks");
	numeric("PI_BG_TASK_TIMEOUT_SEC", "maxTaskSec");
	numeric("PI_BG_STATUS_TAIL_BYTES", "statusTailBytes");
	numeric("PI_BG_BATCH_MS", "batchWindowMs");

	// Old aliases first, then the clearer keys so the new names win when both are set.
	const legacyReport = env.PI_BG_REPORT;
	if (legacyReport !== undefined && legacyReport !== "") applyLegacyReport(legacyReport, values, warnings, "environment PI_BG_REPORT");

	const runningRaw = env.PI_BG_REPORT_RUNNING;
	if (runningRaw !== undefined && runningRaw !== "") {
		if (isReportMode(runningRaw)) {
			values.reportRunning = runningRaw;
		} else if (runningRaw === "true" || runningRaw === "1" || runningRaw === "yes" || runningRaw === "on") {
			// Backward compatibility with the old boolean PI_BG_REPORT_RUNNING.
			if (values.reportRunning === undefined) values.reportRunning = "settle";
			warnings.push("environment PI_BG_REPORT_RUNNING: boolean true is legacy; use a mode instead.");
		} else if (runningRaw === "false" || runningRaw === "0" || runningRaw === "no" || runningRaw === "off") {
			values.reportRunning = "off";
			warnings.push("environment PI_BG_REPORT_RUNNING: boolean false is legacy; use \"off\" instead.");
		} else {
			warnings.push(`environment PI_BG_REPORT_RUNNING: must be one of ${REPORT_MODES.join(", ")}, ignored.`);
		}
	}

	const completeRaw = env.PI_BG_REPORT_COMPLETE;
	if (completeRaw !== undefined && completeRaw !== "") {
		applyModeValue(completeRaw, "reportComplete", values, warnings, "environment PI_BG_REPORT_COMPLETE");
	}

	const wakeRaw = env.PI_BG_WAKE;
	if (wakeRaw !== undefined && wakeRaw !== "") {
		const truthy = wakeRaw === "1" || wakeRaw === "true" || wakeRaw === "yes" || wakeRaw === "on";
		const falsy = wakeRaw === "0" || wakeRaw === "false" || wakeRaw === "no" || wakeRaw === "off";
		if (!truthy && !falsy) {
			warnings.push("environment PI_BG_WAKE: expected a boolean, ignored.");
		} else {
			if (values.reportComplete === undefined) values.reportComplete = truthy ? "settle" : "off";
			warnings.push(`environment PI_BG_WAKE is now PI_BG_REPORT_COMPLETE; using "${String(values.reportComplete)}".`);
		}
	}

	const flag = (name: string, key: "enabled" | "keepOnShutdown" | "keepForegroundLogs" | "ui", invert = false) => {
		const raw = env[name];
		if (raw === undefined || raw === "") return;
		const truthy = raw === "1" || raw === "true" || raw === "yes" || raw === "on";
		const falsy = raw === "0" || raw === "false" || raw === "no" || raw === "off";
		if (!truthy && !falsy) {
			warnings.push(`environment ${name}: expected a boolean, ignored.`);
			return;
		}
		values[key] = invert ? !truthy : truthy;
	};
	flag("PI_BG_DISABLE", "enabled", true);
	flag("PI_BG_KEEP_ON_SHUTDOWN", "keepOnShutdown");
	flag("PI_BG_UI", "ui");

	const never = env.PI_BG_NEVER;
	if (never !== undefined && never !== "") {
		values.neverBackground = never
			.split(",")
			.map((item) => item.trim())
			.filter((item) => item.length > 0);
	}

	return { source: "environment", values: values as Partial<BgConfig>, warnings };
}

export interface FlagValues {
	off?: boolean;
	afterSec?: number;
	report?: string;
	reportRunning?: string;
	reportComplete?: string;
	wake?: boolean;
	batchMs?: number;
}

/** Command-line overrides from flags this extension registers. */
export function flagLayer(flags: FlagValues): ConfigLayer {
	const values: Record<string, unknown> = {};
	const warnings: string[] = [];
	if (flags.off === true) values.enabled = false;
	if (flags.afterSec !== undefined) {
		if (Number.isFinite(flags.afterSec) && flags.afterSec >= 0) values.backgroundAfterSec = flags.afterSec;
		else warnings.push("flag --bg-after: expected a number >= 0, ignored.");
	}
	if (flags.report !== undefined) applyLegacyReport(flags.report, values, warnings, "flag --bg-report");
	if (flags.reportRunning !== undefined) {
		applyModeValue(flags.reportRunning, "reportRunning", values, warnings, "flag --bg-report-running");
	}
	if (flags.reportComplete !== undefined) {
		applyModeValue(flags.reportComplete, "reportComplete", values, warnings, "flag --bg-report-complete");
	}
	if (flags.wake !== undefined) {
		if (values.reportComplete === undefined) values.reportComplete = flags.wake ? "settle" : "off";
		warnings.push(`flag --bg-wake is now --bg-report-complete; using "${String(values.reportComplete)}".`);
	}
	if (flags.batchMs !== undefined) {
		if (Number.isFinite(flags.batchMs) && flags.batchMs >= 0) values.batchWindowMs = flags.batchMs;
		else warnings.push("flag --bg-batch-ms: expected a number >= 0, ignored.");
	}
	return { source: "command line", values: values as Partial<BgConfig>, warnings };
}

/** Read every layer for a session and resolve the effective configuration. */
export function resolveConfig(options: { cwd: string; env?: NodeJS.ProcessEnv; flags?: FlagValues }): ResolvedConfig {
	const env = options.env ?? process.env;
	const layers: ConfigLayer[] = [];
	const userPath = userConfigPath(env);
	const projectPath = projectConfigPath(options.cwd);
	for (const path of [userPath, projectPath]) {
		const parsed = readJsonFile(path);
		if (!parsed) continue;
		if (isRecord(parsed.raw) && typeof parsed.raw.__invalid === "string") {
			layers.push({ source: path, values: {}, warnings: [`${path}: invalid JSON (${parsed.raw.__invalid}), ignored.`] });
			continue;
		}
		layers.push(parseConfigValues(parsed.raw, path));
	}
	layers.push(envLayer(env));
	if (options.flags) layers.push(flagLayer(options.flags));
	return mergeLayers(layers);
}
