import assert from "node:assert/strict";
import test from "node:test";

import { decide, matchesNever } from "../src/policy.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";

const config = (overrides = {}) => ({ ...DEFAULT_CONFIG, ...overrides });

test("defaults background long commands and report at settle", () => {
	const decision = decide({ command: "npm test", config: config(), activeTasks: 0 });
	assert.equal(decision.directive, "auto");
	assert.equal(config().reportRunning, "settle");
});

test("disabled extension never backgrounds", () => {
	const decision = decide({ command: "npm test", config: config({ enabled: false }), activeTasks: 0 });
	assert.equal(decision.directive, "never");
	assert.match(decision.reason, /disabled/);
});

test("the model can force either direction", () => {
	assert.equal(decide({ requested: "now", command: "sleep 1", config: config(), activeTasks: 0 }).directive, "now");
	assert.equal(
		decide({ requested: "never", command: "npm test", config: config(), activeTasks: 0 }).directive,
		"never",
	);
	// "never" wins even over an explicit now when a neverBackground pattern matches.
	assert.equal(
		decide({ requested: "now", command: "tail -f log", config: config({ neverBackground: ["^tail -f"] }), activeTasks: 0 })
			.directive,
		"never",
	);
});

test("a threshold of zero disables automatic backgrounding only", () => {
	const cfg = config({ backgroundAfterSec: 0 });
	assert.equal(decide({ command: "npm test", config: cfg, activeTasks: 0 }).directive, "never");
	assert.equal(decide({ requested: "now", command: "npm test", config: cfg, activeTasks: 0 }).directive, "now");
});

test("reaching the task limit keeps new commands in the foreground", () => {
	const decision = decide({ command: "npm test", config: config({ maxTasks: 2 }), activeTasks: 2 });
	assert.equal(decision.directive, "never");
	assert.match(decision.reason, /limit/);
	// An explicit request is deliberate, so it is allowed past the limit.
	assert.equal(
		decide({ requested: "now", command: "npm test", config: config({ maxTasks: 2 }), activeTasks: 2 }).directive,
		"now",
	);
});

test("an unrecognised directive is treated as auto, not as an error", () => {
	assert.equal(decide({ requested: "yes", command: "npm test", config: config(), activeTasks: 0 }).directive, "auto");
	assert.equal(
		decide({ requested: "yes", command: "npm test", config: config({ maxTasks: 1 }), activeTasks: 1 }).directive,
		"never",
	);
});

test("neverBackground matches as regex and ignores invalid patterns", () => {
	assert.equal(matchesNever(["^docker compose up"], "docker compose up -d"), "^docker compose up");
	assert.equal(matchesNever(["^docker"], "npm test"), undefined);
	assert.equal(matchesNever(["("], "anything"), undefined);
});
