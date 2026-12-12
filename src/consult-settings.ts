/**
 * pi-consult — the `/consult-settings` command.
 *
 * Owns the user-facing settings surface: the catalog of configurable keys,
 * their parsing, and their display. Persistence belongs to
 * `ConsultSettingsStore`, which owns the `piConsult` namespace of pi's
 * `settings.json`; this class never touches the file itself. It is
 * registered even when the extension is disabled, so it can turn the
 * extension back on, and it warns once per session when a retired
 * `pi-consult.json` or `PI_CONSULT_CONFIG` is still around.
 */

import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { ConsultConfig } from "./consult-config.ts";
import { SettingSpecs } from "./consult-setting-specs.ts";
import type { SettingSpec } from "./consult-setting-specs.ts";
import { FallbackModels } from "./fallback-models.ts";
import { ConsultSettingsPresenter } from "./consult-settings-presenter.ts";
import { ConsultSettingsStore } from "./consult-settings-store.ts";
import { REASONING_LEVELS } from "./contracts.ts";

export type { SettingSpec } from "./consult-setting-specs.ts";

/** The live model catalogue a "model" row selects from; injected so the
 *  command works without a session context. */
export interface ModelChoices {
	/** Every eligible fallback model: identifier, label, and search text. */
	choices(): { value: string; label: string; search?: string }[];
	/** The model an unset selection resolves to, when one does. */
	defaultChoice(): { value: string; label: string } | undefined;
	/** Resolve a configured selection (or the pi default when unset) against
	 *  the live catalogue. */
	resolve(configured?: string):
		| { value: string; label: string; model: import("./fallback-models.ts").CatalogueModel }
		| undefined;
	/** Remove the stored model override; returns an error, or undefined. */
	unset(): string | undefined;
}

export class ConsultSettings {
	private static readonly SPECS: readonly SettingSpec[] = SettingSpecs.ALL;

	private readonly store: ConsultSettingsStore;
	private readonly models: ModelChoices | undefined;
	private warned = false;

	constructor(store: ConsultSettingsStore = new ConsultSettingsStore(), models?: ModelChoices) {
		this.store = store;
		this.models = models;
	}

	/** Register the command and the legacy-configuration notice with pi. */
	register(pi: ExtensionAPI): void {
		pi.on("session_start", (_event, ctx: ExtensionContext) => {
			this.warnLegacy(ctx);
		});
		pi.registerCommand("consult-settings", {
			description:
				"View or change pi-consult settings (writes the piConsult namespace " +
				"of ~/.pi/agent/settings.json).",
			handler: async (args: string, ctx: ExtensionCommandContext) => {
				await this.handle(args, ctx);
			},
		});
	}

	/** Every configurable setting, in dock order. */
	specs(): readonly SettingSpec[] {
		return ConsultSettings.SPECS;
	}

	/** The current effective value of every setting, as display strings. */
	current(): Map<string, string> {
		const config = ConsultConfig.load(this.store);
		const values = new Map<string, string>();
		for (const spec of ConsultSettings.SPECS) {
			const configured = config.value(spec.path);
			let value: unknown = configured;
			if (spec.kind === "model") {
				// Stored model identifiers may omit the provider.
				if (typeof configured === "string" && configured) {
					value = this.models?.resolve(configured)?.value ?? configured;
				} else if (spec.key === "fallback.model") {
					// An unset fallback shows the model pi would actually use.
					value = this.models?.defaultChoice()?.value;
				}
			}
			values.set(spec.key, ConsultSettings.displayFor(spec, value));
		}
		return values;
	}

	/** Validate and persist one setting. Returns an error, or undefined. */
	apply(key: string, value: string): string | undefined {
		const spec = SettingSpecs.for(key);
		if (!spec) return `unknown setting: ${key}`;
		// An older spelling is read in its own unit and stored canonically.
		const legacyMilliseconds = key !== spec.key && spec.legacyKey === key;
		// The live model picker's empty row removes the fallback override.
		if (spec.kind === "model" && value === "") {
			return this.models ? this.models.unset() : this.store.unset(spec.path);
		}
		// A declared unset label is the unset state, not a stored value.
		if (
			spec.unsetLabel !== undefined &&
			((spec.kind === "enum" && value === "default") ||
				(spec.kind === "string" && value.trim() === ""))
		) {
			return this.store.unset(spec.path);
		}
		const parsed = this.parse(spec, value);
		if (parsed.error !== undefined) return parsed.error;
		// An empty list on a setting that falls back to a declared default
		// removes the override rather than storing an empty array.
		if (
			spec.emptyListResets &&
			Array.isArray(parsed.value) &&
			parsed.value.length === 0
		) {
			return this.store.unset(spec.path);
		}
		// A legacy spelling is converted into the canonical unit, then validated
		// by the same declaration decoder the canonical value uses.
		// The declaration's decoder is the one authority on an acceptable value,
		// so a bound it declares also holds for a new edit.
		const stored = legacyMilliseconds
			? SettingSpecs.decodeLegacy(spec, parsed.value)
			: spec.decode(parsed.value);
		if (stored === undefined) {
			return `expected a valid ${spec.label.toLowerCase()}, got ${value}`;
		}
		return this.store.set(spec.path, stored);
	}

	/** Remove the whole `piConsult` namespace. Returns an error, or undefined. */
	reset(): string | undefined {
		return this.store.reset();
	}

	private async handle(args: string, ctx: ExtensionCommandContext): Promise<void> {
		const trimmed = args.trim();
		if (trimmed === "reset") {
			const error = this.reset();
			this.notify(
				ctx,
				error ??
					`pi-consult: removed the ${ConsultSettingsStore.NAMESPACE} namespace from ` +
						`${this.store.path()}. Defaults take effect on /reload.`,
				error ? "error" : "info",
			);
			return;
		}
		if (trimmed === "list" || trimmed === "show") {
			this.notify(ctx, this.listing());
			return;
		}
		const equals = trimmed.indexOf("=");
		if (equals > 0) {
			const key = trimmed.slice(0, equals).trim();
			const value = trimmed.slice(equals + 1).trim();
			const error = this.apply(key, value);
			// The submitted value is never echoed: a sensitive row carries
			// arguments, and an accepted one is already visible in its own row.
			const spec = SettingSpecs.for(key);
			this.notify(
				ctx,
				error ??
					`pi-consult: saved ${spec?.label ?? key}. Stored in the ` +
						`${ConsultSettingsStore.NAMESPACE} namespace of ${this.store.path()}. ` +
						"Takes effect on /reload.",
				error ? "error" : "info",
			);
			return;
		}
		if (trimmed && equals !== 0) {
			this.notify(ctx, `usage: /consult-settings [list | reset | key=value]`);
			return;
		}
		if (!ctx.hasUI) {
			this.notify(ctx, this.listing());
			return;
		}
		await this.present(ctx);
	}

	/**
	 * Open pi's settings dock; when no TUI can host it, or presentation fails,
	 * answer with the listing so the command always does something. A failure
	 * says why: a silent fallback reads as the command doing nothing.
	 */
	private async present(ctx: ExtensionCommandContext): Promise<void> {
		const presented = await new ConsultSettingsPresenter(this).present(ctx);
		if (presented.shown) return;
		if ("failure" in presented) {
			this.notify(
				ctx,
				`pi-consult: settings presentation failed: ${presented.failure}\n` +
					`${this.listing()}\n` +
					"change them with /consult-settings <key>=<value>.",
				"error",
			);
			return;
		}
		this.notify(ctx, this.listing());
	}

	/** A stored or effective value as the surface displays and seeds it: flags
	 *  as `true`/`false`, an unset setting as its declared label, and a
	 *  sensitive list only as its cardinality. */
	private static displayFor(spec: SettingSpec, value: unknown): string {
		if (spec.sensitive && Array.isArray(value)) {
			const count = value.length;
			return count === 0 ? "[]" : `${count} ${count === 1 ? "argument" : "arguments"} (masked)`;
		}
		if (value === undefined) return spec.unsetLabel ?? "";
		if (typeof value === "boolean") return value ? "true" : "false";
		if (typeof value === "object" && value !== null) return JSON.stringify(value);
		return String(value);
	}

	/** Warn once per session when a retired configuration source is present. */
	private warnLegacy(ctx: ExtensionContext): void {
		if (this.warned) return;
		const legacy = this.store.legacySources();
		const retiredFile = legacy.file && !this.store.hasNamespace();
		if (!legacy.env && !retiredFile) return;
		this.warned = true;
		if (!ctx.hasUI) return;
		const notice =
			`pi-consult v0.7: legacy configuration is no longer loaded. Copy its settings ` +
			`into the ${ConsultSettingsStore.NAMESPACE} object in ${this.store.path()}, then ` +
			"/reload." +
			(legacy.env ? " PI_CONSULT_CONFIG is no longer supported." : "");
		try {
			ctx.ui.notify(notice, "warning");
		} catch {
			// No notification surface; nothing else to do.
		}
	}

	private listing(): string {
		const current = this.current();
		const lines = ["pi-consult settings:"];
		for (const spec of ConsultSettings.SPECS) {
			lines.push(`  ${spec.key} = ${current.get(spec.key) || "(unset)"}`);
		}
		lines.push(`namespace: ${ConsultSettingsStore.NAMESPACE}`);
		lines.push(`file: ${this.store.path()}`);
		lines.push("change with /consult-settings <key>=<value>, or interactively with /consult-settings");
		return lines.join("\n");
	}

	/** The model choices a "model" row offers, for the dock's picker. */
	modelChoices(): { value: string; label: string; search?: string }[] {
		return this.models ? this.models.choices() : [];
	}

	/** The choice an unset model row resolves to, for the dock's picker. */
	modelDefault(): { value: string; label: string } | undefined {
		return this.models?.defaultChoice();
	}

	/** The stored fallback selection, separate from its effective display: an
	 *  unset fallback opens the picker on pi's default row, not on the explicit
	 *  row that happens to carry the same identifier. */
	modelSelection(): string {
		const configured = ConsultConfig.load(this.store).fallback.model;
		if (!configured) return "";
		return this.models?.resolve(configured)?.value ?? configured;
	}

	/** The reasoning levels the configured fallback model offers, for the
	 *  model-driven enum row; the full ThinkingLevel set (`off` excluded) when
	 *  no model resolves. */
	modelLevels(): readonly string[] | undefined {
		if (!this.models) return undefined;
		const configured = ConsultConfig.load(this.store).fallback.model;
		const resolved = this.models.resolve(configured || undefined);
		return resolved ? FallbackModels.levels(resolved.model) : [...REASONING_LEVELS];
	}

	private parse(spec: SettingSpec, value: string): { value?: unknown; error?: string } {
		if (spec.kind === "model") {
			const available = this.modelChoices();
			if (!available.some((choice) => choice.value === value)) {
				return { error: `model is not available: ${value}` };
			}
			return { value };
		}
		if (spec.kind === "boolean") {
			const text = value.toLowerCase();
			if (["on", "true", "yes", "1"].includes(text)) return { value: true };
			if (["off", "false", "no", "0"].includes(text)) return { value: false };
			return { error: `expected true or false, got ${value}` };
		}
		if (spec.kind === "enum") {
			const allowed = spec.valuesFromModel ? this.modelLevels() : spec.values;
			if (spec.valuesFromModel && !allowed?.length) {
				return { error: "the fallback model offers no reasoning levels" };
			}
			return allowed?.includes(value)
				? { value }
				: { error: `expected one of ${(allowed ?? []).join(", ")}` };
		}
		if (spec.kind === "number") {
			const number = Number(value);
			// The declaration's decoder owns the accepted range, including the
			// bound a millisecond-capable timer imposes on a timeout.
			return Number.isSafeInteger(number) && number > 0
				? { value: number }
				: { error: `expected a positive whole number, got ${value}` };
		}
		if (spec.kind === "string-array") {
			return ConsultSettings.parseStringArray(value);
		}
		return { value };
	}

	/** Validate a whole submitted array: element order, repeats and embedded
	 *  spaces are preserved, and every element must be a non-empty string. */
	private static parseStringArray(
		text: string,
	): { value: string[] } | { error: string } {
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return { error: "expected a JSON array of strings" };
		}
		if (
			!Array.isArray(parsed) ||
			!parsed.every(
				(item: unknown) => typeof item === "string" && item.trim().length > 0,
			)
		) {
			return { error: "expected an array of non-empty strings" };
		}
		return { value: parsed.map((item: string) => item.trim()) };
	}

	private notify(ctx: ExtensionCommandContext, text: string, level: "info" | "error" = "info"): void {
		try {
			ctx.ui.notify(text, level);
		} catch {
			// No notification surface; nothing else to do.
		}
	}
}
