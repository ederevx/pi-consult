import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AnswerFormatter } from "../src/answer-formatter.ts";
import { ArtifactStore } from "../src/artifact-store.ts";
import { ConsultRecordStore } from "../src/consult-record-store.ts";
import type { ConsultDetails, ConsultRun } from "../src/contracts.ts";
import { ConsultConfig } from "../src/consult-config.ts";
import { ConsultCycle } from "../src/consult-cycle.ts";
import {
	FakeContext,
	FakeEffortHost,
	assert,
	assertEq,
	assertIncludes,
	consultDetails,
	scratchDir,
	test,
} from "./harness.ts";

function effortSetup(overrides: Record<string, unknown> = {}) {
	const host = new FakeEffortHost("high", ["low", "medium", "high"], []);
	const ctx = new FakeContext(host.branch, "session-effort", scratchDir(), true);
	host.attachContext(ctx);
	const policy = new ConsultCycle(ConsultConfig.from(overrides, scratchDir()));
	policy.register(host as never);
	host.emit("session_start", {});
	return { host, ctx, policy };
}

function piRun(ok: boolean, cost?: number, verified = true): ConsultRun {
	return {
		consultant: "pi",
		native: {
			selectedProvider: "one",
			selectedModel: "fast",
			provider: "one",
			model: "fast",
			...(verified ? { verification: { kind: "native-read" as const, paths: ["src/x.ts"] } } : {}),
		},
		status: ok ? "ok" : "error",
		answerBytes: 8,
		truncated: false,
		partial: !ok,
		durationMs: 1000,
		exitCode: null,
		usage: typeof cost === "number" ? { costUsd: cost } : undefined,
		warnings: [],
	};
}

const formatter = new AnswerFormatter({ totalBytes: 8000, answerBytes: 4000, maxLines: 100 });

test("formatter: a pi run discloses its provenance before the answer", () => {
	const details: ConsultDetails = {
		schema: 3,
		consultId: "c-x",
		phase: "complete",
		ok: true,
		cwd: ".",
		briefPath: "b",
		runs: [piRun(true, 0.0123)],
	};
	const text = formatter.format(details, new Map([["pi", "the answer"]]));
	assertIncludes(text, "pi consultant served: one/fast", "the served line names the model");
	assertIncludes(text, "cost $0.0123", "the cost is reported");
	assertIncludes(text, "the answer", "the answer still follows");
	assertIncludes(text, "=== pi ===", "the run keeps its own section");
	assertIncludes(text, "Pi consultant verification: read [\"src/x.ts\"]", "the reads are disclosed");
	assertIncludes(text, "Current-invocation file reads are recorded.", "the answer block is marked");
});

test("formatter: unverified pi exposes provenance but no verdict", () => {
	const details: ConsultDetails = {
		schema: 3,
		consultId: "c-unv",
		phase: "complete",
		ok: true,
		cwd: ".",
		briefPath: "b",
		runs: [piRun(true, undefined, false)],
	};
	const text = formatter.format(
		details,
		new Map([["pi", "the answer\nConsultant verdict: approved - sound."]]),
	);
	assertIncludes(text, "pi consultant served: one/fast", "the provenance is still disclosed");
	assertIncludes(
		text,
		"Pi consultant verification: no successful file read in this invocation",
		"the missing evidence is disclosed",
	);
	assertIncludes(text, "Unverified answer: the pi consultant answered", "the run is reported unavailable");
	assert(!text.includes("Consultant verdict: approved"), "the verdict never reaches the model");
	assert(!text.includes("the answer"), "the unverified text is withheld");
});

test("policy: an unverified pi approval cannot close", () => {
	const setup = effortSetup();
	setup.policy.engage(setup.ctx as never, "c-unv");
	setup.policy.settle(
		"c-unv",
		{
			...consultDetails("c-unv", [piRun(true, undefined, false)], true),
			schema: 3,
		},
		new Map([
			["pi", "The reasoning.\n\nConvention audit: compliant - checked.\nConsultant verdict: approved - sound."],
		]),
	);
	const approved = (setup.policy as unknown as { approved: Set<string> }).approved;
	assert(!approved.has("c-unv"), "an unproven pi answer never approves");
});

test("formatter: an unsuccessful pi attempt says attempt failed", () => {
	const details: ConsultDetails = {
		schema: 3,
		consultId: "c-y",
		phase: "complete",
		ok: false,
		cwd: ".",
		briefPath: "b",
		runs: [piRun(false)],
	};
	const text = formatter.format(details, new Map([["pi", ""]]));
	assertIncludes(text, "pi consultant attempt failed for: one/fast", "the failure is disclosed");
});

test("formatter: a disclosure larger than the budget survives alone", () => {
	const tiny = new AnswerFormatter({ totalBytes: 40, answerBytes: 4000, maxLines: 100 });
	const details: ConsultDetails = {
		schema: 3,
		consultId: "c-tiny",
		phase: "complete",
		ok: true,
		cwd: ".",
		briefPath: "b",
		runs: [piRun(true)],
	};
	const text = tiny.format(details, new Map([["pi", "answer body that must go"]]));
	assertIncludes(text, "pi consultant", "the disclosure survives");
	assert(!text.includes("answer body"), "the answer is omitted, not the disclosure");
});

test("record store: writes schema 3, reads schemas 2 and 3", async () => {
	const artifacts = new ArtifactStore(join(scratchDir(), `fb2-${Math.random().toString(16).slice(2)}`));
	const store = new ConsultRecordStore(artifacts);
	const paths = await artifacts.prepare("s", "c-fba1b2c3d4e5");
	const native = piRun(true).native!;
	await artifacts.write(paths.answer("pi"), "native answer");
	const details: ConsultDetails = {
		schema: 3,
		consultId: "c-fba1b2c3d4e5",
		phase: "complete",
		ok: true,
		cwd: ".",
		briefPath: paths.brief,
		runs: [
			{
				consultant: "claude",
				status: "auth",
				answerBytes: 0,
				truncated: false,
				partial: false,
				durationMs: 5,
				exitCode: 1,
				error: "login",
				warnings: [],
			},
			{
				consultant: "pi",
				native,
				status: "ok",
				answerPath: paths.answer("pi"),
				answerBytes: 13,
				truncated: false,
				partial: false,
				durationMs: 10,
				exitCode: null,
				usage: { costUsd: 0.01 },
				warnings: [],
			},
		],
	};
	await artifacts.write(paths.result, JSON.stringify(details));
	const loaded = await store.load("c-fba1b2c3d4e5");
	assertEq(loaded?.details.schema, 3, "the receipt is schema 3");
	const run = loaded?.details.runs.find((candidate) => candidate.consultant === "pi");
	assertEq(run?.native?.selectedModel, "fast", "the pi metadata is persisted");
	assertEq(loaded?.answers.get("pi"), "native answer", "the pi answer loads");
	const legacy: ConsultDetails = {
		schema: 2,
		consultId: "c-1a2b3c4d5e6f",
		phase: "complete",
		ok: true,
		cwd: ".",
		briefPath: "b",
		runs: [{
			consultant: "claude",
			status: "ok",
			answerBytes: 2,
			truncated: false,
			partial: false,
			durationMs: 1,
			exitCode: 0,
			warnings: [],
		}],
	};
	const legacyPaths = await artifacts.prepare("s", "c-1a2b3c4d5e6f");
	await artifacts.write(legacyPaths.answer("claude"), "legacy answer");
	legacy.runs[0].answerPath = legacyPaths.answer("claude");
	await artifacts.write(legacyPaths.result, JSON.stringify(legacy));
	const read = await store.load("c-1a2b3c4d5e6f");
	assertEq(read?.answers.get("claude"), "legacy answer", "a schema-2 receipt still loads");
});

test("policy: a pi unavailable run leaves pi unservable", () => {
	const setup = effortSetup();
	setup.policy.engage(setup.ctx as never, "c-exp");
	const run = { ...piRun(false), status: "unavailable" as const, error: "no pi model resolves" };
	setup.policy.settle("c-exp", { ...consultDetails("c-exp", [run], false), schema: 3 }, new Map());
	assert(setup.policy.unservable().has("pi"), "an unavailable pi run is recorded as unservable");
});

test("policy: a verified pi approval satisfies the closing consultation", () => {
	const setup = effortSetup();
	setup.policy.engage(setup.ctx as never, "c-ok");
	setup.policy.settle(
		"c-ok",
		{ ...consultDetails("c-ok", [piRun(true)], true), schema: 3 },
		new Map([["pi", "The reasoning.\n\nConvention audit: compliant - checked.\nConsultant verdict: approved - sound."]]),
	);
	const approved = (setup.policy as unknown as { approved: Set<string> }).approved;
	assert(approved.has("c-ok"), "a real approved verdict from the pi answer settles the cycle");
});

test("policy: a read-verified pi design needs a linked audit", async () => {
	const setup = effortSetup();
	setup.policy.engage(setup.ctx as never, "c-fd1");
	setup.policy.settle(
		"c-fd1",
		{ ...consultDetails("c-fd1", [piRun(true)], true, { role: "design" }), schema: 3 },
		new Map([["pi", "The plan."]]),
	);
	await setup.host.run("Consultation cycle: complete - c-fd1 verified.");
	assertIncludes(setup.policy.describe(), "consultation cycle: open", "a pi plan still owes its audit");

	setup.policy.engage(setup.ctx as never, "c-fd2");
	setup.policy.settle(
		"c-fd2",
		{
			...consultDetails("c-fd2", [piRun(true)], true, {
				continuedFrom: "c-fd1",
				designPlanId: "c-fd1",
			}),
			schema: 3,
		},
		new Map([["pi", "Convention audit: compliant - checked.\nConsultant verdict: approved - sound."]]),
	);
	await setup.host.run("Consultation cycle: complete - c-fd2 verified.");
	assertIncludes(setup.policy.describe(), "consultation cycle: closed", "a read-verified audit closes the plan");
});

test("record store: a legacy fallback receipt normalizes to pi and cannot approve", async () => {
	const artifacts = new ArtifactStore(join(scratchDir(), `fb3-${Math.random().toString(16).slice(2)}`));
	const store = new ConsultRecordStore(artifacts);
	const consultId = "c-fbd1e2f3a4b5";
	const paths = await artifacts.prepare("s", consultId);
	const conversation = join(scratchDir(), `legacy-conv-${Math.random().toString(16).slice(2)}.json`);
	await artifacts.write(paths.answer("fallback"), "Convention audit: compliant - checked.\nConsultant verdict: approved - sound.");
	await artifacts.write(paths.result, JSON.stringify({
		schema: 3,
		consultId,
		phase: "complete",
		ok: true,
		cwd: ".",
		briefPath: paths.brief,
		runs: [{
			consultant: "fallback",
			fallback: {
				fallbackFor: ["claude"],
				selectedProvider: "one",
				selectedModel: "fast",
				provider: "one",
				model: "fast",
				servedBy: ["one/fast"],
				conversationPath: conversation,
			},
			status: "ok",
			answerPath: paths.answer("fallback"),
			answerBytes: 60,
			truncated: false,
			partial: false,
			durationMs: 1,
			exitCode: null,
			warnings: [],
		}],
	}));
	const loaded = await store.load(consultId);
	const run = loaded?.details.runs[0];
	assertEq(run?.consultant, "pi", "the legacy run reads as the pi consultant");
	assertEq(run?.status, "unavailable", "an unverified legacy run reads as unavailable");
	assertEq(run?.errorCode, "native_unverified", "the refusal is typed for the new boundary");
	assertEq(run?.sessionId, conversation, "the saved transcript becomes the resumable session");
	assertEq(JSON.stringify(run?.native?.replaced), JSON.stringify(["claude"]), "the replaced CLIs survive");
	assertEq(loaded?.details.ok, false, "the receipt no longer counts as a success");
	const setup = effortSetup();
	setup.policy.engage(setup.ctx as never, consultId);
	setup.policy.settle(consultId, loaded!.details, loaded!.answers);
	const approved = (setup.policy as unknown as { approved: Set<string> }).approved;
	assert(!approved.has(consultId), "a legacy approval never closes the cycle");
});

test("record store: what saveRun and saveResult write is what reads back", async () => {
	const artifacts = new ArtifactStore(join(scratchDir(), `fb-rt-${Math.random().toString(16).slice(2)}`));
	const store = new ConsultRecordStore(artifacts);
	const consultId = "c-fbe1a2b3c4d5";
	const paths = await artifacts.prepare("s", consultId);
	const invocation = {
		consultId,
		sessionId: "s",
		cwd: ".",
		paths,
		targets: ["pi"],
		continuedFrom: undefined,
		role: "design",
		designPlanId: "c-planparent",
		state: "done",
		startedAt: 1,
		providerSessions: {},
	};
	await store.saveRun(invocation as never);
	const manifest = JSON.parse(readFileSync(paths.run, "utf8"));
	assertEq(manifest.role, "design", "the manifest records the role");
	assertEq(manifest.designPlanId, "c-planparent", "the manifest records the design lineage");
	const base = piRun(true, 0.02);
	const saved = await store.saveResult(
		invocation as never,
		[
			{
				...base,
				answer: "the native answer",
				sessionId: paths.conversation("pi"),
			} as never,
		],
	);
	const loaded = await store.load(consultId);
	assert(loaded !== undefined, "the receipt loads");
	const rewrite = (value: ConsultDetails) =>
		JSON.stringify({ ...value, runs: value.runs.map((run) => ({ ...run })) });
	assertEq(rewrite(loaded!.details), rewrite(saved.details), "the returned and reloaded receipts agree");
	assertEq(
		JSON.stringify(loaded!.details.runs[0].native?.verification?.paths),
		JSON.stringify(saved.details.runs[0].native?.verification?.paths),
		"the evidence survives the round trip",
	);
	assertEq(loaded!.answers.get("pi"), "the native answer", "the answer survives the round trip");
	assertEq(loaded!.details.role, "design", "the role survives the round trip");
	assertEq(loaded!.details.designPlanId, "c-planparent", "the design lineage survives the round trip");
});

test("record store: a schema-2 pi receipt is downgraded, not trusted", async () => {
	const artifacts = new ArtifactStore(join(scratchDir(), `fb-s2-${Math.random().toString(16).slice(2)}`));
	const store = new ConsultRecordStore(artifacts);
	const consultId = "c-fbf1a2b3c4d5";
	const paths = await artifacts.prepare("s", consultId);
	await artifacts.write(paths.answer("pi"), "Native answer: approved.");
	await artifacts.write(paths.result, JSON.stringify({
		schema: 2,
		consultId,
		phase: "complete",
		ok: true,
		cwd: ".",
		briefPath: paths.brief,
		runs: [piRun(true)],
	}));
	const loaded = await store.load(consultId);
	assertEq(loaded?.details.schema, 2, "the legacy schema is preserved");
	const run = loaded?.details.runs[0];
	assertEq(run?.native?.verification, undefined, "no evidence is claimed on its behalf");
	assertEq(run?.status, "unavailable", "the unverified run is not a verdict");
	assertEq(loaded?.details.ok, false, "the receipt cannot claim success");
});

test("record store: a stale success flag on an unverified receipt is cleared", async () => {
	const artifacts = new ArtifactStore(join(scratchDir(), `fb-stale-${Math.random().toString(16).slice(2)}`));
	const store = new ConsultRecordStore(artifacts);
	const consultId = "c-fbadb33fcafe";
	const paths = await artifacts.prepare("s", consultId);
	const base = piRun(true);
	await artifacts.write(paths.result, JSON.stringify({
		schema: 3,
		consultId,
		phase: "complete",
		ok: true,
		cwd: ".",
		briefPath: paths.brief,
		runs: [{
			...base,
			status: "unavailable",
			partial: false,
			native: { ...base.native!, verification: undefined },
		}],
	}));
	const loaded = await store.load(consultId);
	assertEq(loaded?.details.ok, false, "a receipt with no usable run is not successful");
});
