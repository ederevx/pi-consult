/**
 * pi-consult — the pi consultant adapter and its native conversation.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ArtifactStore } from "../src/artifact-store.ts";
import { BriefComposer } from "../src/brief-composer.ts";
import { ConsultSettingsStore } from "../src/consult-settings-store.ts";
import { ConsultConfig } from "../src/consult-config.ts";
import { PiConsultant } from "../src/consultants/pi-consultant.ts";
import { NativeConsultant, type NativeStream } from "../src/native-consultant.ts";
import { NativeEvidence } from "../src/native-evidence.ts";
import { PiModels, type BoundEnvironment } from "../src/pi-models.ts";
import { assert, assertEq, assertIncludes, scratchDir, test } from "./harness.ts";

class ScriptedStream {
	readonly calls: Array<{
		messages: unknown[];
		tools: string[];
		reasoning?: string;
		model: object;
	}> = [];

	constructor(private readonly rounds: object[]) {}

	streamSimple(
		model: object,
		context: { messages: unknown[]; tools?: Array<{ name: string }> },
		options?: { reasoning?: string },
	): { result: () => Promise<object> } {
		this.calls.push({
			messages: [...context.messages],
			tools: (context.tools ?? []).map((tool) => tool.name),
			reasoning: options?.reasoning,
			model,
		});
		const round = this.rounds.shift();
		return { result: async () => round as object };
	}
}

function assistant(content: object[], usage = { input: 1, output: 2, cost: { total: 0.01 } }): object {
	return {
		role: "assistant",
		content,
		usage,
		stopReason: "stop",
		provider: "one",
		model: "fast",
		api: "openai-completions",
	};
}

function textPart(text: string): object {
	return { type: "text", text };
}

function native(stream: ScriptedStream, artifacts: ArtifactStore, cwd = scratchDir()): NativeConsultant {
	return new NativeConsultant({
		registry: stream as unknown as NativeStream,
		artifacts,
		systemPrompt: () => "consultant preamble",
	});
}

const MODEL = {
	provider: "one",
	id: "fast",
	name: "Fast",
	reasoning: true,
};

function environment(defaultModel = "fast"): BoundEnvironment {
	return {
		modelRegistry: { getAvailable: () => [MODEL] },
		scopedModels: [],
		defaults: { defaultProvider: "one", defaultModel },
	};
}

function piSettings(overrides: Record<string, unknown> = {}): ConsultConfig {
	return ConsultConfig.from(
		{ pi: { enabled: true, maxRounds: 16, timeoutSeconds: 1200, silenceNoticeSeconds: 300, ...overrides } },
		scratchDir(),
	);
}

function environmentFor(stream: ScriptedStream, defaultModel = "fast"): BoundEnvironment {
	const base = environment(defaultModel);
	return {
		...base,
		modelRegistry: Object.assign({}, base.modelRegistry, {
			streamSimple: stream.streamSimple.bind(stream),
		}) as never,
	};
}

function piConsultant(
	stream: ScriptedStream,
	artifacts: ArtifactStore,
	settings = piSettings().pi,
	env: BoundEnvironment | null = environment(),
): PiConsultant {
	const ready = env === null
		? undefined
		: {
				...env,
				modelRegistry: Object.assign({}, env.modelRegistry, {
					streamSimple: stream.streamSimple.bind(stream),
				}) as never,
			};
	return new PiConsultant({
		settings,
		models: new PiModels(),
		artifacts,
		composer: new BriefComposer(),
		conversation: async (path) => {
			try {
				const parsed = JSON.parse(await artifacts.read(path));
				return Array.isArray(parsed) ? parsed : undefined;
			} catch {
				return undefined;
			}
		},
		environment: () => ready,
		native: (registry, systemPrompt) =>
			new NativeConsultant({ registry, artifacts, systemPrompt }),
	});
}

async function prepared(artifacts: ArtifactStore, id = "c-aaa111222333") {
	return artifacts.prepare("s", id);
}

test("native consultant: a text-only answer is unavailable and hides its verdict", async () => {
	const artifacts = new ArtifactStore(join(scratchDir(), `nat-${Math.random().toString(16).slice(2)}`));
	const stream = new ScriptedStream([assistant([textPart("the plan")])]);
	const paths = await prepared(artifacts);
	const outcome = await native(stream, artifacts).consult(
		MODEL,
		"the brief",
		paths.conversation("pi"),
		new AbortController().signal,
		{ timeoutMs: 5000, maxRounds: 16, cwd: scratchDir() },
	);
	assertEq(outcome.status, "unavailable", "an answer without a read is unavailable");
	assertEq(outcome.errorCode, "native_unverified", "the refusal is typed");
	assertEq(outcome.answer, "", "the model's text is not delivered");
	assertEq(outcome.verification.paths.length, 0, "no evidence was earned");
	assertEq(outcome.usage?.costUsd, 0.01, "usage is still accumulated");
	assertIncludes(String(outcome.conversationPath), "pi.conversation.json");
	assertEq(stream.calls[0].tools.join(","), "read_file,list_dir", "only the two read tools");
});

test("native consultant: a successful read then answer is usable", async () => {
	const cwd = join(scratchDir(), `nat-read-${Math.random().toString(16).slice(2)}`);
	mkdirSync(join(cwd, "src"), { recursive: true });
	writeFileSync(join(cwd, "src", "x.ts"), "export const x = 1;\n");
	const artifacts = new ArtifactStore(join(scratchDir(), `nat2-${Math.random().toString(16).slice(2)}`));
	const stream = new ScriptedStream([
		assistant([
			{ type: "toolCall", id: "call-1", name: "read_file", arguments: { path: "src/x.ts" } },
			{ type: "text", text: "reading first" },
		]),
		assistant([textPart("the plan"), textPart("Convention audit: compliant - checked.\nConsultant verdict: approved - sound.")]),
	]);
	const paths = await prepared(artifacts);
	const steps: string[] = [];
	const outcome = await native(stream, artifacts, cwd).consult(
		MODEL,
		"the brief",
		paths.conversation("pi"),
		new AbortController().signal,
		{ timeoutMs: 5000, maxRounds: 16, cwd, onStep: (line) => steps.push(line) },
	);
	assertEq(outcome.status, "ok", "the answer follows a successful read");
	assertEq(outcome.verification.paths.join(","), "src/x.ts", "the read file is the evidence");
	assertIncludes(outcome.answer, "the plan");
	assert(!outcome.answer.includes("reading first"), "text beside a tool call is not the answer");
	assertEq(steps.join(","), "round 1,read_file src/x.ts,round 2", "every reply and tool result reports a step");
});

test("native consultant: the round bound counts every request", async () => {
	const cwd = join(scratchDir(), `nat-rounds-${Math.random().toString(16).slice(2)}`);
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(cwd, "a.ts"), "a\n");
	const artifacts = new ArtifactStore(join(scratchDir(), `nat5-${Math.random().toString(16).slice(2)}`));
	const rounds = Array.from({ length: 4 }, (_value, index) =>
		assistant([{ type: "toolCall", id: `call-${index}`, name: "read_file", arguments: { path: "a.ts" } }]),
	);
	const stream = new ScriptedStream(rounds);
	const paths = await prepared(artifacts);
	const outcome = await native(stream, artifacts, cwd).consult(
		MODEL,
		"the brief",
		paths.conversation("pi"),
		new AbortController().signal,
		{ timeoutMs: 5000, maxRounds: 3, cwd },
	);
	assertEq(outcome.status, "error");
	assertIncludes(String(outcome.error), "exceeded its 3-round bound");
	assertEq(stream.calls.length, 3, "exactly the bound's requests were made");
});

test("pi consultant: probe resolves a model from the live environment", async () => {
	const artifacts = new ArtifactStore(join(scratchDir(), `probe-${Math.random().toString(16).slice(2)}`));
	const stream = new ScriptedStream([]);
	const settings = piSettings().pi;
	const ready = await piConsultant(stream, artifacts, settings).probe();
	assertEq(ready.available, true);
	assertEq(ready.version, "one/fast");

	const missing = await piConsultant(stream, artifacts, settings, null).probe();
	assertEq(missing.available, false);
	assertIncludes(String(missing.error), "no pi model resolves");
});

test("pi consultant: a successful read is an ordinary consultant result", async () => {
	const cwd = join(scratchDir(), `pi-ok-${Math.random().toString(16).slice(2)}`);
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(cwd, "a.ts"), "a\n");
	const artifacts = new ArtifactStore(join(scratchDir(), `pi-art-${Math.random().toString(16).slice(2)}`));
	const stream = new ScriptedStream([
		assistant([{ type: "toolCall", id: "call-1", name: "read_file", arguments: { path: "a.ts" } }]),
		assistant([textPart("answer")]),
	]);
	const paths = await prepared(artifacts);
	const progress: string[] = [];
	const result = await piConsultant(stream, artifacts).consult({
		consultant: "pi",
		brief: "the brief",
		cwd,
		timeoutMs: 5000,
		role: "audit",
		environment: environmentFor(stream),
		conversationPath: paths.conversation("pi"),
		lastMessagePath: paths.lastMessage("pi"),
		onProgress: (line) => progress.push(line),
	});
	assertEq(result.consultant, "pi");
	assertEq(result.status, "ok");
	assertEq(result.sessionId, paths.conversation("pi"), "the transcript is the session");
	assertEq(result.native?.selectedProvider, "one");
	assertEq(result.native?.selectedModel, "fast");
	assertEq(result.native?.provider, "one");
	assertEq(result.native?.verification?.paths.join(","), "a.ts");
	assert(progress.some((line) => line.startsWith("pi: round 1")), "native steps reach progress");
	assertEq(NativeEvidence.usable(result), true, "the verified pi result is usable");
});

test("pi consultant: continuation resumes the transcript and lists its reads", async () => {
	const cwd = join(scratchDir(), `pi-resume-${Math.random().toString(16).slice(2)}`);
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(cwd, "a.ts"), "a\n");
	const artifacts = new ArtifactStore(join(scratchDir(), `pi-res-${Math.random().toString(16).slice(2)}`));
	const first = new ScriptedStream([
		assistant([{ type: "toolCall", id: "call-1", name: "read_file", arguments: { path: "a.ts" } }]),
		assistant([textPart("first answer")]),
	]);
	const paths = await prepared(artifacts);
	const initial = await piConsultant(first, artifacts).consult({
		consultant: "pi",
		brief: "first",
		cwd,
		timeoutMs: 5000,
		role: "audit",
		environment: environmentFor(first),
		conversationPath: paths.conversation("pi"),
		lastMessagePath: paths.lastMessage("pi"),
	});
	const transcript = initial.sessionId!;
	const second = new ScriptedStream([
		assistant([{ type: "toolCall", id: "call-2", name: "read_file", arguments: { path: "a.ts" } }]),
		assistant([textPart("second answer")]),
	]);
	const continued = await piConsultant(second, artifacts).consult({
		consultant: "pi",
		brief: "second",
		cwd,
		timeoutMs: 5000,
		role: "audit",
		environment: environmentFor(second),
		conversationPath: transcript,
		lastMessagePath: paths.lastMessage("pi"),
		resumeSessionId: transcript,
		model: "one/fast",
	});
	assertEq(continued.status, "ok");
	const opening = JSON.stringify(second.calls[0].messages);
	assertIncludes(opening, "The earlier run of this conversation verified");
	assertIncludes(opening, "a.ts");
	assertIncludes(opening, "Read the files this brief is about");
	assertEq((second.calls[0].model as { id: string }).id, "fast");
});

test("pi consultant: a missing transcript refuses the continuation", async () => {
	const artifacts = new ArtifactStore(join(scratchDir(), `pi-missing-${Math.random().toString(16).slice(2)}`));
	const stream = new ScriptedStream([]);
	const result = await piConsultant(stream, artifacts).consult({
		consultant: "pi",
		brief: "continue",
		cwd: scratchDir(),
		timeoutMs: 5000,
		role: "audit",
		environment: environment(),
		conversationPath: join(scratchDir(), "unused.json"),
		lastMessagePath: join(scratchDir(), "unused.last.md"),
		resumeSessionId: join(scratchDir(), "missing.json"),
	});
	assertEq(result.status, "error");
	assertIncludes(String(result.error), "missing or malformed");
	assertEq(stream.calls.length, 0, "nothing was asked of the model");
});

test("pi consultant: an unsupported reasoning level is dropped with a warning", async () => {
	const cwd = join(scratchDir(), `pi-reason-${Math.random().toString(16).slice(2)}`);
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(cwd, "a.ts"), "a\n");
	const artifacts = new ArtifactStore(join(scratchDir(), `pi-rsn-${Math.random().toString(16).slice(2)}`));
	const stream = new ScriptedStream([
		assistant([{ type: "toolCall", id: "call-1", name: "read_file", arguments: { path: "a.ts" } }]),
		assistant([textPart("answer")]),
	]);
	const settings = piSettings({ reasoning: "max" }).pi;
	const result = await piConsultant(stream, artifacts, settings).consult({
		consultant: "pi",
		brief: "the brief",
		cwd,
		timeoutMs: 5000,
		role: "audit",
		environment: environmentFor(stream),
		conversationPath: (await prepared(artifacts)).conversation("pi"),
		lastMessagePath: join(scratchDir(), "pi.last.md"),
	});
	assertEq(result.status, "ok");
	assert(result.warnings.some((line) => line.includes("not supported")), "the unsupported level is reported");
	assertEq(stream.calls[0].reasoning, undefined, "the model runs at its default");
});

test("native evidence: read history pairs calls with successful results", () => {
	const messages = [
		assistant([
			{ type: "toolCall", id: "c1", name: "read_file", arguments: { path: "a.ts" } },
			{ type: "toolCall", id: "c2", name: "read_file", arguments: { path: "b.ts" } },
		]),
		{ role: "toolResult", toolCallId: "c1", toolName: "read_file", isError: false, content: [] },
		{ role: "toolResult", toolCallId: "c2", toolName: "read_file", isError: true, content: [] },
		assistant([{ type: "toolCall", id: "c3", name: "read_file", arguments: { path: "a.ts" } }]),
		{ role: "toolResult", toolCallId: "c3", toolName: "read_file", isError: false, content: [] },
	];
	assertEq(NativeConsultant.readHistory(messages as never).join(","), "a.ts");
});

test("settings: legacy fallback keys resolve into pi and migrate on write", () => {
	const config = ConsultConfig.from(
		{ fallback: { enabled: false, model: "one/deep", reasoning: "high", maxRounds: 9 } },
		scratchDir(),
	);
	assertEq(config.pi.enabled, false);
	assertEq(config.pi.model, "one/deep");
	assertEq(config.pi.reasoning, "high");
	assertEq(config.pi.maxRounds, 9);
	const canonical = ConsultConfig.from(
		{ fallback: { model: "one/deep" }, pi: { model: "one/fast" } },
		scratchDir(),
	);
	assertEq(canonical.pi.model, "one/fast", "the canonical key wins");
	const file = join(scratchDir(), `migrate-${Math.random().toString(16).slice(2)}.json`);
	writeFileSync(file, JSON.stringify({ piConsult: { fallback: { model: "one/deep", maxRounds: 5 }, pi: { enabled: true } } }));
	const store = new ConsultSettingsStore(file);
	store.set(["pi", "reasoning"], "high");
	const namespace = store.namespace() as { fallback?: unknown; pi?: Record<string, unknown> };
	assertEq(namespace.fallback, undefined, "the old namespace is removed");
	assertEq(namespace.pi?.model, "one/deep");
	assertEq(namespace.pi?.maxRounds, 5);
});
