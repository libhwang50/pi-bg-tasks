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

test("the two blocks can be hidden from the transcript without hiding them from the model", () => {
	assert.equal(DEFAULT_CONFIG.displayRunning, false, "a running build does not clutter the transcript");
	assert.equal(DEFAULT_CONFIG.displayComplete, true, "results are worth showing");
	assert.deepEqual(parseConfigValues({ displayRunning: true, displayComplete: false }, "unit").values, {
		displayRunning: true,
		displayComplete: false,
	});
	assert.deepEqual(envLayer({ PI_BG_DISPLAY_RUNNING: "on", PI_BG_DISPLAY_COMPLETE: "off" }).values, {
		displayRunning: true,
		displayComplete: false,
	});
	assert.equal(parseConfigValues({ displayRunning: "yes" }, "unit").warnings.length, 1);
});

test("names that are no longer settings are reported instead of guessed at", () => {
	for (const retired of ["report", "wakeOnComplete"]) {
		const layer = parseConfigValues({ [retired]: "turn" }, "unit");
		assert.deepEqual(layer.values, {});
		assert.match(layer.warnings[0] ?? "", new RegExp(`unknown setting "${retired}"`));
	}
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

test("each report flag sets only its own key", () => {
	const running = flagLayer({ reportRunning: "turn" });
	assert.deepEqual(running.values, { reportRunning: "turn" });
	const complete = flagLayer({ reportComplete: "off" });
	assert.deepEqual(complete.values, { reportComplete: "off" });
});

test("--bg-off disables backgrounding through a flag", () => {
	const resolved = resolveConfig({
		cwd: process.cwd(),
		env: { PI_BG_CONFIG_FILE: join(tempDir(), "missing.json") },
		flags: { off: true },
	});
	assert.equal(resolved.config.enabled, false);
});
