/**
 * pi-consult — the setting declarations.
 *
 * One declaration per effective setting: its canonical id, external path,
 * label, kind, unit, choices, description, default and validation. Both the
 * configuration reader and the `/consult-settings` surface resolve through
 * these declarations, so a default exists once and a value is read, shown,
 * edited and reset the same way everywhere. Dependency-free on purpose: the
 * configuration layer and the presentation layer both depend on it, and
 * neither depends on the other for it.
 */

import { homedir } from "node:os";
import { join } from "node:path";

import { REASONING_LEVELS } from "./contracts.ts";

/** How a declared setting is stored, validated and edited. */
export type SettingKind = "boolean" | "enum" | "number" | "string" | "string-array" | "model" | "path";

/** One declared setting. */
export interface SettingSpec {
	/** The canonical id, also the row id and the `key=value` spelling. */
	key: string;
	label: string;
	description: string;
	/** The external `settings.json` path below the `piConsult` namespace. */
	path: readonly string[];
	kind: SettingKind;
	/** The submenu the row is shown under; absent means the root list. */
	group?: string;
	/** A value whose contents are never echoed. */
	sensitive?: boolean;
	/** An older key this setting was spelled as; accepted, converted, removed. */
	legacyKey?: string;
	/** An older key this setting was stored under, in the same unit: read
	 *  when the canonical key is absent, accepted as a key=value spelling,
	 *  and moved to the canonical path on the next write. */
	renamedFrom?: string;
	values?: readonly string[];
	/** The choices come from the resolved pi model, not from `values`. */
	valuesFromModel?: boolean;
	/** The label a surface shows while the setting is unset and its effective
	 *  value is not otherwise readable. */
	unsetLabel?: string;
	/** An empty submitted list means "remove the override", not "store []". */
	emptyListResets?: boolean;
	/** The effective value when nothing is stored; a function resolves against
	 *  the agent directory. */
	defaultValue: unknown;
	/** Validate one stored value; `undefined` falls through to the default. */
	decode(raw: unknown): unknown;
}

/** The declaration catalogue: settings, their defaults and their validation. */
export class SettingSpecs {
	/** Node's `setTimeout` delay is a signed 32-bit millisecond value, so a
	 *  configured timeout in whole seconds may not exceed this bound. */
	static readonly MAX_TIMEOUT_SECONDS = Math.floor((2 ** 31 - 1) / 1000);

	/** Tool names the acknowledgement gate allows without an override. */
	static readonly DEFAULT_GATE_ALLOW: readonly string[] = [
		"pre_memory",
		"pre_daemon",
		"pre_cache",
		"pre_teams",
		"transcript_read",
	];

	/** Consultant CLI commands, one per supported consultant. */
	static readonly DEFAULT_COMMANDS: Readonly<Record<string, string>> = {
		claude: "claude",
		codex: "codex",
	};

	/** The CLI's own reasoning efforts. */
	static readonly EFFORT_CHOICES: readonly string[] = ["low", "medium", "high", "xhigh"];

	/** How isolated a consultant run is from the user's own agent setup. */
	static readonly ISOLATION_CHOICES: readonly string[] = ["clean", "inherit"];

	/** Sandbox backends Codex's Windows configuration accepts. */
	static readonly SANDBOX_CHOICES: readonly string[] = ["elevated", "mxc", "unelevated"];

	static readonly ALL: readonly SettingSpec[] = [
	{
		key: "enabled",
		label: "Enabled",
		description: "Enable pi-consult",
		path: ["enabled"],
		kind: "boolean",
		values: ["false", "true"],
		defaultValue: true,
		decode: SettingSpecs.flag,
	},
	{
		key: "confirmFirstConsult",
		label: "Confirm first brief",
		description: "Ask before the first brief each session leaves this machine",
		path: ["confirmFirstConsult"],
		kind: "boolean",
		values: ["false", "true"],
		defaultValue: false,
		decode: SettingSpecs.flag,
	},
	{
		key: "maxConcurrent",
		label: "Concurrent consultants",
		description: "Consultant processes allowed to run at once",
		path: ["maxConcurrent"],
		kind: "number",
		defaultValue: 2,
		decode: SettingSpecs.positive,
	},

	SettingSpecs.consultant("claude", "enabled", {
		label: "Enabled",
		description: "Allow the claude consultant",
		kind: "boolean",
		values: ["false", "true"],
		defaultValue: true,
		decode: SettingSpecs.flag,
	}),
	SettingSpecs.consultant("claude", "command", {
		label: "Command",
		description:
			"Executable launched for consultations and availability checks. Use a trusted " +
			"executable path or command name. Takes effect on /reload.",
		kind: "string",
		defaultValue: SettingSpecs.DEFAULT_COMMANDS.claude,
		decode: SettingSpecs.text,
	}),
	SettingSpecs.consultant("claude", "commandArgs", {
		label: "Command arguments",
		description:
			"JSON array of arguments placed before the consultant's own arguments. Preserve " +
			"argument order. Do not store credentials here. Takes effect on /reload.",
		kind: "string-array",
		sensitive: true,
		defaultValue: [],
		decode: SettingSpecs.strings,
	}),
	SettingSpecs.consultant("claude", "model", {
		label: "Model",
		description: "Default claude model; unset follows the CLI default",
		kind: "string",
		unsetLabel: "CLI default",
		defaultValue: undefined,
		decode: SettingSpecs.text,
	}),
	SettingSpecs.consultant("claude", "effort", {
		label: "Reasoning effort",
		description: "Reasoning effort passed to claude; unset follows the CLI default",
		kind: "enum",
		values: SettingSpecs.EFFORT_CHOICES,
		unsetLabel: "CLI default",
		defaultValue: undefined,
		decode: SettingSpecs.oneOf(SettingSpecs.EFFORT_CHOICES),
	}),
	SettingSpecs.consultant("claude", "isolation", {
		label: "Isolation",
		description: "Run claude without (clean) or with (inherit) your own agent setup",
		kind: "enum",
		values: SettingSpecs.ISOLATION_CHOICES,
		defaultValue: "clean",
		decode: SettingSpecs.oneOf(SettingSpecs.ISOLATION_CHOICES),
	}),
	SettingSpecs.consultant("claude", "timeoutSeconds", {
		label: "Timeout (seconds)",
		description: "Per-consult timeout for claude, in whole seconds",
		kind: "number",
		legacyKey: "claude.timeoutMs",
		defaultValue: 1200,
		decode: (raw: unknown) => SettingSpecs.positiveBounded(raw, SettingSpecs.MAX_TIMEOUT_SECONDS),
	}),
	SettingSpecs.consultant("claude", "silenceNoticeSeconds", {
		label: "Silence notice (seconds)",
		description: "How long claude may print nothing before it is reported, in whole seconds",
		kind: "number",
		legacyKey: "claude.silenceNoticeMs",
		defaultValue: 300,
		decode: SettingSpecs.positive,
	}),

	SettingSpecs.consultant("codex", "enabled", {
		label: "Enabled",
		description: "Allow the codex consultant",
		kind: "boolean",
		values: ["false", "true"],
		defaultValue: true,
		decode: SettingSpecs.flag,
	}),
	SettingSpecs.consultant("codex", "command", {
		label: "Command",
		description:
			"Executable launched for consultations and availability checks. Use a trusted " +
			"executable path or command name. Takes effect on /reload.",
		kind: "string",
		defaultValue: SettingSpecs.DEFAULT_COMMANDS.codex,
		decode: SettingSpecs.text,
	}),
	SettingSpecs.consultant("codex", "commandArgs", {
		label: "Command arguments",
		description:
			"JSON array of arguments placed before the consultant's own arguments. Preserve " +
			"argument order. Do not store credentials here. Takes effect on /reload.",
		kind: "string-array",
		sensitive: true,
		defaultValue: [],
		decode: SettingSpecs.strings,
	}),
	SettingSpecs.consultant("codex", "model", {
		label: "Model",
		description: "Default codex model; unset follows the CLI default",
		kind: "string",
		unsetLabel: "CLI default",
		defaultValue: undefined,
		decode: SettingSpecs.text,
	}),
	SettingSpecs.consultant("codex", "effort", {
		label: "Reasoning effort",
		description: "Reasoning effort passed to codex; unset follows the CLI default",
		kind: "enum",
		values: SettingSpecs.EFFORT_CHOICES,
		unsetLabel: "CLI default",
		defaultValue: undefined,
		decode: SettingSpecs.oneOf(SettingSpecs.EFFORT_CHOICES),
	}),
	SettingSpecs.consultant("codex", "isolation", {
		label: "Isolation",
		description: "Run codex without (clean) or with (inherit) your own agent setup",
		kind: "enum",
		values: SettingSpecs.ISOLATION_CHOICES,
		defaultValue: "clean",
		decode: SettingSpecs.oneOf(SettingSpecs.ISOLATION_CHOICES),
	}),
	SettingSpecs.consultant("codex", "windowsSandbox", {
		label: "Windows sandbox",
		description:
			"Sandbox backend an isolated codex names on Windows; elevated is the fallback it " +
			"documents where MXC cannot run",
		kind: "enum",
		values: SettingSpecs.SANDBOX_CHOICES,
		defaultValue: "elevated",
		decode: SettingSpecs.oneOf(SettingSpecs.SANDBOX_CHOICES),
	}),
	SettingSpecs.consultant("codex", "timeoutSeconds", {
		label: "Timeout (seconds)",
		description: "Per-consult timeout for codex, in whole seconds",
		kind: "number",
		legacyKey: "codex.timeoutMs",
		defaultValue: 1200,
		decode: (raw: unknown) => SettingSpecs.positiveBounded(raw, SettingSpecs.MAX_TIMEOUT_SECONDS),
	}),
	SettingSpecs.consultant("codex", "silenceNoticeSeconds", {
		label: "Silence notice (seconds)",
		description: "How long codex may print nothing before it is reported, in whole seconds",
		kind: "number",
		legacyKey: "codex.silenceNoticeMs",
		defaultValue: 300,
		decode: SettingSpecs.positive,
	}),

	SettingSpecs.consultant("pi", "enabled", {
		label: "Enabled",
		description: "Allow the pi model consultant",
		kind: "boolean",
		values: ["false", "true"],
		renamedFrom: "fallback.enabled",
		defaultValue: true,
		decode: SettingSpecs.flag,
	}),
	SettingSpecs.consultant("pi", "model", {
		label: "Model",
		description: "The pi model that serves consultations; unset follows pi's default",
		kind: "model",
		unsetLabel: "Pi default",
		renamedFrom: "fallback.model",
		defaultValue: undefined,
		decode: SettingSpecs.text,
	}),
	SettingSpecs.consultant("pi", "reasoning", {
		label: "Reasoning",
		description:
			"Reasoning effort for the pi model; offered levels come from the model, " +
			"unset follows its default",
		kind: "enum",
		valuesFromModel: true,
		unsetLabel: "Model default",
		renamedFrom: "fallback.reasoning",
		defaultValue: undefined,
		decode: (raw: unknown) =>
			typeof raw === "string" && (REASONING_LEVELS as readonly string[]).includes(raw)
				? raw
				: undefined,
	}),
	SettingSpecs.consultant("pi", "timeoutSeconds", {
		label: "Timeout (seconds)",
		description: "Per-consult timeout for pi, in whole seconds",
		kind: "number",
		defaultValue: 1200,
		decode: (raw: unknown) => SettingSpecs.positiveBounded(raw, SettingSpecs.MAX_TIMEOUT_SECONDS),
	}),
	SettingSpecs.consultant("pi", "silenceNoticeSeconds", {
		label: "Silence notice (seconds)",
		description: "How long pi may report no step before it is reported, in whole seconds",
		kind: "number",
		defaultValue: 300,
		decode: SettingSpecs.positive,
	}),
	SettingSpecs.consultant("pi", "maxRounds", {
		label: "Maximum rounds",
		description: "Maximum model requests in one pi invocation, including its final answer",
		kind: "number",
		renamedFrom: "fallback.maxRounds",
		defaultValue: 16,
		decode: SettingSpecs.positive,
	}),

	{
		key: "artifactDir",
		label: "Artifact directory",
		description: "Where briefs and answers are written",
		path: ["artifactDir"],
		kind: "path",
		group: "artifacts",
		defaultValue: (agentDir: string) => join(agentDir, "pi-consult"),
		decode: SettingSpecs.path,
	},
	{
		key: "retentionDays",
		label: "Retention (days)",
		description: "Days to keep consult artifacts",
		path: ["retentionDays"],
		kind: "number",
		group: "artifacts",
		defaultValue: 30,
		decode: SettingSpecs.positive,
	},

	{
		key: "output.totalBytes",
		label: "Total output (bytes)",
		description: "Bytes of consultant text kept for one consultation",
		path: ["output", "totalBytes"],
		kind: "number",
		group: "output",
		defaultValue: 24_000,
		decode: SettingSpecs.positive,
	},
	{
		key: "output.answerBytes",
		label: "Answer limit (bytes)",
		description: "Bytes of each answer returned to the model",
		path: ["output", "answerBytes"],
		kind: "number",
		group: "output",
		defaultValue: 12_000,
		decode: SettingSpecs.positive,
	},
	{
		key: "output.maxLines",
		label: "Maximum lines",
		description: "Lines of consultant text kept for one consultation",
		path: ["output", "maxLines"],
		kind: "number",
		group: "output",
		defaultValue: 800,
		decode: SettingSpecs.positive,
	},

	{
		key: "gate.allow",
		label: "Allowed tools",
		description:
			"JSON array of tool names always allowed before the acknowledgement; an empty " +
			"array falls back to the built-in list of five onboarding tools",
		path: ["gate", "allow"],
		kind: "string-array",
		group: "gate",
		emptyListResets: true,
		defaultValue: SettingSpecs.DEFAULT_GATE_ALLOW,
		decode: SettingSpecs.allowList,
	},
	{
		key: "gate.block",
		label: "Blocked tools",
		description: "JSON array of tool names always blocked before the acknowledgement",
		path: ["gate", "block"],
		kind: "string-array",
		group: "gate",
		defaultValue: [],
		decode: SettingSpecs.strings,
	},
	{
		key: "gate.trustReadOnlyHint",
		label: "Trust read-only hints",
		description: "Trust a tool's self-declared readOnlyHint",
		path: ["gate", "trustReadOnlyHint"],
		kind: "boolean",
		group: "gate",
		values: ["false", "true"],
		defaultValue: false,
		decode: SettingSpecs.flag,
	},
];

	static for(key: string): SettingSpec | undefined {
		return SettingSpecs.ALL.find(
			(spec) => spec.key === key || spec.legacyKey === key || spec.renamedFrom === key,
		);
	}

	/** The declarations of one group, in dock order. */
	static group(group: string): readonly SettingSpec[] {
		return SettingSpecs.ALL.filter((spec) => spec.group === group);
	}

	/** Whole seconds from a stored millisecond value, rounded up so a positive
	 *  delay never becomes zero. */
	static secondsFromMilliseconds(raw: unknown): number | undefined {
		const value = SettingSpecs.positive(raw);
		return value === undefined ? undefined : Math.ceil(value / 1000);
	}

	/** The effective value of one declared setting: canonical, then its legacy
	 *  spelling in the declared unit, then the declaration's default. */
	static resolve(spec: SettingSpec, raw: unknown, agentDir: string): unknown {
		const canonical = spec.decode(SettingSpecs.nodeAt(raw, spec.path));
		if (canonical !== undefined) return SettingSpecs.copy(canonical);
		if (spec.legacyKey) {
			const legacy = SettingSpecs.decodeLegacy(
				spec,
				SettingSpecs.nodeAt(raw, spec.legacyKey.split(".")),
			);
			if (legacy !== undefined) return SettingSpecs.copy(legacy);
		}
		if (spec.renamedFrom) {
			const renamed = spec.decode(SettingSpecs.nodeAt(raw, spec.renamedFrom.split(".")));
			if (renamed !== undefined) return SettingSpecs.copy(renamed);
		}
		const fallback =
			typeof spec.defaultValue === "function"
				? (spec.defaultValue as (dir: string) => unknown)(agentDir)
				: spec.defaultValue;
		return SettingSpecs.copy(fallback);
	}

	/** A legacy spelling is converted into the canonical unit first and then
	 *  validated by the same decoder the canonical value uses. */
	static decodeLegacy(spec: SettingSpec, raw: unknown): unknown {
		if (!spec.legacyKey) return undefined;
		const seconds = SettingSpecs.secondsFromMilliseconds(raw);
		return seconds === undefined ? undefined : spec.decode(seconds);
	}

	/** A declaration default or decoded value is copied, so one configuration
	 *  instance can never mutate another's. */
	private static copy(value: unknown): unknown {
		return Array.isArray(value) ? [...value] : value;
	}

	/** Normalize every recognized legacy spelling into its canonical path and
	 *  drop the alias, inside the namespace object a write is about to persist.
	 *  A canonical value always wins over a legacy one. */
	static normalizeLegacy(namespace: Record<string, unknown>): void {
		for (const spec of SettingSpecs.ALL) {
			if (!spec.legacyKey) continue;
			const legacyPath = spec.legacyKey.split(".");
			const legacy = SettingSpecs.decodeLegacy(
				spec,
				SettingSpecs.nodeAt(namespace, legacyPath),
			);
			if (legacy === undefined) continue;
			const canonical = spec.decode(SettingSpecs.nodeAt(namespace, spec.path));
			if (canonical === undefined) {
				SettingSpecs.assign(namespace, spec.path, legacy);
			}
			SettingSpecs.remove(namespace, legacyPath);
		}
		for (const spec of SettingSpecs.ALL) {
			if (!spec.renamedFrom) continue;
			const oldPath = spec.renamedFrom.split(".");
			const raw = SettingSpecs.nodeAt(namespace, oldPath);
			if (raw === undefined) continue;
			const old = spec.decode(raw);
			if (old !== undefined && spec.decode(SettingSpecs.nodeAt(namespace, spec.path)) === undefined) {
				SettingSpecs.assign(namespace, spec.path, old);
			}
			SettingSpecs.remove(namespace, oldPath);
			SettingSpecs.pruneEmpty(namespace, oldPath.slice(0, -1));
		}
	}

	/** The home-relative form of a path, for display only. */
	static displayPath(value: string): string {
		const home = homedir();
		return value.startsWith(home + "/") ? `~/${value.slice(home.length + 1)}` : value;
	}

	private static nodeAt(raw: unknown, path: readonly string[]): unknown {
		let node: unknown = raw;
		for (const key of path) {
			if (typeof node !== "object" || node === null) return undefined;
			node = (node as Record<string, unknown>)[key];
		}
		return node;
	}

	private static assign(target: Record<string, unknown>, path: readonly string[], value: unknown): void {
		let node: Record<string, unknown> = target;
		for (const key of path.slice(0, -1)) {
			const next = node[key];
			if (typeof next !== "object" || next === null || Array.isArray(next)) node[key] = {};
			node = node[key] as Record<string, unknown>;
		}
		node[path[path.length - 1] as string] = value;
	}

	private static remove(target: Record<string, unknown>, path: readonly string[]): void {
		const parents: Record<string, unknown>[] = [target];
		for (const key of path.slice(0, -1)) {
			const next = parents[parents.length - 1]?.[key];
			if (typeof next !== "object" || next === null) return;
			parents.push(next as Record<string, unknown>);
		}
		const parent = parents[parents.length - 1];
		if (parent) delete parent[path[path.length - 1] as string];
	}

	/** Drop any objects a rename emptied, such as the old `fallback` namespace. */
	private static pruneEmpty(target: Record<string, unknown>, path: readonly string[]): void {
		let current = path;
		while (current.length > 0) {
			const parentPath = current.slice(0, -1);
			const key = current[current.length - 1] as string;
			const parent = SettingSpecs.nodeAt(target, parentPath);
			if (typeof parent !== "object" || parent === null || Array.isArray(parent)) return;
			const node = (parent as Record<string, unknown>)[key];
			if (typeof node !== "object" || node === null || Object.keys(node).length > 0) return;
			delete (parent as Record<string, unknown>)[key];
			current = parentPath;
		}
	}

	private static positive(raw: unknown): number | undefined {
		return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 ? raw : undefined;
	}

	private static positiveBounded(raw: unknown, max: number): number | undefined {
		const value = SettingSpecs.positive(raw);
		return value !== undefined && value <= max ? value : undefined;
	}

	private static text(raw: unknown): string | undefined {
		return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
	}

	/** A stored list, read tolerantly: an older document may carry entries the
	 *  editor would now refuse, and they are dropped rather than discarding the
	 *  whole list. A new edit is validated as a whole before it is stored. */
	private static strings(raw: unknown): string[] | undefined {
		if (!Array.isArray(raw)) return undefined;
		const out: string[] = [];
		for (const item of raw) {
			if (typeof item === "string" && item.trim()) out.push(item.trim());
		}
		return out;
	}

	private static oneOf(values: readonly string[]): (raw: unknown) => string | undefined {
		return (raw: unknown) =>
			typeof raw === "string" && values.includes(raw) ? raw : undefined;
	}

	/** A stored list where an empty array means "use the declared default". */
	private static allowList(raw: unknown): string[] | undefined {
		const names = SettingSpecs.strings(raw);
		return names?.length ? names : undefined;
	}

	/** A path with a leading tilde expanded against the user's home. */
	private static path(raw: unknown): string | undefined {
		const value = SettingSpecs.text(raw);
		if (value === undefined) return undefined;
		if (value === "~") return homedir();
		if (value.startsWith("~/") || value.startsWith("~\\")) {
			return join(homedir(), value.slice(2));
		}
		return value;
	}

	private static flag(raw: unknown): boolean | undefined {
		return typeof raw === "boolean" ? raw : undefined;
	}

	private static consultant(
		name: string,
		leaf: string,
		rest: Omit<SettingSpec, "key" | "path" | "group">,
	): SettingSpec {
		return { key: `${name}.${leaf}`, path: [name, leaf], group: name, ...rest };
	}
}
