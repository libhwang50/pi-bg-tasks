/**
 * The settings list for `/bg config`, drawn with the same component Pi's own settings screen uses.
 *
 * `ctx.ui.custom()` gives the component keyboard focus; the pi-tui `SettingsList` handles the cursor,
 * Enter/Space cycling, and Escape, and `getSettingsListTheme()` colors it like the rest of the UI.
 * Everything about which rows exist and what a choice does lives in src/config-ui.ts; this file only
 * draws them and forwards the result.
 */

import { getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { SettingsList, Text, type Component, type SettingItem } from "@earendil-works/pi-tui";

import { applySetting, settingSpecs, type SettingInfo } from "./config-ui.ts";
import type { BgConfig } from "./config.ts";

export interface SettingsPanelDeps {
	/** Live configuration, read when the panel opens and after each change. */
	getConfig: () => BgConfig;
	/** Called for every accepted change so the session configuration is updated. */
	onApply: (next: BgConfig, id: string) => void;
	/** Log directory shown as a read-only row. */
	logDir: string;
	/** Rendered hint line. */
	hint?: string;
}

export interface SettingsPanelResult {
	/** Row ids whose value was changed while the panel was open. */
	changed: string[];
}

/** Header line plus the list itself; the list owns all key handling. */
class SettingsPanelComponent implements Component {
	#header: Component;
	#list: SettingsList;

	constructor(header: Component, list: SettingsList) {
		this.#header = header;
		this.#list = list;
	}

	invalidate(): void {
		this.#header.invalidate();
		this.#list.invalidate();
	}

	render(width: number): string[] {
		return [...this.#header.render(width), ...this.#list.render(width)];
	}

	handleInput(data: string): void {
		this.#list.handleInput(data);
	}
}

/**
 * Show the settings panel. Resolves when the user closes it (Escape or a change); resolves with the
 * rows that changed, which is what lets the caller report the effect in one line.
 */
export function openSettingsPanel(
	ctx: ExtensionCommandContext,
	deps: SettingsPanelDeps,
): Promise<SettingsPanelResult | undefined> {
	const logDir = deps.logDir;
	const initial = settingSpecs(deps.getConfig(), { logDir });
	const items: SettingItem[] = initial.map((spec) => ({
		id: spec.id,
		label: spec.label,
		description: spec.description,
		currentValue: spec.currentValue,
		...(spec.values ? { values: spec.values } : {}),
	}));
	const changed: string[] = [];

	return ctx.ui.custom<SettingsPanelResult | undefined>((_tui, theme, _keybindings, done) => {
		const list = new SettingsList(
			items,
			Math.min(items.length, 12),
			getSettingsListTheme(),
			(id, value) => {
				const applied = applySetting(deps.getConfig(), id, value);
				if (!applied) return; // read-only row, or a value we do not accept
				changed.push(id);
				deps.onApply(applied.config, id);
				// Reflect what was actually stored, then re-render every row for a reset.
				list.updateValue(id, applied.display);
				if (id === "reset") {
					for (const spec of settingSpecs(applied.config, { logDir })) list.updateValue(spec.id, spec.currentValue);
				}
				const descriptions = settingSpecs(deps.getConfig(), { logDir });
				for (const spec of descriptions) {
					const item = items.find((candidate) => candidate.id === spec.id);
					if (item) item.description = spec.description;
				}
				list.invalidate();
			},
			() => done({ changed }),
		);
		const hint = deps.hint ?? "enter or space changes a value · esc closes · changes apply to this session";
		const header = new Text(
			`${theme.fg("accent", "pi-bg-tasks")} ${theme.fg("muted", "settings")}\n${theme.fg("dim", hint)}`,
			1,
			0,
		);
		return new SettingsPanelComponent(header, list);
	});
}

/** Plain-text fallback for modes without a component UI (kept here so it matches the panel rows). */
export function settingsText(config: BgConfig, info: SettingInfo): string[] {
	return settingSpecs(config, info).map((spec) =>
		spec.values ? `${spec.label}: ${spec.currentValue}` : `${spec.label}: ${spec.currentValue} (read-only here)`,
	);
}
