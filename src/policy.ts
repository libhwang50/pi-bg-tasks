/**
 * Per-call backgrounding decisions. Pure so they can be unit tested.
 */

import type { BgConfig } from "./config.ts";

export type BackgroundDirective = "auto" | "now" | "never";

export interface DecisionInput {
	/** Value of the optional `background` parameter on the bash tool. */
	requested?: unknown;
	command: string;
	config: BgConfig;
	/** Tasks currently occupying a slot (foreground-in-flight or backgrounded). */
	activeTasks: number;
}

export interface Decision {
	directive: BackgroundDirective;
	reason: string;
}

const DIRECTIVES: readonly BackgroundDirective[] = ["auto", "now", "never"];

export function isDirective(value: unknown): value is BackgroundDirective {
	return (DIRECTIVES as readonly unknown[]).includes(value);
}

export function matchesNever(patterns: readonly string[], command: string): string | undefined {
	for (const pattern of patterns) {
		try {
			if (new RegExp(pattern).test(command)) return pattern;
		} catch {
			// Invalid regexes are rejected while loading the config; be defensive anyway.
			continue;
		}
	}
	return undefined;
}

export function decide(input: DecisionInput): Decision {
	const { config, command } = input;
	// Pi validates tool parameters, but a hand-written caller or a future schema change should not
	// turn a typo into a silently foreground or background run.
	const requested = isDirective(input.requested) ? input.requested : "auto";
	if (!config.enabled) return { directive: "never", reason: "extension disabled" };
	if (requested === "never") return { directive: "never", reason: "requested by the model" };
	const blocked = matchesNever(config.neverBackground, command);
	if (blocked !== undefined) return { directive: "never", reason: `matches neverBackground /${blocked}/` };
	if (requested === "now") return { directive: "now", reason: "requested by the model" };
	if (input.activeTasks >= config.maxTasks) {
		return { directive: "never", reason: `task limit reached (${input.activeTasks} of ${config.maxTasks} running)` };
	}
	if (requested === "auto") {
		// An explicit "auto" means "follow the normal policy", so a disabled threshold means foreground.
		if (config.backgroundAfterSec <= 0) return { directive: "never", reason: "backgroundAfterSec is 0" };
		return { directive: "auto", reason: "requested by the model" };
	}
	if (config.backgroundAfterSec <= 0) return { directive: "never", reason: "backgroundAfterSec is 0" };
	return { directive: "auto", reason: `running longer than ${config.backgroundAfterSec}s` };
}
