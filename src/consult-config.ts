/**
 * pi-consult — configuration.
 *
 * Owns validating the effective settings against the declarations in
 * `consult-setting-specs.ts`. The values live in the `piConsult` namespace of
 * pi's own `settings.json`, read through `ConsultSettingsStore`; this class
 * touches no filesystem itself. Missing or malformed configuration falls back
 * to the declared default, and an older millisecond spelling is converted once
 * here, at the configuration boundary. Retired keys
 * (gate.allowBashBeforeConsult and gate.consultEffort) are ignored: their
 * mechanisms no longer exist.
 */

import { ConsultSettingsStore } from "./consult-settings-store.ts";
import { SettingSpecs } from "./consult-setting-specs.ts";
import type { ConsultantName, ReasoningLevel } from "./contracts.ts";

/** How isolated a consultant CLI run is from the user's own agent setup. */
export type Isolation = "clean" | "inherit";

/** A sandbox backend Codex's Windows configuration accepts. */
export type WindowsSandbox = "elevated" | "mxc" | "unelevated";

/** Model-thinking effort levels accepted by the supported CLIs. */
export type Effort = "low" | "medium" | "high" | "xhigh";

/** What every consultant has, whatever serves it. */
export interface ConsultantLimits {
	enabled: boolean;
	model?: string;
	/** Per-consult bound, in whole seconds. */
	timeoutSeconds: number;
	/** How long a run may print nothing before it is reported as stalled, in
	 *  whole seconds. At or above `timeoutSeconds` the notice can never fire. */
	silenceNoticeSeconds: number;
}

/** Per-consultant settings. */
export interface ConsultantSettings extends ConsultantLimits {
	/** The native executable to launch, shell-free. */
	command: string;
	/** Arguments that precede the CLI's own argv: the entry point when
	 *  `command` is an interpreter, or a fixed launcher argument. Normalized as
	 *  trimmed non-empty strings. */
	commandArgs: string[];
	effort?: Effort;
	isolation: Isolation;
	/** The sandbox backend an isolated codex names on Windows, where dropping
	 *  the user's configuration would otherwise leave it without one. */
	windowsSandbox?: WindowsSandbox;
}

/** The pi consultant: a pi model conversation with pi-consult's read tools. */
export interface PiSettings extends ConsultantLimits {
	reasoning?: ReasoningLevel;
	/** Most model requests in one invocation, final answer included. */
	maxRounds: number;
}

/** The Codex consultant always carries its Windows sandbox backend. */
export interface CodexSettings extends ConsultantSettings {
	windowsSandbox: WindowsSandbox;
}

/** Which tools the acknowledgement gate covers, before acknowledgement only. */
export interface GateSettings {
	/** Tool names always allowed, including other extensions' onboarding tools. */
	allow: string[];
	/** Tool names always blocked before the acknowledgement, whatever their annotations. */
	block: string[];
	/** Trust a tool's self-declared readOnlyHint. Off by default. */
	trustReadOnlyHint: boolean;
}

/** How much consultant text reaches the model, in bytes and lines. */
export interface OutputSettings {
	totalBytes: number;
	answerBytes: number;
	maxLines: number;
}

export class ConsultConfig {
	readonly enabled: boolean;
	readonly confirmFirstConsult: boolean;
	readonly artifactDir: string;
	readonly retentionDays: number;
	readonly maxConcurrent: number;
	readonly output: OutputSettings;
	readonly gate: GateSettings;
	readonly claude: ConsultantSettings;
	readonly codex: CodexSettings;
	readonly pi: PiSettings;
	private readonly byName: Readonly<Record<ConsultantName, ConsultantLimits>>;

	private constructor(raw: unknown, agentDir: string) {
		const value = <T>(key: string): T => ConsultConfig.value<T>(key, raw, agentDir);
		this.enabled = value<boolean>("enabled");
		this.confirmFirstConsult = value<boolean>("confirmFirstConsult");
		this.retentionDays = value<number>("retentionDays");
		this.maxConcurrent = value<number>("maxConcurrent");
		this.artifactDir = value<string>("artifactDir");

		this.output = {
			totalBytes: value<number>("output.totalBytes"),
			answerBytes: value<number>("output.answerBytes"),
			maxLines: value<number>("output.maxLines"),
		};

		this.gate = {
			allow: value<string[]>("gate.allow"),
			block: value<string[]>("gate.block"),
			trustReadOnlyHint: value<boolean>("gate.trustReadOnlyHint"),
		};

		this.pi = {
			enabled: value<boolean>("pi.enabled"),
			model: value<string | undefined>("pi.model"),
			reasoning: value<ReasoningLevel | undefined>("pi.reasoning"),
			maxRounds: value<number>("pi.maxRounds"),
			timeoutSeconds: value<number>("pi.timeoutSeconds"),
			silenceNoticeSeconds: value<number>("pi.silenceNoticeSeconds"),
		};

		this.claude = ConsultConfig.consultantSettings("claude", raw, agentDir);
		this.codex = ConsultConfig.consultantSettings("codex", raw, agentDir) as CodexSettings;
		this.byName = { claude: this.claude, codex: this.codex, pi: this.pi };
	}

	/**
	 * Load the effective configuration from the `piConsult` namespace of pi's
	 * `settings.json`, falling back to defaults on any read failure.
	 */
	static load(store: ConsultSettingsStore = new ConsultSettingsStore()): ConsultConfig {
		return ConsultConfig.from(store.namespace(), store.agentDir());
	}

	/** Validate a parsed namespace object: the pure normalization boundary. */
	static from(raw: unknown, agentDir: string): ConsultConfig {
		return new ConsultConfig(raw, agentDir);
	}

	/** The effective value at a setting path, for the command's listing. */
	value(path: readonly string[]): unknown {
		let node: unknown = this;
		for (const key of path) {
			if (typeof node !== "object" || node === null) return undefined;
			node = (node as Record<string, unknown>)[key];
		}
		return node;
	}

	/** The settings for one consultant. */
	consultant(name: ConsultantName): ConsultantLimits {
		return this.byName[name];
	}

	/** One declared setting's effective value; the declaration owns the default
	 *  and the validation, so nothing here repeats either. */
	private static value<T>(key: string, raw: unknown, agentDir: string): T {
		const spec = SettingSpecs.for(key);
		if (!spec) throw new Error(`unknown setting: ${key}`);
		return SettingSpecs.resolve(spec, raw, agentDir) as T;
	}

	private static consultantSettings(
		name: ConsultantName,
		raw: unknown,
		agentDir: string,
	): ConsultantSettings {
		const value = <T>(leaf: string): T => ConsultConfig.value<T>(`${name}.${leaf}`, raw, agentDir);
		const sandbox = SettingSpecs.for(`${name}.windowsSandbox`)
			? value<WindowsSandbox>("windowsSandbox")
			: undefined;
		return {
			enabled: value<boolean>("enabled"),
			command: value<string>("command"),
			commandArgs: value<string[]>("commandArgs"),
			model: value<string | undefined>("model"),
			effort: value<Effort | undefined>("effort"),
			timeoutSeconds: value<number>("timeoutSeconds"),
			silenceNoticeSeconds: value<number>("silenceNoticeSeconds"),
			isolation: value<Isolation>("isolation"),
			windowsSandbox: sandbox,
		};
	}
}
