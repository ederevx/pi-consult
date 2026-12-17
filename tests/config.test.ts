import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { ConsultConfig } from "../src/consult-config.ts";
import { ConsultSettingsStore } from "../src/consult-settings-store.ts";
import { assert, assertEq, scratchDir, test } from "./harness.ts";

/** A unique scratch directory for a settings-document test. */
function scratch(name: string): string {
	const dir = join(
		scratchDir(),
		`${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
	);
	mkdirSync(dir, { recursive: true });
	return dir;
}

/** Write a settings document and load it through the store. */
function loadSettings(root: Record<string, unknown>): ConsultConfig {
	const dir = scratch("config-doc");
	const path = join(dir, "settings.json");
	writeFileSync(path, JSON.stringify(root));
	return ConsultConfig.load(new ConsultSettingsStore(path));
}

test("config: defaults when the settings file is missing", () => {
	const config = ConsultConfig.load(
		new ConsultSettingsStore(join(scratch("config-missing"), "settings.json")),
	);
	assertEq(config.enabled, true, "enabled");
	assertEq(config.confirmFirstConsult, false, "confirmFirstConsult");
	assertEq(config.maxConcurrent, 2, "maxConcurrent");
	assertEq(config.claude.command, "claude", "claude command");
	assertEq(config.codex.command, "codex", "codex command");
	assertEq(config.claude.commandArgs.length, 0, "no precedent argument unless configured");
	assertEq(config.claude.isolation, "clean", "claude isolation");
	assertEq(config.gate.trustReadOnlyHint, false, "read-only hints untrusted by default");
	assert(config.gate.allow.includes("pre_memory"), "onboarding tools allowed");
	assertEq(config.output.totalBytes, 24000, "total budget");
});


test("config: a legacy millisecond value is converted before it is judged", () => {
	const table: Array<[number, number]> = [
		[45000, 45],
		[2147484, 2148],
		[3600000, 3600],
		[2147483000, 2147483],
	];
	for (const [milliseconds, seconds] of table) {
		const config = ConsultConfig.from({ claude: { timeoutMs: milliseconds } }, "/agent");
		assertEq(config.claude.timeoutSeconds, seconds, `${milliseconds} ms converts to ${seconds} s`);
	}
	const tooLarge = ConsultConfig.from({ claude: { timeoutMs: 2147483001 } }, "/agent");
	assertEq(tooLarge.claude.timeoutSeconds, 1200, "a value past the timer bound falls back");
	const both = ConsultConfig.from(
		{ claude: { timeoutMs: 45000, timeoutSeconds: 90 } },
		"/agent",
	);
	assertEq(both.claude.timeoutSeconds, 90, "the canonical value wins over the alias");
});

test("config: consultant models stay free strings and independent", () => {
	const config = ConsultConfig.from(
		{ claude: { model: "cli-only-a" }, codex: { model: "cli-only-b" } },
		"/agent",
	);
	assertEq(config.claude.model, "cli-only-a", "a CLI model is not screened against the pi catalogue");
	assertEq(config.codex.model, "cli-only-b");
	const unset = ConsultConfig.from({}, "/agent");
	assertEq(unset.claude.model, undefined, "an unset consultant model stays unset");
	assertEq(unset.pi.model, undefined, "and does not answer for the pi consultant");
});

test("config: legacy fallback keys resolve into pi and the canonical value wins", () => {
	const legacy = ConsultConfig.from(
		{ fallback: { enabled: false, model: "one/deep", reasoning: "high", maxRounds: 9 } },
		"/agent",
	);
	assertEq(legacy.pi.enabled, false, "fallback.enabled moves to pi.enabled");
	assertEq(legacy.pi.model, "one/deep", "fallback.model moves to pi.model");
	assertEq(legacy.pi.reasoning, "high", "fallback.reasoning moves to pi.reasoning");
	assertEq("maxRounds" in legacy.pi, false, "fallback.maxRounds is retired and ignored");
	const canonical = ConsultConfig.from(
		{ fallback: { model: "one/deep" }, pi: { model: "one/fast" } },
		"/agent",
	);
	assertEq(canonical.pi.model, "one/fast", "the canonical pi key wins over the old spelling");
	assertEq("maxRounds" in ConsultConfig.from({ pi: { maxRounds: 1200 } }, "/agent").pi, false,
		"a stored pi.maxRounds is ignored");
});

test("config: the pi consultant defaults on with pi's own default model", () => {
	const config = ConsultConfig.from({}, "/agent");
	assertEq(config.pi.enabled, true, "the pi consultant is enabled by default like the CLIs");
	assertEq(config.pi.model, undefined, "its model follows pi's default");
	assertEq("maxRounds" in config.pi, false, "the pi consultant has no round bound");
	assertEq(config.pi.timeoutSeconds, 1200, "its timeout has a default");
	assertEq(config.pi.silenceNoticeSeconds, 300, "its silence notice has a default");
});

test("config: an artifact directory expands a leading tilde", () => {
	const home = homedir();
	assertEq(ConsultConfig.from({ artifactDir: "~" }, "/agent").artifactDir, home, "a bare tilde is home");
	assertEq(
		ConsultConfig.from({ artifactDir: "~/custom" }, "/agent").artifactDir,
		join(home, "custom"),
		"a home-relative path expands",
	);
	assertEq(
		ConsultConfig.from({ artifactDir: "/absolute/dir" }, "/agent").artifactDir,
		"/absolute/dir",
		"an absolute path is unchanged",
	);
	assertEq(
		ConsultConfig.from({}, "/redirected").artifactDir,
		join("/redirected", "pi-consult"),
		"the default follows the agent directory",
	);
});

test("config: the gate allow-list default is copied, not shared", () => {
	const first = ConsultConfig.from({}, "/agent");
	const second = ConsultConfig.from({}, "/agent");
	first.gate.allow.push("mutated");
	assertEq(second.gate.allow.includes("mutated"), false, "another instance keeps the declared list");
	assertEq(
		ConsultConfig.from({ gate: { allow: [] } }, "/agent").gate.allow.length,
		5,
		"an empty stored list falls back to the declared five names",
	);
});

test("config: reads the piConsult namespace and clamps bad values", () => {
	const config = loadSettings({
		// Sibling keys of pi's own settings file are unrelated and ignored.
		defaultModel: "some/model",
		piConsult: {
			enabled: false,
			confirmFirstConsult: false,
			maxConcurrent: 4,
			gate: { allowBashBeforeConsult: true, consultEffort: "always", allow: ["foo", "bar"], block: ["baz"] },
			output: { totalBytes: 5000, answerBytes: "nope" },
			claude: { command: "my-claude", model: "sonnet", timeoutMs: 1000, isolation: "inherit", commandArgs: ["cli.js", "--verbose", 4] },
			codex: { timeoutMs: -1 },
		},
	});
	assertEq(config.enabled, false, "enabled override");
	assertEq(config.confirmFirstConsult, false, "confirm override");
	assertEq(config.maxConcurrent, 4, "concurrency override");
	assertEq(
		"allowBashBeforeConsult" in config.gate,
		false,
		"legacy gate keys are dropped, not carried into the parsed settings",
	);
	assertEq(config.gate.allow.includes("foo"), true, "custom allow");
	assertEq(config.gate.block[0], "baz", "custom block");
	assertEq(config.output.totalBytes, 5000, "total override");
	assertEq(config.output.answerBytes, 12000, "bad value clamped");
	assertEq(config.claude.command, "my-claude", "claude command override");
	assertEq(config.claude.commandArgs.join(","), "cli.js,--verbose", "string precedent arguments survive, others are dropped");
	assertEq(config.claude.model, "sonnet", "claude model");
	assertEq(config.claude.isolation, "inherit", "claude isolation override");
	assertEq(config.codex.timeoutSeconds, 1200, "bad timeout clamped");
});

test("config: a namespace that is not an object falls back to defaults", () => {
	const config = loadSettings({ piConsult: "not an object" });
	assertEq(config.enabled, true, "enabled default");
	assertEq(config.maxConcurrent, 2, "concurrency default");
	assertEq(config.claude.command, "claude", "claude command default");
});

test("config: a settings file that is not valid JSON falls back to defaults", () => {
	const dir = scratch("config-corrupt");
	const path = join(dir, "settings.json");
	writeFileSync(path, "{ not json");
	const config = ConsultConfig.load(new ConsultSettingsStore(path));
	assertEq(config.enabled, true, "enabled default");
	assertEq(config.artifactDir, join(dir, "pi-consult"), "artifacts default to the agent directory");
});

test("config: a retired pi-consult.json never supplies values", () => {
	const dir = scratch("config-legacy");
	writeFileSync(join(dir, "pi-consult.json"), JSON.stringify({ enabled: false, maxConcurrent: 9 }));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ piConsult: {} }));
	const config = ConsultConfig.load(new ConsultSettingsStore(join(dir, "settings.json")));
	assertEq(config.enabled, true, "the retired file is not read");
	assertEq(config.maxConcurrent, 2, "the retired file supplies nothing");
});

test("config: an unknown block configures nothing and disturbs nothing", () => {
	const config = loadSettings({
		piConsult: {
			unrelated: {
				enabled: false,
				tools: { allow: [] },
			},
			maxConcurrent: 3,
		},
	});
	assertEq("unrelated" in config, false, "no unknown setting is parsed");
	assertEq(config.maxConcurrent, 3, "unrelated settings still load");
	assertEq(config.enabled, true, "the extension default is unchanged");
});

test("config: the silence notice defaults, overrides, and rejects nonsense", () => {
	const defaults = loadSettings({ piConsult: {} });
	assertEq(defaults.claude.silenceNoticeSeconds, 300, "claude default");
	assertEq(defaults.codex.silenceNoticeSeconds, 300, "codex default");

	const overridden = loadSettings({
		piConsult: { claude: { silenceNoticeMs: 45000 }, codex: { silenceNoticeMs: 90000 } },
	});
	assertEq(overridden.claude.silenceNoticeSeconds, 45, "a legacy millisecond value converts once");
	assertEq(overridden.codex.silenceNoticeSeconds, 90, "a legacy millisecond value converts once");

	const malformed = loadSettings({
		piConsult: { claude: { silenceNoticeMs: "soon" }, codex: { silenceNoticeMs: -1 } },
	});
	assertEq(malformed.claude.silenceNoticeSeconds, 300, "a string falls back");
	assertEq(malformed.codex.silenceNoticeSeconds, 300, "a negative falls back");
});
