import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_CONFIG, envLayer, flagLayer, mergeLayers, parseConfigValues, resolveConfig } from "../src/config.ts";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pi-bg-config-"));
}

test("defaults report both running and finished tasks at settle", () => {
	assert.equal(DEFAULT_CONFIG.enabled, true);
	assert.equal(DEFAULT_CONFIG.reportRunning, "settle");
	assert.equal(DEFAULT_CONFIG.reportComplete, "settle");
	assert.ok(DEFAULT_CONFIG.backgroundAfterSec > 0);
});

test("the two report keys have the same mode choices, set by file, environment or flags", () => {
	assert.deepEqual(parseConfigValues({ reportRunning: "turn", reportComplete: "off" }, "unit").values, {
		reportRunning: "turn",
		reportComplete: "off",
	});
	assert.deepEqual(envLayer({ PI_BG_REPORT_RUNNING: "turn", PI_BG_REPORT_COMPLETE: "turn" }).values, {
		reportRunning: "turn",
		reportComplete: "turn",
	});
	assert.deepEqual(flagLayer({ reportRunning: "settle", reportComplete: "off" }).values, {
		reportRunning: "settle",
		reportComplete: "off",
	});
	assert.equal(parseConfigValues({ reportRunning: "loud" }, "unit").warnings.length, 1);
	assert.equal(parseConfigValues({ reportComplete: "maybe" }, "unit").warnings.length, 1);
});

test("old report and wake keys map onto the clearer pair and say so", () => {
	const report = parseConfigValues({ report: "turn" }, "unit");
	assert.deepEqual(report.values, { reportRunning: "turn" });
	assert.match(report.warnings[0] ?? "", /now "reportRunning"/);

	const wake = parseConfigValues({ wakeOnComplete: false }, "unit");
	assert.deepEqual(wake.values, { reportComplete: "off" });
	assert.match(wake.warnings[0] ?? "", /now "reportComplete"/);

	const complete = parseConfigValues({ report: "complete" }, "unit");
	assert.deepEqual(complete.values, { reportRunning: "settle", reportComplete: "settle" });
	assert.match(complete.warnings[0] ?? "", /not a mode any more/);

	const oldBoolean = parseConfigValues({ reportRunning: false }, "unit");
	assert.deepEqual(oldBoolean.values, { reportRunning: "off" });
	assert.match(oldBoolean.warnings[0] ?? "", /used to be a boolean/);

	const env = envLayer({ PI_BG_REPORT: "complete" });
	assert.equal(env.values.reportRunning, "settle");
	assert.equal(env.values.reportComplete, "settle");
	assert.match(env.warnings[0] ?? "", /PI_BG_REPORT/);
});

test("finished tasks are gathered into one report for a bounded window", () => {
	assert.ok(DEFAULT_CONFIG.batchWindowMs > 0, "near-simultaneous finishes share a message by default");
	assert.deepEqual(parseConfigValues({ batchWindowMs: 0 }, "unit").values, { batchWindowMs: 0 });
	assert.deepEqual(envLayer({ PI_BG_BATCH_MS: "2500" }).values, { batchWindowMs: 2500 });
	assert.deepEqual(flagLayer({ batchMs: 0 }).values, { batchWindowMs: 0 });
	assert.equal(parseConfigValues({ batchWindowMs: "soon" }, "unit").warnings.length, 1);
	assert.equal(flagLayer({ batchMs: Number.NaN }).warnings.length, 1);
});

test("bad values are reported and ignored instead of failing startup", () => {
	const layer = parseConfigValues(
		{ reportRunning: "every-turn", backgroundAfterSec: -5, enabled: "yes", ui: false, nope: 1 },
		"unit",
	);
	assert.deepEqual(layer.values, { ui: false });
	assert.equal(layer.warnings.length, 4);
	assert.match(layer.warnings[0] ?? "", /reportRunning/);
	assert.match(layer.warnings[3] ?? "", /unknown setting/);
});

test("invalid regexes in neverBackground are dropped with a warning", () => {
	const layer = parseConfigValues({ neverBackground: ["^sleep", "("] }, "unit");
	assert.deepEqual(layer.values.neverBackground, ["^sleep"]);
	assert.equal(layer.warnings.length, 1);
});

test("later layers override earlier ones key by key", () => {
	const merged = mergeLayers([
		{ source: "user", values: { backgroundAfterSec: 30, reportRunning: "turn" }, warnings: [] },
		{ source: "project", values: { reportRunning: "off" }, warnings: [] },
	]);
	assert.equal(merged.config.backgroundAfterSec, 30);
	assert.equal(merged.config.reportRunning, "off");
	assert.deepEqual(merged.config.neverBackground, []);
});

test("environment overrides come after files", () => {
	const dir = tempDir();
	writeFileSync(join(dir, "bg-tasks.json"), JSON.stringify({ backgroundAfterSec: 45 }));
	const resolved = resolveConfig({
		cwd: process.cwd(),
		env: {
			PI_BG_CONFIG_FILE: join(dir, "bg-tasks.json"),
			PI_BG_AFTER_SEC: "5",
			PI_BG_REPORT_RUNNING: "turn",
			PI_BG_REPORT_COMPLETE: "off",
		},
	});
	assert.equal(resolved.config.backgroundAfterSec, 5);
	assert.equal(resolved.config.reportRunning, "turn");
	assert.equal(resolved.config.reportComplete, "off");
});

test("invalid environment values warn and change nothing", () => {
	const layer = envLayer({ PI_BG_AFTER_SEC: "soon", PI_BG_REPORT_RUNNING: "loud", PI_BG_DISABLE: "1" });
	assert.deepEqual(layer.values, { enabled: false });
	assert.equal(layer.warnings.length, 2);
});

test("project config overrides user config, and flags beat both", () => {
	const user = tempDir();
	const project = tempDir();
	mkdirSync(join(project, ".pi"), { recursive: true });
	writeFileSync(join(user, "bg-tasks.json"), JSON.stringify({ backgroundAfterSec: 60, reportRunning: "turn" }));
	writeFileSync(join(project, ".pi", "bg-tasks.json"), JSON.stringify({ backgroundAfterSec: 15 }));
	const resolved = resolveConfig({
		cwd: project,
		env: { PI_BG_CONFIG_FILE: join(user, "bg-tasks.json"), PI_BG_AFTER_SEC: "8" },
		flags: { afterSec: 2 },
	});
	assert.equal(resolved.config.backgroundAfterSec, 2);
	assert.equal(resolved.config.reportRunning, "turn");
});

test("malformed config files are reported, not fatal", () => {
	const project = tempDir();
	mkdirSync(join(project, ".pi"), { recursive: true });
	writeFileSync(join(project, ".pi", "bg-tasks.json"), "{ not json");
	const resolved = resolveConfig({ cwd: project, env: { PI_BG_CONFIG_FILE: join(project, "missing.json") } });
	assert.equal(resolved.config.backgroundAfterSec, DEFAULT_CONFIG.backgroundAfterSec);
	assert.equal(resolved.warnings.length, 1);
	assert.match(resolved.warnings[0] ?? "", /invalid JSON/);
});

test("flags translate into config values, and bad ones are reported", () => {
	const layer = flagLayer({ off: true, afterSec: 7, reportRunning: "turn", reportComplete: "off" });
	assert.deepEqual(layer.values, {
		enabled: false,
		backgroundAfterSec: 7,
		reportRunning: "turn",
		reportComplete: "off",
	});
	const bad = flagLayer({ afterSec: Number.NaN, reportRunning: "loud", reportComplete: "loud" });
	assert.deepEqual(bad.values, {});
	assert.equal(bad.warnings.length, 3);
});

test("old flags still mean the same thing", () => {
	const legacyReport = flagLayer({ report: "turn" });
	assert.deepEqual(legacyReport.values, { reportRunning: "turn" });
	assert.match(legacyReport.warnings[0] ?? "", /reportRunning/);

	const legacyWake = flagLayer({ wake: false });
	assert.deepEqual(legacyWake.values, { reportComplete: "off" });
	assert.match(legacyWake.warnings[0] ?? "", /--bg-report-complete/);

	// The clearer flags win when both old and new are supplied.
	const both = flagLayer({ report: "off", reportRunning: "turn", wake: false, reportComplete: "settle" });
	assert.deepEqual(both.values, { reportRunning: "turn", reportComplete: "settle" });
});

test("--bg-off disables backgrounding through a flag", () => {
	const resolved = resolveConfig({
		cwd: process.cwd(),
		env: { PI_BG_CONFIG_FILE: join(tempDir(), "missing.json") },
		flags: { off: true },
	});
	assert.equal(resolved.config.enabled, false);
});
