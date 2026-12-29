import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ConsultConfig } from "../src/consult-config.ts";
import {
	FakeContext,
	assert,
	assertEq,
	assertIncludes,
	assertNotIncludes,
	scratchDir,
	test,
	toolEntry,
	userEntry,
} from "./harness.ts";
import { FakeConsultantRunner, buildConsultFixture, configFile, fakeClaude, fakeCodex } from "./consult-fixture.ts";

function buildTool(config: ConsultConfig) {
	return buildConsultFixture(config);
}

test("consult tool: end-to-end with a fake Claude consultant", async () => {
	const config = configFile(fakeClaude(), fakeCodex());
	const { tool } = buildTool(config);
	const record = join(scratchDir(), `claude-record-${Date.now()}.json`);
	process.env.CLAUDE_FAKE_RECORD = record;
	try {
		const ctx = new FakeContext([], "sess-int", scratchDir(), false) as never;
		const result = await tool.execute(
			"call-1",
			{ target: "claude", brief: "Design the widget.", role: "design", wait: true, contains_no_secrets: true },
			undefined,
			undefined,
			ctx,
		);
		assertEq(result.isError, false);
		assertEq(result.details.ok, true);
		assertEq(result.details.runs[0].status, "ok");
		assertEq(result.details.runs[0].sessionId, "fake-claude-session");
		assertIncludes(result.content[0].text, "FAKE ANSWER");
		assert(existsSync(record), "the fake consultant ran");
		const recorded = JSON.parse(readFileSync(record, "utf8"));
		assertIncludes(recorded.brief, "Design the widget.");
		assertIncludes(recorded.argv.join(" "), "--output-format stream-json");
		assertIncludes(recorded.argv.join(" "), "--append-system-prompt");
		const promptAt = recorded.argv.indexOf("--append-system-prompt");
		assertIncludes(recorded.argv[promptAt + 1], "Your role for this invocation is design");
		assertNotIncludes(recorded.argv[promptAt + 1], "Consultant verdict: approved");
		assert(existsSync(result.details.runs[0].answerPath as string), "answer persisted");
	} finally {
		delete process.env.CLAUDE_FAKE_RECORD;
	}
});

test("consult tool: end-to-end with a fake Codex consultant", async () => {
	const config = configFile(fakeClaude(), fakeCodex());
	const { tool } = buildTool(config);
	const record = join(scratchDir(), `codex-record-${Date.now()}.json`);
	process.env.CODEX_FAKE_RECORD = record;
	try {
		const ctx = new FakeContext([], "sess-int", scratchDir(), false) as never;
		const result = await tool.execute(
			"call-2",
			{ target: "codex", brief: "Review the widget.", role: "design", wait: true, contains_no_secrets: true },
			undefined,
			undefined,
			ctx,
		);
		assertEq(result.details.ok, true);
		assertIncludes(result.content[0].text, "FAKE CODEX");
		const recorded = JSON.parse(readFileSync(record, "utf8"));
		assertIncludes(recorded.brief, "external implementation consultant", "role is inlined for codex");
		assertIncludes(recorded.brief, "Your role for this invocation is design");
		assertNotIncludes(recorded.brief, "Your role for this invocation is audit");
		assertIncludes(recorded.argv.join(" "), "-s read-only");
	} finally {
		delete process.env.CODEX_FAKE_RECORD;
	}
});

test("consult tool: a suspected secret is refused before spawning", async () => {
	const config = configFile(fakeClaude(), fakeCodex());
	const { tool } = buildTool(config);
	const record = join(scratchDir(), `claude-secret-${Date.now()}.json`);
	process.env.CLAUDE_FAKE_RECORD = record;
	try {
		const ctx = new FakeContext([], "sess-int", scratchDir(), false) as never;
		const result = await tool.execute(
			"call-3",
			{
				target: "claude",
				brief: "Use the key AKIAIOSFODNN7EXAMPLE to connect.",
				wait: true,
				contains_no_secrets: true,
			},
			undefined,
			undefined,
			ctx,
		);
		assertEq(result.isError, true);
		assertIncludes(result.content[0].text, "secrets");
		assert(!existsSync(record), "no consultant was spawned");
	} finally {
		delete process.env.CLAUDE_FAKE_RECORD;
	}
});

test("consult tool: continue resumes the recorded consultant session", async () => {
	const config = configFile(fakeClaude(), fakeCodex());
	const { tool } = buildTool(config);
	const record = join(scratchDir(), `claude-continue-${Date.now()}.json`);
	process.env.CLAUDE_FAKE_RECORD = record;
	try {
		const prior = {
			schema: 2,
			consultId: "c-prior",
			phase: "complete" as const,
			ok: true,
			cwd: scratchDir(),
			briefPath: "/b",
			role: "design" as const,
			runs: [
				{
					consultant: "claude" as const,
					status: "ok" as const,
					sessionId: "fake-claude-session",
					answerBytes: 1,
					truncated: false,
					partial: false,
					durationMs: 1,
					exitCode: 0,
					warnings: [],
				},
			],
		};
		const branch = [userEntry("u1"), toolEntry("t1", "consult", prior)];
		const ctx = new FakeContext(branch, "sess-int", scratchDir(), false) as never;
		const result = await tool.execute(
			"call-4",
			{
				target: "claude",
				brief: "Now refine it.",
				continue: "c-prior",
				wait: true,
				contains_no_secrets: true,
			},
			undefined,
			undefined,
			ctx,
		);
		assertEq(result.details.ok, true);
		assertEq(result.details.continuedFrom, "c-prior");
		assertEq(result.details.role, "audit", "an omitted role defaults to audit");
		assertEq(result.details.designPlanId, "c-prior", "the audit carries the design plan it verifies");
		const recorded = JSON.parse(readFileSync(record, "utf8"));
		const argv = recorded.argv.join(" ");
		assertIncludes(argv, "--resume fake-claude-session");
		const promptAt = recorded.argv.indexOf("--append-system-prompt");
		assertIncludes(recorded.argv[promptAt + 1], "Your role for this invocation is audit");
		const continuationCwd = join(scratchDir(), `elsewhere-${Date.now()}`);
		const elsewhere = await tool.execute(
			"call-4b",
			{
				target: "claude",
				brief: "Now refine it.",
				continue: "c-prior",
				wait: true,
				contains_no_secrets: true,
			},
			undefined,
			undefined,
			new FakeContext(branch, "sess-int", continuationCwd, false) as never,
		);
		assertEq(elsewhere.isError, true);
		assertIncludes(elsewhere.content[0].text, "original working directory");
	} finally {
		delete process.env.CLAUDE_FAKE_RECORD;
	}
});

test("consult tool: design and its audit continuation require one target", async () => {
	const config = configFile(fakeClaude(), fakeCodex());
	const { tool } = buildTool(config);
	const ctx = new FakeContext([], "sess-int", scratchDir(), false) as never;
	const design = await tool.execute(
		"call-one-1",
		{ target: "both", brief: "Design it.", role: "design", wait: true, contains_no_secrets: true },
		undefined,
		undefined,
		ctx,
	);
	assertEq(design.isError, true);
	assertIncludes(design.content[0].text, "single target");

	const prior = {
		schema: 2,
		phase: "complete" as const,
		consultId: "c-oneowner",
		ok: true,
		cwd: scratchDir(),
		briefPath: "/b",
		role: "design" as const,
		runs: [{
			consultant: "claude" as const,
			status: "ok" as const,
			sessionId: "fake-claude-session",
			answerBytes: 1,
			truncated: false,
			partial: false,
			durationMs: 1,
			exitCode: 0,
			warnings: [],
		}],
	};
	const branch = [userEntry("u1"), toolEntry("t1", "consult", prior)];
	const continued = await tool.execute(
		"call-one-2",
		{ target: "both", brief: "Audit it.", continue: "c-oneowner", wait: true, contains_no_secrets: true },
		undefined,
		undefined,
		new FakeContext(branch, "sess-int", scratchDir(), false) as never,
	);
	assertEq(continued.isError, true);
	assertIncludes(continued.content[0].text, "one owner");
});

test("consult tool: a failed CLI design continuation is reported without a takeover", async () => {
	const failing = FakeConsultantRunner.write(
		join(scratchDir(), `fake-fail-${Date.now()}.mjs`),
		'process.stderr.write("invalid api key\\n"); process.exit(1);',
	);
	const config = configFile(failing, fakeCodex());
	const { tool } = buildConsultFixture(config, "sess-design-fail");
	const prior = {
		schema: 2,
		phase: "complete" as const,
		consultId: "c-designfail",
		ok: true,
		cwd: scratchDir(),
		briefPath: "/b",
		role: "design" as const,
		runs: [{
			consultant: "claude" as const,
			status: "ok" as const,
			sessionId: "fake-claude-session",
			answerBytes: 1,
			truncated: false,
			partial: false,
			durationMs: 1,
			exitCode: 0,
			warnings: [],
		}],
	};
	const branch = [userEntry("u1"), toolEntry("t1", "consult", prior)];
	const result = await tool.execute(
		"call-designfail",
		{ target: "claude", brief: "Audit the plan.", continue: "c-designfail", wait: true, contains_no_secrets: true },
		undefined,
		undefined,
		new FakeContext(branch, "sess-design-fail", scratchDir(), false) as never,
	);
	assertEq(result.details.ok, false, "the failed resume is reported");
	assertEq(result.details.designPlanId, "c-designfail", "the plan obligation stays named");
	assertEq(result.details.runs.length, 1, "no second run stood in for the design session");
	assertEq(result.details.runs[0].consultant, "claude");
});

test("consult tool: a design plan's missing native transcript keeps the plan open", async () => {
	const config = configFile(fakeClaude(), fakeCodex(), { pi: { enabled: true } });
	const { tool } = buildTool(config);
	const prior = {
		schema: 3,
		phase: "complete" as const,
		consultId: "c-nativedesign",
		ok: true,
		cwd: scratchDir(),
		briefPath: "/b",
		role: "design" as const,
		runs: [{
			consultant: "fallback" as const,
			fallback: {
				fallbackFor: ["claude" as const],
				selectedProvider: "one",
				selectedModel: "fast",
				provider: "one",
				model: "fast",
				conversationPath: join(scratchDir(), `missing-${Date.now()}.json`),
				verification: { kind: "native-read" as const, paths: ["src/x.ts"] },
			},
			status: "ok" as const,
			answerBytes: 1,
			truncated: false,
			partial: false,
			durationMs: 1,
			exitCode: null,
			warnings: [],
		}],
	};
	const branch = [userEntry("u1"), toolEntry("t1", "consult", prior)];
	const result = await tool.execute(
		"call-native-design",
		{ target: "claude", brief: "Audit it.", continue: "c-nativedesign", wait: true, contains_no_secrets: true },
		undefined,
		undefined,
		new FakeContext(branch, "sess-native-design", scratchDir(), false) as never,
	);
	assertEq(result.isError, true);
	assertIncludes(result.content[0].text, "stays open");
	assertNotIncludes(result.content[0].text, "start a new consultation");
});

test("consult tool: an escaping or secret-bearing file path is refused", async () => {
	const config = configFile(fakeClaude(), fakeCodex());
	const { tool } = buildTool(config);
	const ctx = new FakeContext([], "sess-int", scratchDir(), false) as never;

	const escaping = await tool.execute(
		"call-5",
		{ target: "claude", brief: "x", files: ["../secret.txt"], wait: true, contains_no_secrets: true },
		undefined,
		undefined,
		ctx,
	);
	assertEq(escaping.isError, true);
	assertIncludes(escaping.content[0].text, "relative");

	const dotenv = await tool.execute(
		"call-6",
		{ target: "claude", brief: "x", files: ["config/.env"], wait: true, contains_no_secrets: true },
		undefined,
		undefined,
		ctx,
	);
	assertEq(dotenv.isError, true);
	assertIncludes(dotenv.content[0].text, "secrets");
});

test("consult tool: a listed file whose contents hold a secret is refused", async () => {
	const config = configFile(fakeClaude(), fakeCodex());
	const { tool } = buildTool(config);
	const dir = join(scratchDir(), `file-screen-${Date.now()}`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "notes.txt"), "key = AKIAIOSFODNN7EXAMPLE\n");
	const ctx = new FakeContext([], "sess-int", dir, false) as never;
	const result = await tool.execute(
		"call-7",
		{ target: "claude", brief: "review notes.txt", files: ["notes.txt"], wait: true, contains_no_secrets: true },
		undefined,
		undefined,
		ctx,
	);
	assertEq(result.isError, true);
	assertIncludes(result.content[0].text, "secrets");
});

test("consult tool: a file larger than the screening limit is refused", async () => {
	const config = configFile(fakeClaude(), fakeCodex());
	const { tool } = buildTool(config);
	const dir = join(scratchDir(), `file-big-${Date.now()}`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "big.txt"), "a".repeat(600 * 1024));
	const ctx = new FakeContext([], "sess-int", dir, false) as never;
	const result = await tool.execute(
		"call-8",
		{ target: "claude", brief: "review big.txt", files: ["big.txt"], wait: true, contains_no_secrets: true },
		undefined,
		undefined,
		ctx,
	);
	assertEq(result.isError, true);
	assertIncludes(result.content[0].text, "screening limit");
});

test("consult tool: the description carries no NaN concatenation artifact", async () => {
	const config = configFile(fakeClaude(), fakeCodex());
	const { tool } = buildTool(config);
	let description = "";
	const pi = {
		registerTool: (definition: { description?: string }) => {
			description = String(definition.description ?? "");
		},
		registerEntryRenderer: () => undefined,
	} as never;
	tool.register(pi);
	assertNotIncludes(description, "NaN", "the description must not contain NaN");
	assertIncludes(description, "plan of record", "verify-not-repeat guidance is in the description");
	assertIncludes(description, "Prefer a single consultant", "the singular-consultant preference is in the description");
	assertIncludes(description, "Offload thinking work", "the offload default is in the description");
	assertIncludes(description, "verdict line", "the consultant-verdict requirement is in the description");
	assertIncludes(description, "a fresh agent spawned through agent-comms audits it", "the independent-audit rung is in the description");
});

test("consult tool: continue is refused when the target has no saved session", async () => {
	const config = configFile(fakeClaude(), fakeCodex());
	const { tool } = buildTool(config);
	const record = join(scratchDir(), `claude-nosession-${Date.now()}.json`);
	process.env.CLAUDE_FAKE_RECORD = record;
	try {
		const prior = {
			schema: 1,
			consultId: "c-nosession",
			ok: true,
			cwd: scratchDir(),
			briefPath: "/b",
			runs: [
				{
					consultant: "claude" as const,
					status: "ok" as const,
					answerBytes: 1,
					truncated: false,
					partial: false,
					durationMs: 1,
					exitCode: 0,
					warnings: [],
				},
			],
		};
		const branch = [userEntry("u1"), toolEntry("t1", "consult", prior)];
		const ctx = new FakeContext(branch, "sess-int", scratchDir(), false) as never;
		const result = await tool.execute(
			"call-nosession",
			{ target: "claude", brief: "Continue.", continue: "c-nosession", wait: true, contains_no_secrets: true },
			undefined,
			undefined,
			ctx,
		);
		assertEq(result.isError, true);
		assertIncludes(result.content[0].text, "no saved claude session");
		assert(!existsSync(record), "nothing was spawned");
	} finally {
		delete process.env.CLAUDE_FAKE_RECORD;
	}
});

test("consult tool: engage starts the cycle and settle fires only on a foreground receipt", async () => {
	const engages: Array<{ id: string; waits?: boolean }> = [];
	const settles: Array<{ id: string; details?: unknown; answers?: unknown }> = [];
	const effort = {
		engage: (_ctx: unknown, id: string, waits?: boolean) => engages.push({ id, waits }),
		settle: (id: string, details?: unknown, answers?: unknown) => settles.push({ id, details, answers }),
	};
	const { tool } = buildConsultFixture(
		configFile(fakeClaude(), fakeCodex()),
		"sess-effort",
		effort,
	);
	const result = await tool.execute(
		"call-effort-1",
		{ target: "claude", brief: "Design the widget.", wait: true, contains_no_secrets: true },
		undefined,
		undefined,
		new FakeContext([], "sess-effort", scratchDir(), false) as never,
	);
	assertEq(result.details.ok, true);
	assertEq(engages.length, 1, "engage runs for the started consult");
	assertEq(engages[0].id, result.details.consultId);
	assertEq(engages[0].waits, undefined, "engage carries no hold flag");
	assertEq(settles.length, 1, "a foreground receipt settles the consult");
	assertEq(settles[0].id, result.details.consultId);
	assertEq(
		(settles[0].details as { consultId?: string }).consultId,
		result.details.consultId,
		"settle receives the receipt details",
	);
	assert(settles[0].answers instanceof Map, "settle receives the receipt answers");

	const detachedEngages: string[] = [];
	const detachedSettles: string[] = [];
	const detachedEffort = {
		engage: (_ctx: unknown, id: string) => detachedEngages.push(id),
		settle: (id: string) => detachedSettles.push(id),
	};
	const slow = buildConsultFixture(
		configFile(fakeClaude(600), fakeCodex()),
		"sess-effort-2",
		detachedEffort,
	);
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 60);
	const pending = await slow.tool.execute(
		"call-effort-2",
		{ target: "claude", brief: "Slow one.", wait: true, contains_no_secrets: true },
		controller.signal,
		undefined,
		new FakeContext([], "sess-effort-2", scratchDir(), false) as never,
	);
	assertEq(pending.details.phase, "running", "the call detached");
	assertEq(detachedEngages.length, 1, "engage still runs for a detached consult");
	assertEq(detachedSettles.length, 0, "a detached return settles nothing");
	const invocation = slow.supervisor.get(pending.details.consultId);
	assert(invocation !== undefined, "the detached invocation is tracked");
	await invocation.done();

	const backgroundWaits: Array<boolean | undefined> = [];
	const backgroundEffort = {
		engage: (_ctx: unknown, _id: string, waits?: boolean) => backgroundWaits.push(waits),
		settle: () => undefined,
	};
	const background = buildConsultFixture(
		configFile(fakeClaude(600), fakeCodex()),
		"sess-effort-3",
		backgroundEffort,
	);
	const running = await background.tool.execute(
		"call-effort-3",
		{ target: "claude", brief: "Background one.", contains_no_secrets: true, background: true },
		undefined,
		undefined,
		new FakeContext([], "sess-effort-3", scratchDir(), false) as never,
	);
	assertEq(running.details.phase, "running");
	assertEq(backgroundWaits[0], undefined, "engage carries no hold flag");
	await background.supervisor.get(running.details.consultId)?.done();
});

test("consult tool: automatic selection rotates across all enabled consultants", async () => {
	const config = configFile(fakeClaude(), fakeCodex(), { pi: { enabled: true } });
	const { tool } = buildTool(config);
	const ctx = new FakeContext([], "sess-auto", scratchDir(), false) as never;
	const selected: string[] = [];
	for (let i = 0; i < 3; i += 1) {
		const result = await tool.execute(
			`call-auto-${i}`,
			{ brief: `Automatic brief ${i}.`, wait: true, contains_no_secrets: true },
			undefined,
			undefined,
			ctx,
		);
		selected.push(result.details.runs[0].consultant);
	}
	assertEq(JSON.stringify(selected), JSON.stringify(["claude", "codex", "pi"]));
});

test("consult tool: concurrent automatic consults balance across consultants", async () => {
	const config = configFile(fakeClaude(400), fakeCodex(400), { maxConcurrent: 1 });
	const { tool, supervisor } = buildTool(config);
	const ctx = new FakeContext([], "sess-bg-auto", scratchDir(), false) as never;
	const first = await tool.execute(
		"call-bg-auto-1",
		{ brief: "Background one.", background: true, contains_no_secrets: true },
		undefined,
		undefined,
		ctx,
	);
	const second = await tool.execute(
		"call-bg-auto-2",
		{ brief: "Background two.", background: true, contains_no_secrets: true },
		undefined,
		undefined,
		ctx,
	);
	assertEq(supervisor.get(first.details.consultId)?.targets[0], "claude");
	assertEq(supervisor.get(second.details.consultId)?.targets[0], "codex");
	await supervisor.get(first.details.consultId)?.done();
	await supervisor.get(second.details.consultId)?.done();
});

test("consult tool: an unservable automatic consultant fails over", async () => {
	const failing = FakeConsultantRunner.write(
		join(scratchDir(), `fake-auto-fail-${Date.now()}.mjs`),
		'process.stderr.write("invalid api key\\n"); process.exit(1);',
	);
	const config = configFile(failing, fakeCodex());
	const { tool } = buildTool(config);
	const ctx = new FakeContext([], "sess-auto-fail", scratchDir(), false) as never;
	const result = await tool.execute(
		"call-auto-fail",
		{ brief: "Recover on another consultant.", wait: true, contains_no_secrets: true },
		undefined,
		undefined,
		ctx,
	);
	assertEq(result.details.ok, true);
	assertEq(result.details.runs.length, 2, "the receipt records both runs");
	assertEq(result.details.runs[0].consultant, "claude");
	assertEq(result.details.runs[0].status === "ok", false, "the first run failed");
	assertEq(result.details.runs[1].consultant, "codex");
	assertEq(result.details.runs[1].status, "ok");
});

test("consult tool: an explicit target never fails over", async () => {
	const failing = FakeConsultantRunner.write(
		join(scratchDir(), `fake-explicit-fail-${Date.now()}.mjs`),
		'process.stderr.write("invalid api key\\n"); process.exit(1);',
	);
	const config = configFile(failing, fakeCodex());
	const { tool } = buildTool(config);
	const ctx = new FakeContext([], "sess-explicit-fail", scratchDir(), false) as never;
	const result = await tool.execute(
		"call-explicit-fail",
		{ target: "claude", brief: "Stay pinned.", wait: true, contains_no_secrets: true },
		undefined,
		undefined,
		ctx,
	);
	assertEq(result.details.ok, false);
	assertEq(result.details.runs.length, 1);
	assertEq(result.details.runs[0].consultant, "claude");
});

test("consult tool: a timeout never fails over", async () => {
	const slow = FakeConsultantRunner.write(
		join(scratchDir(), `fake-timeout-${Date.now()}.mjs`),
		'await new Promise((resolve) => setTimeout(resolve, 5000));',
	);
	const config = configFile(slow, fakeCodex(), { claude: { command: slow, timeoutSeconds: 1 } });
	const { tool } = buildTool(config);
	const ctx = new FakeContext([], "sess-timeout-auto", scratchDir(), false) as never;
	const result = await tool.execute(
		"call-timeout-auto",
		{ brief: "Wait too long.", wait: true, contains_no_secrets: true },
		undefined,
		undefined,
		ctx,
	);
	assertEq(result.details.ok, false);
	assertEq(result.details.runs.length, 1);
	assertEq(result.details.runs[0].consultant, "claude");
	assertEq(result.details.runs[0].status, "timeout");
});

test("consult tool: a continuation without a target resumes its owner", async () => {
	const config = configFile(fakeClaude(), fakeCodex());
	const { tool } = buildTool(config);
	const claudeRecord = join(scratchDir(), `claude-auto-owner-${Date.now()}.json`);
	const codexRecord = join(scratchDir(), `codex-auto-owner-${Date.now()}.json`);
	process.env.CLAUDE_FAKE_RECORD = claudeRecord;
	process.env.CODEX_FAKE_RECORD = codexRecord;
	try {
		const prior = {
			schema: 2,
			phase: "complete" as const,
			consultId: "c-auto-owner",
			ok: true,
			cwd: scratchDir(),
			briefPath: "/b",
			runs: [{
				consultant: "claude" as const,
				status: "ok" as const,
				sessionId: "fake-claude-session",
				answerBytes: 1,
				truncated: false,
				partial: false,
				durationMs: 1,
				exitCode: 0,
				warnings: [],
			}],
		};
		const branch = [userEntry("u1"), toolEntry("t1", "consult", prior)];
		const ctx = new FakeContext(branch, "sess-auto-owner", scratchDir(), false) as never;
		const result = await tool.execute(
			"call-auto-owner",
			{ brief: "Continue the owner.", continue: "c-auto-owner", wait: true, contains_no_secrets: true },
			undefined,
			undefined,
			ctx,
		);
		assertEq(result.details.ok, true);
		assertEq(result.details.runs.length, 1);
		assertEq(result.details.runs[0].consultant, "claude");
		assert(existsSync(claudeRecord), "the owner resumed");
		assert(!existsSync(codexRecord), "the idle consultant was not chosen");
	} finally {
		delete process.env.CLAUDE_FAKE_RECORD;
		delete process.env.CODEX_FAKE_RECORD;
	}
});

test("consult tool: a model override without a named target is refused", async () => {
	const config = configFile(fakeClaude(), fakeCodex());
	const { tool } = buildTool(config);
	const ctx = new FakeContext([], "sess-model-auto", scratchDir(), false) as never;
	const result = await tool.execute(
		"call-model-auto",
		{ brief: "Pick a model.", model: "one/fast", wait: true, contains_no_secrets: true },
		undefined,
		undefined,
		ctx,
	);
	assertEq(result.isError, true);
	assertIncludes(result.content[0].text, "named single target");
});

test("consult tool: a pi continuation with a missing transcript is refused before running", async () => {
	const config = configFile(fakeClaude(), fakeCodex(), { pi: { enabled: true } });
	const { tool } = buildTool(config);
	const missing = join(scratchDir(), `missing-pi-${Date.now()}.json`);
	const prior = {
		schema: 3,
		phase: "complete" as const,
		consultId: "c-missing-pi",
		ok: true,
		cwd: scratchDir(),
		briefPath: "/b",
		runs: [{
			consultant: "pi" as const,
			status: "ok" as const,
			sessionId: missing,
			answerBytes: 1,
			truncated: false,
			partial: false,
			durationMs: 1,
			exitCode: null,
			warnings: [],
		}],
	};
	const branch = [userEntry("u1"), toolEntry("t1", "consult", prior)];
	const ctx = new FakeContext(branch, "sess-missing-pi", scratchDir(), false) as never;
	const result = await tool.execute(
		"call-missing-pi",
		{ target: "pi", brief: "Continue.", continue: "c-missing-pi", wait: true, contains_no_secrets: true },
		undefined,
		undefined,
		ctx,
	);
	assertEq(result.isError, true);
	assertIncludes(result.content[0].text, "missing or unreadable");
	assertEq(result.details.runs.length, 0, "nothing ran");
});

test("consult tool: an unverified pi consult can be continued without a target", async () => {
	const config = configFile(fakeClaude(), fakeCodex(), { pi: { enabled: true } });
	const { tool } = buildConsultFixture(config, "sess-unverified", undefined, {
		resumable: async () => true,
	});
	const prior = {
		schema: 3,
		phase: "complete" as const,
		consultId: "c-unverified-pi",
		ok: true,
		cwd: scratchDir(),
		briefPath: "/b",
		runs: [{
			consultant: "pi" as const,
			status: "ok" as const,
			sessionId: join(scratchDir(), "unverified-transcript.json"),
			answerBytes: 1,
			truncated: false,
			partial: false,
			durationMs: 1,
			exitCode: null,
			warnings: [],
		}],
	};
	const branch = [userEntry("u1"), toolEntry("t1", "consult", prior)];
	const ctx = new FakeContext(branch, "sess-unverified", scratchDir(), false) as never;
	const result = await tool.execute(
		"call-unverified",
		{ brief: "Retry with evidence.", continue: "c-unverified-pi", wait: true, contains_no_secrets: true },
		undefined,
		undefined,
		ctx,
	);
	assertEq(result.details.continuedFrom, "c-unverified-pi");
	assertEq(result.details.runs.length, 1);
	assertEq(result.details.runs[0].consultant, "pi");
});

test("consult tool: a call returns at once and delivers its result as a message", async () => {
	const config = configFile(fakeClaude(), fakeCodex());
	const fixture = buildConsultFixture(config, "sess-bg-default");
	const ctx = new FakeContext([], "sess-bg-default", scratchDir(), false) as never;
	const result = await fixture.tool.execute(
		"call-bg",
		{ target: "claude", brief: "Do not wait.", contains_no_secrets: true },
		undefined,
		undefined,
		ctx,
	);
	assert(
		typeof result.details.consultId === "string" && result.details.consultId !== "-",
		"the consult id is set",
	);
	assertIncludes(result.content[0].text, "this call did not wait for it");
	assertIncludes(result.content[0].text, "Keep working now");
	const invocation = fixture.supervisor.get(result.details.consultId);
	assert(invocation !== undefined, "the invocation is tracked");
	await fixture.supervisor.receipt(invocation);
	const delivered = fixture.pi.messages.filter(
		(entry) => (entry.message as { customType?: string }).customType === "pi-consult-result",
	);
	assertEq(delivered.length, 1, "one result message is delivered");
	assertEq(
		(delivered[0].options as { deliverAs?: string }).deliverAs,
		"steer",
		"the result is steered back",
	);
});

test("consult tool: wait true blocks until the answer", async () => {
	const config = configFile(fakeClaude(), fakeCodex());
	const { tool } = buildTool(config);
	const ctx = new FakeContext([], "sess-wait", scratchDir(), false) as never;
	const result = await tool.execute(
		"call-wait",
		{ target: "claude", brief: "Wait for it.", wait: true, contains_no_secrets: true },
		undefined,
		undefined,
		ctx,
	);
	assertEq(result.details.ok, true);
	assertIncludes(result.content[0].text, "FAKE ANSWER");
});

test("consult tool: the retired background flag keeps its old meaning", async () => {
	const waited = await buildConsultFixture(
		configFile(fakeClaude(), fakeCodex()),
		"sess-compat-wait",
	).tool.execute(
		"call-compat-wait",
		{ target: "claude", brief: "Wait for it.", background: false, contains_no_secrets: true },
		undefined,
		undefined,
		new FakeContext([], "sess-compat-wait", scratchDir(), false) as never,
	);
	assertEq(waited.details.ok, true, "background false waits for the answer");
	assertIncludes(waited.content[0].text, "FAKE ANSWER");
	const background = buildConsultFixture(configFile(fakeClaude(600), fakeCodex()), "sess-compat-bg");
	const returned = await background.tool.execute(
		"call-compat-bg",
		{ target: "claude", brief: "Return at once.", background: true, contains_no_secrets: true },
		undefined,
		undefined,
		new FakeContext([], "sess-compat-bg", scratchDir(), false) as never,
	);
	assertEq(returned.details.phase, "running", "background true returns at once");
	assertEq(returned.details.detachedBy, "background");
	await background.supervisor.get(returned.details.consultId)?.done();
});
