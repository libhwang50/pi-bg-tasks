/**
 * The `/bg config` rows: what is editable, in what order, and what a choice does.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_CONFIG, type BgConfig } from "../src/config.ts";
import { applySetting, presetChoices, settingIds, settingSpecs } from "../src/config-ui.ts";

const INFO = { logDir: "/tmp/pi-bg-tasks/session-1" };

test("every editable setting has a row, in the order the panel shows them", () => {
	const specs = settingSpecs(DEFAULT_CONFIG, INFO);
	const editable = specs.filter((spec) => spec.values);
	// The config surface a user can change from the terminal, and nothing else.
	assert.deepEqual(
		editable.map((spec) => spec.id),
		[
			"enabled",
			"backgroundAfterSec",
			"reportRunning",
			"reportComplete",
			"displayRunning",
			"displayComplete",
			"batchWindowMs",
			"maxTasks",
			"maxTaskSec",
			"statusMaxTasks",
			"statusTailBytes",
			"keepOnShutdown",
			"keepForegroundLogs",
			"ui",
			"reset",
		],
	);
	assert.equal(specs.find((spec) => spec.id === "logDir")?.currentValue, INFO.logDir);
	// settingIds() is what a caller would use to validate a row id; it must match the rows exactly.
	assert.deepEqual(settingIds().sort(), specs.map((spec) => spec.id).sort());
});

test("read-only rows show their value but cannot be changed", () => {
	const specs = settingSpecs({ ...DEFAULT_CONFIG, neverBackground: ["^git push"] }, INFO);
	const patterns = specs.find((spec) => spec.id === "neverBackground");
	assert.equal(patterns?.currentValue, "1");
	assert.equal(patterns?.values, undefined);
	assert.equal(applySetting(DEFAULT_CONFIG, "neverBackground", "2"), undefined);
	assert.equal(applySetting(DEFAULT_CONFIG, "logDir", "/elsewhere"), undefined);
	assert.equal(applySetting(DEFAULT_CONFIG, "nonsense", "x"), undefined);
});

test("each offered value round-trips through applySetting", () => {
	const config: BgConfig = { ...DEFAULT_CONFIG, backgroundAfterSec: 7, maxTaskSec: 90 };
	for (const spec of settingSpecs(config, INFO)) {
		if (!spec.values) continue;
		const applied = applySetting(config, spec.id, spec.currentValue);
		if (spec.id === "reset") {
			assert.deepEqual(applied?.config.backgroundAfterSec, DEFAULT_CONFIG.backgroundAfterSec);
			continue;
		}
		assert.ok(applied, `${spec.id} accepts its own current value`);
		assert.equal(applied.display, spec.currentValue, `${spec.id} displays the stored value`);
		const stored = (applied.config as unknown as Record<string, unknown>)[spec.id];
		assert.equal(String(stored), spec.currentValue, `${spec.id} stores what it displays`);
	}
});

test("choices start from the value in use, so cycling stays predictable", () => {
	const specs = settingSpecs({ ...DEFAULT_CONFIG, backgroundAfterSec: 7 }, INFO);
	const row = specs.find((spec) => spec.id === "backgroundAfterSec");
	assert.equal(row?.currentValue, "7");
	assert.equal(row?.values?.[0], "7");
	assert.ok((row?.values ?? []).includes("0"), "0 (only when asked) is always reachable");
	assert.deepEqual(presetChoices("backgroundAfterSec", 7)[0], "7");
	assert.deepEqual(presetChoices("statusTailBytes", 0), ["0", "120", "600", "1200", "4000"]);
});

test("applying a choice returns a new config and a one-line note", () => {
	const applied = applySetting(DEFAULT_CONFIG, "enabled", "false");
	assert.equal(DEFAULT_CONFIG.enabled, true, "the original config is never mutated");
	assert.equal(applied?.config.enabled, false);
	assert.equal(applied?.display, "false");
	assert.equal(applied?.note, "enabled=false");

	const numeric = applySetting(DEFAULT_CONFIG, "backgroundAfterSec", "45");
	assert.equal(numeric?.config.backgroundAfterSec, 45);

	const running = applySetting(DEFAULT_CONFIG, "reportRunning", "turn");
	assert.equal(running?.config.reportRunning, "turn");
	assert.equal(running?.note, "reportRunning=turn");

	const complete = applySetting(DEFAULT_CONFIG, "reportComplete", "off");
	assert.equal(complete?.config.reportComplete, "off");
	assert.equal(complete?.note, "reportComplete=off");
});

test("values that are not sensible are refused instead of stored", () => {
	for (const bad of ["abc", "-5", "", "NaN", "Infinity"]) {
		assert.equal(applySetting(DEFAULT_CONFIG, "backgroundAfterSec", bad), undefined, `${bad} is refused`);
	}
	assert.equal(applySetting(DEFAULT_CONFIG, "reportRunning", "loud"), undefined);
	assert.equal(applySetting(DEFAULT_CONFIG, "reportComplete", "loud"), undefined);
	assert.equal(applySetting(DEFAULT_CONFIG, "enabled", "yes")?.config.enabled, false, "anything but true turns it off");
});

test("reset restores defaults but keeps the patterns from the config file", () => {
	const config: BgConfig = { ...DEFAULT_CONFIG, backgroundAfterSec: 1, maxTasks: 99, neverBackground: ["^ssh "] };
	const applied = applySetting(config, "reset", "press enter");
	assert.equal(applied?.config.backgroundAfterSec, DEFAULT_CONFIG.backgroundAfterSec);
	assert.equal(applied?.config.maxTasks, DEFAULT_CONFIG.maxTasks);
	assert.deepEqual(applied?.config.neverBackground, ["^ssh "]);
});
