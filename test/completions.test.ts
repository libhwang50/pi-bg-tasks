/**
 * `/bg` argument completion: subcommands, task ids, and the values each subcommand accepts.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_CONFIG } from "../src/config.ts";
import { BG_SUBCOMMANDS, completeArgs, type CompletionContext, type CompletionTask } from "../src/completions.ts";

const TASKS: CompletionTask[] = [
	{ id: "bg-1", status: "running", command: "npm run dev" },
	{ id: "bg-2", status: "completed", command: "npm test" },
	{ id: "bg-3", status: "running", command: "docker compose up --watch" },
];

function context(overrides: Partial<CompletionContext> = {}): CompletionContext {
	return { config: DEFAULT_CONFIG, tasks: TASKS, ...overrides };
}

const values = (items: { value: string }[]) => items.map((item) => item.value);

test("an empty argument offers every subcommand, ready for the next word", () => {
	const items = completeArgs("", context());
	assert.deepEqual(values(items).slice(0, BG_SUBCOMMANDS.length), BG_SUBCOMMANDS.map((sub) => `${sub.name} `));
	for (const item of items) {
		assert.ok(item.description && item.description.length > 0, `${item.label} says what it does`);
	}
});

test("a partial first word narrows to matching subcommands and task ids", () => {
	assert.deepEqual(values(completeArgs("st", context())), ["status "]);
	assert.deepEqual(values(completeArgs("c", context())), ["clear ", "config "]);
	assert.deepEqual(values(completeArgs("bg-", context())), ["bg-1 ", "bg-2 ", "bg-3 "]);
	assert.deepEqual(values(completeArgs("nope", context())), []);
});

test("status and kill complete task ids, and kill only offers stoppable ones", () => {
	assert.deepEqual(values(completeArgs("status ", context())), ["status bg-1", "status bg-2", "status bg-3"]);
	assert.deepEqual(values(completeArgs("status bg-3", context())), ["status bg-3"]);
	assert.deepEqual(values(completeArgs("kill ", context())), ["kill bg-1", "kill bg-3"]);
	assert.deepEqual(values(completeArgs("kill bg-2", context())), [], "bg-2 already finished");
	for (const item of completeArgs("status ", context())) {
		assert.match(item.description ?? "", /running|completed/);
		assert.match(item.description ?? "", /npm run dev|npm test|docker compose/);
	}
});

test("after suggests the current threshold first and other sensible ones", () => {
	const current = context({ config: { ...DEFAULT_CONFIG, backgroundAfterSec: 7 } });
	const items = completeArgs("after ", current);
	assert.equal(items[0]?.value, "after 7");
	assert.ok(values(items).includes("after 0"));
	assert.match(items.find((item) => item.value === "after 0")?.description ?? "", /only when/);
	assert.deepEqual(
		values(completeArgs("after 3", current)),
		values(items).filter((value) => value.startsWith("after 3")),
	);
});

test("report explains each mode as it completes it", () => {
	const items = completeArgs("report ", context());
	assert.deepEqual(values(items), ["report turn", "report settle", "report off"]);
	assert.match(items[0]?.description ?? "", /inside the run, before the next model request/);
	assert.match(items[1]?.description ?? "", /as a follow-up/);
	assert.deepEqual(values(completeArgs("report s", context())), ["report settle"]);
});

test("subcommands that take no arguments complete nothing more", () => {
	for (const typed of ["list ", "on ", "off ", "clear ", "config ", "list extra"]) {
		assert.deepEqual(completeArgs(typed, context()), [], typed);
	}
});

test("wake completes on and off and marks what is already set", () => {
	const on = context({ config: { ...DEFAULT_CONFIG, wakeOnComplete: true } });
	assert.deepEqual(values(completeArgs("wake ", on)), ["wake on", "wake off"]);
	assert.match(completeArgs("wake ", on)[0]?.description ?? "", /already on/);
	assert.match(completeArgs("wake ", on)[1]?.description ?? "", /stay silent about finished tasks/);
	assert.deepEqual(values(completeArgs("wake of", on)), ["wake off"]);
	const off = context({ config: { ...DEFAULT_CONFIG, wakeOnComplete: false } });
	assert.match(completeArgs("wake ", off)[0]?.description ?? "", /hand the result to the model/);
	assert.match(completeArgs("wake ", off)[1]?.description ?? "", /already off/);
	assert.deepEqual(values(completeArgs("wake", on)), ["wake "]);
});

test("forgotten leading spaces and half-typed words still work", () => {
	assert.deepEqual(values(completeArgs("  report ", context())), ["report turn", "report settle", "report off"]);
	assert.deepEqual(values(completeArgs("kill bg", context())), ["kill bg-1", "kill bg-3"]);
});

test("too many words complete nothing, and a session with no tasks still gets the menu", () => {
	assert.deepEqual(completeArgs("status bg-1 extra", context()), []);
	const empty = context({ tasks: [] });
	assert.deepEqual(values(completeArgs("kill ", empty)), []);
	assert.ok(completeArgs("", empty).length > 0);
});
