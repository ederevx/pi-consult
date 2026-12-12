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
import { FallbackModels } from "./fallback-models.ts";
import { ConsultSettingsPresenter } from "./consult-settings-presenter.ts";
import { ConsultSettingsStore } from "./consult-settings-store.ts";
import { REASONING_LEVELS } from "./contracts.ts";

/** One configurable setting. */
export interface SettingSpec {
	/** The flat key the command and the dock use, and the row id. */
	key: string;
	/** The dock's left-column label. */
	label: string;
	path: readonly string[];
	kind: "boolean" | "enum" | "number" | "json" | "string" | "string-array" | "model";
	/** The submenu this leaf is shown under; absent means the root list. */
	group?: string;
	/** A value whose contents must never be echoed: shown as a masked count. */
	sensitive?: boolean;
	/** The key older releases spelled for this setting, still accepted. */
	legacyKey?: string;
	values?: readonly string[];
	/** Enum values come from the resolved fallback model, read when a value is
	 *  applied or the row opens, never from this static list. */
	valuesFromModel?: boolean;
	description: string;
}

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
	private static readonly SPECS: readonly SettingSpec[] = [
		{ key: "enabled", label: "Enabled", path: ["enabled"], kind: "boolean", values: ["false", "true"], description: "Enable pi-consult" },
		{ key: "confirmFirstConsult", label: "Confirm first brief", path: ["confirmFirstConsult"], kind: "boolean", values: ["false", "true"], description: "Ask before the first brief each session leaves this machine" },
		{ key: "maxConcurrent", label: "Concurrent consultants", path: ["maxConcurrent"], kind: "number", description: "Consultant processes allowed to run at once" },

		{ key: "claude.enabled", label: "Enabled", group: "claude", path: ["claude", "enabled"], kind: "boolean", values: ["false", "true"], description: "Allow the claude consultant" },
		{ key: "claude.command", label: "Command", group: "claude", path: ["claude", "command"], kind: "string", description: "Executable launched for consultations and availability checks. Use a trusted executable path or command name. Takes effect on /reload." },
		{ key: "claude.commandArgs", label: "Command arguments", group: "claude", path: ["claude", "commandArgs"], kind: "string-array", sensitive: true, description: "JSON array of arguments placed before the consultant's own arguments. Preserve argument order. Do not store credentials here. Takes effect on /reload." },
		{ key: "claude.model", label: "Model", group: "claude", path: ["claude", "model"], kind: "string", description: "Default claude model (empty for the CLI default)" },
		{ key: "claude.effort", label: "Reasoning effort", group: "claude", path: ["claude", "effort"], kind: "enum", values: ["low", "medium", "high", "xhigh"], description: "Reasoning effort passed to claude; unset follows the CLI default" },
		{ key: "claude.isolation", label: "Isolation", group: "claude", path: ["claude", "isolation"], kind: "enum", values: ["clean", "inherit"], description: "Run claude without (clean) or with (inherit) your own agent setup" },
		{ key: "claude.timeoutSeconds", label: "Timeout (seconds)", group: "claude", legacyKey: "claude.timeoutMs", path: ["claude", "timeoutSeconds"], kind: "number", description: "Per-consult timeout for claude, in whole seconds" },
		{ key: "claude.silenceNoticeSeconds", label: "Silence notice (seconds)", group: "claude", legacyKey: "claude.silenceNoticeMs", path: ["claude", "silenceNoticeSeconds"], kind: "number", description: "How long claude may print nothing before it is reported, in whole seconds" },

		{ key: "codex.enabled", label: "Enabled", group: "codex", path: ["codex", "enabled"], kind: "boolean", values: ["false", "true"], description: "Allow the codex consultant" },
		{ key: "codex.command", label: "Command", group: "codex", path: ["codex", "command"], kind: "string", description: "Executable launched for consultations and availability checks. Use a trusted executable path or command name. Takes effect on /reload." },
		{ key: "codex.commandArgs", label: "Command arguments", group: "codex", path: ["codex", "commandArgs"], kind: "string-array", sensitive: true, description: "JSON array of arguments placed before the consultant's own arguments. Preserve argument order. Do not store credentials here. Takes effect on /reload." },
		{ key: "codex.model", label: "Model", group: "codex", path: ["codex", "model"], kind: "string", description: "Default codex model (empty for the CLI default)" },
		{ key: "codex.effort", label: "Reasoning effort", group: "codex", path: ["codex", "effort"], kind: "enum", values: ["low", "medium", "high", "xhigh"], description: "Reasoning effort passed to codex; unset follows the CLI default" },
		{ key: "codex.isolation", label: "Isolation", group: "codex", path: ["codex", "isolation"], kind: "enum", values: ["clean", "inherit"], description: "Run codex without (clean) or with (inherit) your own agent setup" },
		{ key: "codex.windowsSandbox", label: "Windows sandbox", group: "codex", path: ["codex", "windowsSandbox"], kind: "enum", values: ["elevated", "mxc", "unelevated"], description: "Sandbox backend an isolated codex names on Windows; elevated is the fallback it documents where MXC cannot run" },
		{ key: "codex.timeoutSeconds", label: "Timeout (seconds)", group: "codex", legacyKey: "codex.timeoutMs", path: ["codex", "timeoutSeconds"], kind: "number", description: "Per-consult timeout for codex, in whole seconds" },
		{ key: "codex.silenceNoticeSeconds", label: "Silence notice (seconds)", group: "codex", legacyKey: "codex.silenceNoticeMs", path: ["codex", "silenceNoticeSeconds"], kind: "number", description: "How long codex may print nothing before it is reported, in whole seconds" },

		{ key: "artifactDir", label: "Artifact directory", group: "artifacts", path: ["artifactDir"], kind: "string", description: "Where briefs and answers are written" },
		{ key: "retentionDays", label: "Retention (days)", group: "artifacts", path: ["retentionDays"], kind: "number", description: "Days to keep consult artifacts" },

		{ key: "output.totalBytes", label: "Total output (bytes)", group: "output", path: ["output", "totalBytes"], kind: "number", description: "Bytes of consultant text kept for one consultation" },
		{ key: "output.answerBytes", label: "Answer limit (bytes)", group: "output", path: ["output", "answerBytes"], kind: "number", description: "Bytes of each answer returned to the model" },
		{ key: "output.maxLines", label: "Maximum lines", group: "output", path: ["output", "maxLines"], kind: "number", description: "Lines of consultant text kept for one consultation" },

		{ key: "gate.allow", label: "Allowed tools", group: "gate", path: ["gate", "allow"], kind: "string-array", description: "JSON array of tool names always allowed before the acknowledgement; an empty array falls back to the built-in list of five onboarding tools" },
		{ key: "gate.block", label: "Blocked tools", group: "gate", path: ["gate", "block"], kind: "string-array", description: "JSON array of tool names always blocked before the acknowledgement" },
		{ key: "gate.trustReadOnlyHint", label: "Trust read-only hints", group: "gate", path: ["gate", "trustReadOnlyHint"], kind: "boolean", values: ["false", "true"], description: "Trust a tool's self-declared readOnlyHint" },

		{ key: "fallback.enabled", label: "Enabled", group: "fallback", path: ["fallback", "enabled"], kind: "boolean", values: ["false", "true"], description: "Let an available pi model serve a consultation whose consultant failed" },
		{ key: "fallback.model", label: "Fallback model", group: "fallback", path: ["fallback", "model"], kind: "model", description: "The pi model that serves a failed consultation; unset follows pi's default" },
		{ key: "fallback.reasoning", label: "Reasoning", group: "fallback", path: ["fallback", "reasoning"], kind: "enum", valuesFromModel: true, description: "Reasoning effort for the fallback model; offered levels come from the model, unset follows its default" },
		{ key: "fallback.maxRounds", label: "Maximum rounds", group: "fallback", path: ["fallback", "maxRounds"], kind: "number", description: "Maximum model requests in one native fallback invocation, including its final answer" },
	];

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
			// Stored model identifiers may omit the provider.
			const value = spec.kind === "model" && typeof configured === "string" && configured
				? this.models?.resolve(configured)?.value ?? configured
				: configured;
			values.set(spec.key, ConsultSettings.displayFor(spec, value));
		}
		return values;
	}

	/** Validate and persist one setting. Returns an error, or undefined. */
	apply(key: string, value: string): string | undefined {
		const spec = ConsultSettings.specFor(key);
		if (!spec) return `unknown setting: ${key}`;
		// An older spelling is read in its own unit and stored canonically.
		const legacyMilliseconds = key !== spec.key && spec.legacyKey === key;
		// An empty model row removes the override, so the live default serves.
		if (spec.kind === "model" && value === "") {
			return this.models ? this.models.unset() : this.store.unset(spec.path);
		}
		// The enum's leading "default" row is the unset state, not a stored value.
		if (spec.kind === "enum" && value === "default") {
			return this.store.unset(spec.path);
		}
		const parsed = this.parse(spec, value);
		if (parsed.error !== undefined) return parsed.error;
		const stored = legacyMilliseconds
			? ConsultSettings.secondsFrom(parsed.value)
			: parsed.value;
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
			const spec = ConsultSettings.specFor(key);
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

	/** The declaration a key names, following an older spelling. */
	private static specFor(key: string): SettingSpec | undefined {
		return ConsultSettings.SPECS.find(
			(candidate) => candidate.key === key || candidate.legacyKey === key,
		);
	}

	/** Whole seconds from a stored millisecond value, rounded up so a positive
	 *  delay never becomes zero. */
	private static secondsFrom(value: unknown): number {
		return typeof value === "number" && Number.isFinite(value)
			? Math.ceil(value / 1000)
			: value;
	}

	/** A stored value as the surface displays and seeds it: flags as
	 *  `true`/`false`, and a sensitive list only as its cardinality. */
	private static displayFor(spec: SettingSpec, value: unknown): string {
		if (spec.sensitive && Array.isArray(value)) {
			const count = value.length;
			return count === 0 ? "[]" : `${count} ${count === 1 ? "argument" : "arguments"} (masked)`;
		}
		if (typeof value === "boolean") return value ? "true" : "false";
		if (value === undefined) return "";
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
			return Number.isSafeInteger(number) && number > 0
				? { value: number }
				: { error: `expected a positive whole number, got ${value}` };
		}
		if (spec.kind === "string-array" || spec.kind === "json") {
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
