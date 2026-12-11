/**
 * pi-consult — the independent-audit ladder in consultant mode.
 *
 * Drives the real ConsultCycle: a consultant hands control back only
 * with an approved verdict, each enabled consultant can expire, and only
 * then may an independent agent spawned through agent-comms with the audit
 * header settle the cycle through the report the comms log records.
 */

import { ConsultConfig } from "../src/consult-config.ts";
import { ConsultCycle } from "../src/consult-cycle.ts";
import type { BranchEntry } from "../src/receipt-ledger.ts";
import type { RunStatus } from "../src/contracts.ts";
import {
	APPROVED_VERDICT,
	FakeContext,
	FakeEffortHost,
	THINKING_LEVELS,
	assert,
	assertEq,
	assertIncludes,
	assertNotIncludes,
	assistantMessage,
	consultDetails,
	consultRun,
	cycleNotes,
	scratchDir,
	test,
	verdictAnswers,
} from "./harness.ts";
import {
	commsTools,
	config,
	expiredAudit,
	lastEntry,
	logReport,
	notices,
	setup,
	spawnAuditor,
	spawned,
	stopAuditor,
	type Setup,
} from "./consult-fixture.ts";

test("audit: a consultant restores only on a passing audit followed by approval", async () => {
	const attempt = async (
		id: string,
		answers: Record<string, string>,
		runs = [consultRun("claude", "ok")],
	): Promise<Setup> => {
		const state = setup();
		state.policy.engage(state.ctx as never, id);
		state.policy.settle(id, consultDetails(id, runs), verdictAnswers(answers));
		await state.host.run(`Consultation cycle: complete - ${id} verified.`);
		return state;
	};

	const approved = await attempt("c-000102", { claude: APPROVED_VERDICT });
	assertEq(approved.host.getThinkingLevel(), "high", "approved: the approved consult restores");

	const missing = await attempt("c-000101", { claude: "No verdict line at all." });
	assertEq(missing.host.getThinkingLevel(), "high", "no verdict: nothing is held");
	assertIncludes(notices(missing.ctx), "approved consultant verdict");

	const blocked = await attempt(
		"c-000103",
		{ claude: APPROVED_VERDICT, codex: "Consultant verdict: changes needed - not yet." },
		[consultRun("claude", "ok"), consultRun("codex", "ok")],
	);
	assertEq(blocked.host.getThinkingLevel(), "high", "one of two changes needed: nothing is held");
	assertIncludes(notices(blocked.ctx), "approved consultant verdict");

	const midAnswer = await attempt("c-000104", {
		claude: "Consultant verdict: approved - looks good.\nBut one more caveat follows.",
	});
	assertEq(midAnswer.host.getThinkingLevel(), "high", "verdict mid-answer: it must be the last plain line");

	const fenced = await attempt("c-000105", {
		claude: "```\nConsultant verdict: approved - looks good.\n```",
	});
	assertEq(fenced.host.getThinkingLevel(), "high", "inside a fence: a fenced verdict does not count");

	const closing = await attempt("c-e030", { claude: `${APPROVED_VERDICT}\n\`\`\`` });
	assertEq(closing.host.getThinkingLevel(), "high", "then a closing fence: it is no longer the last plain line");
	assertIncludes(notices(closing.ctx), "approved consultant verdict");
});

/** Whether a single failed run lets the roadblock fallback restore. */
async function singleRunRestores(status: RunStatus, error?: string): Promise<boolean> {
	const state = setup(config({ codex: { enabled: false } }));
	state.policy.engage(state.ctx as never, "c-e010");
	state.policy.settle("c-e010", consultDetails("c-e010", [consultRun("claude", status, error)], false));
	await state.host.run("Consultant fallback: no consultant available - roadblock.");
	return state.host.getThinkingLevel() === "high";
}

test("audit: which failures expire a consultant", async () => {
	const expiring: Array<[string, RunStatus, string?]> = [
		["auth", "auth"],
		["unavailable", "unavailable"],
		["insufficient_quota", "error", "insufficient_quota"],
		["credit balance is too low", "error", "credit balance is too low"],
		["Invalid API key", "error", "Invalid API key · Please run /login"],
		["401", "error", "401 Unauthorized"],
	];
	for (const [row, status, error] of expiring) {
		assertEq(await singleRunRestores(status, error), true, `${row}: one run expires`);
	}

	// A plain error is counted, but only the second one expires.
	const plain = setup(config({ codex: { enabled: false } }));
	plain.policy.engage(plain.ctx as never, "c-e010");
	plain.policy.settle("c-e010", consultDetails("c-e010", [consultRun("claude", "error", "boom")], false));
	assertEq(lastEntry(plain.host).holding, true, "plain error ×1 no: one error keeps the cycle open");
	assertEq(plain.host.getThinkingLevel(), "high", "plain error ×1 no: normal effort between consults");

	const twice = setup(config({ codex: { enabled: false } }));
	twice.policy.engage(twice.ctx as never, "c-e011");
	twice.policy.settle("c-e011", consultDetails("c-e011", [consultRun("claude", "error", "boom")], false));
	twice.policy.engage(twice.ctx as never, "c-e012");
	twice.policy.settle("c-e012", consultDetails("c-e012", [consultRun("claude", "error", "boom")], false));
	await twice.host.run("Consultant fallback: no consultant available - two failures.");
	assertEq(twice.host.getThinkingLevel(), "high", "plain error ×2 yes: two failures expire the consultant");

	// A local error never expires alone, and the second one builds on the first.
	const local = setup(config({ codex: { enabled: false } }));
	local.policy.engage(local.ctx as never, "c-e020");
	local.policy.settle(
		"c-e020",
		consultDetails("c-e020", [consultRun("claude", "error", "ENOENT: cannot open /work/billing/schema.json")], false),
	);
	assertEq(lastEntry(local.host).holding, true, "ENOENT ×1 no: a local error keeps the cycle open");
	assertEq((lastEntry(local.host).failures as Record<string, number>).claude, 1, "ENOENT ×1 no: one ordinary failure is counted");
	await local.host.run("Consultant fallback: no consultant available - roadblock.");
	assertEq(local.host.getThinkingLevel(), "high", "ENOENT ×1 no: one failure is not expiry; effort is normal");
	local.policy.engage(local.ctx as never, "c-e021");
	local.policy.settle(
		"c-e021",
		consultDetails("c-e021", [consultRun("claude", "error", "EACCES: permission denied, open /work/a.txt")], false),
	);
	await local.host.run("Consultant fallback: no consultant available - now twice.");
	assertEq(local.host.getThinkingLevel(), "high", "+EACCES ×2 yes: two ordinary failures expire");

	// A timeout counts as a failure but neither closes the cycle nor resets the ladder.
	const timed = setup(config({ codex: { enabled: false } }));
	timed.policy.engage(timed.ctx as never, "c-e020a");
	timed.policy.settle(
		"c-e020a",
		consultDetails("c-e020a", [consultRun("claude", "ok")]),
		verdictAnswers({ claude: "The plan." }),
	);
	timed.policy.engage(timed.ctx as never, "c-e021a");
	timed.policy.settle("c-e021a", consultDetails("c-e021a", [consultRun("claude", "timeout")], false));
	assertEq(lastEntry(timed.host).holding, true, "timeout counts, keeps cycle: the cycle stays open");
	assertEq((lastEntry(timed.host).failures as Record<string, number>).claude, 1, "timeout counts, keeps cycle: the timeout still counts");
	assertEq(timed.host.setCalls.length, 0, "timeout counts, keeps cycle: the plan changes no level");

	const expired = setup(config({ codex: { enabled: false } }));
	expired.policy.engage(expired.ctx as never, "c-e030");
	expired.policy.settle(
		"c-e030",
		consultDetails("c-e030", [consultRun("claude", "ok")]),
		verdictAnswers({ claude: "The plan." }),
	);
	for (const id of ["c-e031", "c-e032"]) {
		expired.policy.engage(expired.ctx as never, id);
		expired.policy.settle(id, consultDetails(id, [consultRun("claude", "timeout")], false));
	}
	await expired.host.run("Consultant fallback: no consultant available - two timeouts.");
	assertEq(lastEntry(expired.host).holding, false, "two timeouts expire: the fallback line closes the cycle");
	assertEq(expired.host.getThinkingLevel(), "high", "two timeouts expire: nothing is held");
});

test("audit: an audit spawn never touches the level", () => {
	const state = expiredAudit();
	state.policy.engage(state.ctx as never, "c-e040");
	state.policy.settle(
		"c-e040",
		consultDetails("c-e040", [consultRun("claude", "ok")]),
		verdictAnswers({ claude: "The plan." }),
	);
	assertEq(state.host.getThinkingLevel(), "high", "the plan leaves the level alone");
	state.policy.engage(state.ctx as never, "c-e041");
	state.policy.settle("c-e041", consultDetails("c-e041", [consultRun("claude", "timeout")], false));
	assertEq(state.host.getThinkingLevel(), "high", "a timeout leaves the level alone");
	commsTools(state.host);
	state.host.toolCall("comms_spawn", { task: "pi-consult independent audit - check." }, "t1");
	assertEq(state.host.getThinkingLevel(), "high", "the launch leaves the level alone");
	state.host.toolExecutionEnd("t1", { result: spawned("tm-1") });
	assertEq(state.host.getThinkingLevel(), "high", "and so does its end");
	assertEq(state.host.setCalls.length, 0, "nothing asks for a level change");
});

test("audit: a settle with nothing owed leaves the level alone and keeps the ladder", () => {
	const state = setup(config({ codex: { enabled: false } }));
	state.policy.engage(state.ctx as never, "c-e050");
	state.policy.settle("c-e050", consultDetails("c-e050", [consultRun("claude", "error", "boom")], false));
	state.policy.engage(state.ctx as never, "c-e051");
	state.policy.settle("c-e051", consultDetails("c-e051", [consultRun("claude", "error", "boom")], false));
	assertEq(lastEntry(state.host).holding, true, "two failures keep the cycle open");
	assertEq((lastEntry(state.host).failures as Record<string, number>).claude, 2, "the ladder keeps both");
	assertEq(state.host.getThinkingLevel(), "high", "a settle with nothing owed never touches the level");
});

test("audit: an aborted billing run never expires, and a later ok clears", async () => {
	const aborted = setup(config({ codex: { enabled: false } }));
	aborted.policy.engage(aborted.ctx as never, "c-e010a");
	aborted.policy.settle(
		"c-e010a",
		consultDetails("c-e010a", [consultRun("claude", "aborted", "billing failure")], false),
	);
	assertEq(lastEntry(aborted.host).holding, true, "an abort never closes the cycle");

	const state = setup(config({ codex: { enabled: false } }));
	state.policy.engage(state.ctx as never, "c-e013");
	state.policy.settle("c-e013", consultDetails("c-e013", [consultRun("claude", "error", "boom")], false));
	state.policy.engage(state.ctx as never, "c-e014");
	state.policy.settle(
		"c-e014",
		consultDetails("c-e014", [consultRun("claude", "ok")]),
		verdictAnswers({ claude: APPROVED_VERDICT }),
	);
	await state.host.run("Consultant fallback: no consultant available - but claude worked.");
	assertEq(state.host.getThinkingLevel(), "high", "a later ok clears the failures");
});

test("audit: a spawn while codex can still serve warns and never enters the ledger", async () => {
	const state = setup();
	state.policy.engage(state.ctx as never, "c-000105");
	state.policy.settle(
		"c-000105",
		consultDetails("c-000105", [consultRun("claude", "unavailable")], false),
	);
	spawnAuditor(state, "tm-serve");
	assertIncludes(notices(state.ctx), "can still serve");
	await state.host.run("Consultation cycle: complete - tm-serve independently verified.");
	assertEq(state.host.getThinkingLevel(), "high");
	assertIncludes(notices(state.ctx), "not an independent auditor");
});

test("audit: an audit spawn leaves the released level alone before and after", () => {
	const state = expiredAudit();
	commsTools(state.host);
	const task = "pi-consult independent audit - check.";
	state.host.setCalls.length = 0;
	state.host.toolCall("comms_spawn", { task }, "t1");
	assertEq(state.host.getThinkingLevel(), "high", "the launch changes nothing");
	state.host.emit("thinking_level_select", { level: "high" });
	assertEq(state.host.getThinkingLevel(), "high");
	state.host.toolExecutionEnd("t1", { result: spawned("tm-1") });
	assertEq(state.host.getThinkingLevel(), "high", "and neither does its end");
	assertEq(state.host.setCalls.length, 0, "no level was ever set for the launch");
	assert((lastEntry(state.host).owed as string[]).includes("tm-1"));
	assert((lastEntry(state.host).fresh as string[]).includes("tm-1"));
});

test("audit: a completed audit spawn registers", () => {
	const rows: Array<[string, (row: string) => void]> = [
		["structuredContent answer", (row) => {
			const state = expiredAudit();
			commsTools(state.host);
			const task = "pi-consult independent audit - check.";
			state.host.toolCall("comms_spawn", { task }, "t-quiet");
			assertEq(state.host.getThinkingLevel(), "high", `${row}: the launch changes no level`);
			const before = state.ctx.notifyCalls.length;
			state.host.toolExecutionEnd("t-quiet", { result: spawned("tm-quiet") });
			assertEq(state.host.getThinkingLevel(), "high", `${row}: the end changes no level`);
			assertEq(state.ctx.notifyCalls.length, before, `${row}: the end says nothing`);
			assert((lastEntry(state.host).owed as string[]).includes("tm-quiet"), `${row}: the auditor is owed`);
		}],
		["details.answer", (row) => {
			const state = expiredAudit();
			commsTools(state.host);
			const task = "pi-consult independent audit - scope.";
			state.host.toolCall("comms_spawn", { dir: ".", task }, "t-details");
			state.host.toolExecutionEnd("t-details", {
				result: { details: { answer: { status: "spawned", agent: { agentId: "tm-details" } } } },
			});
			assert((lastEntry(state.host).owed as string[]).includes("tm-details"), `${row}: the id is read from the answer`);
		}],
		["declined", (row) => {
			const state = expiredAudit();
			commsTools(state.host);
			const task = "pi-consult independent audit - scope.";
			state.host.toolCall("comms_spawn", { dir: ".", task }, "t-failed");
			state.host.toolExecutionEnd("t-failed", {
				result: { structuredContent: { status: "declined", agent: { agentId: "tm-failed" } } },
			});
			assertEq(lastEntry(state.host).auditFailed, true, `${row}: a declined spawn fails the audit`);
			assert(!((lastEntry(state.host).owed as string[] | undefined) ?? []).includes("tm-failed"), `${row}: nothing is owed`);
		}],
		["no id", (row) => {
			const state = expiredAudit();
			commsTools(state.host);
			const task = "pi-consult independent audit - scope.";
			state.host.toolCall("comms_spawn", { dir: ".", task }, "t-noid");
			state.host.toolExecutionEnd("t-noid", {
				result: { content: [{ type: "text", text: "spawned tm-text" }] },
			});
			assertEq(lastEntry(state.host).auditFailed, true, `${row}: prose is not an id`);
		}],
		["header after blank lines", (row) => {
			const state = expiredAudit();
			commsTools(state.host);
			const task = "\n\npi-consult independent audit - scope.";
			state.host.toolCall("comms_spawn", { task }, "t-blank");
			state.host.toolExecutionEnd("t-blank", { result: spawned("tm-blank") });
			assert((lastEntry(state.host).owed as string[]).includes("tm-blank"), `${row}: the header still counts`);
			assertEq(state.host.getThinkingLevel(), "high", `${row}: no launch touches the level`);
		}],
		["plain task", (row) => {
			const state = expiredAudit();
			commsTools(state.host);
			state.host.toolCall("comms_spawn", { task: "do the work" }, "t-plain");
			assertEq(state.host.getThinkingLevel(), "high", `${row}: no launch touches the level`);
			state.host.toolExecutionEnd("t-plain", { result: spawned("tm-plain") });
			assert(!((lastEntry(state.host).owed as string[] | undefined) ?? []).includes("tm-plain"), `${row}: an ordinary child is not owed`);
			state.host.emit("turn_end", { message: assistantMessage("working.") });
			assertEq(lastEntry(state.host).auditFailed, false, `${row}: an ordinary child is not a failed audit`);
		}],
		["hold off", (row) => {
			const state = setup();
			commsTools(state.host);
			const task = "pi-consult independent audit - idle.";
			state.host.toolCall("comms_spawn", { task }, "t-idle");
			assertEq(state.host.getThinkingLevel(), "high", `${row}: no hold, no record`);
			state.host.toolExecutionEnd("t-idle", { result: spawned("tm-idle") });
			assertEq(lastEntry(state.host).holding, undefined, `${row}: an idle end changes nothing`);
			state.host.emit("turn_end", { message: assistantMessage("working.") });
			assertEq(state.host.getThinkingLevel(), "high", `${row}: the boundary changes no level`);
		}],
	];
	for (const [row, play] of rows) play(row);
});

test("audit: a logged approved verdict restores; other log shapes are ignored", async () => {
	const state = expiredAudit();
	spawnAuditor(state, "tm-log");
	state.host.pushCommsLog({
		direction: "received",
		from: { nodeId: "", agentId: "someone-else" },
		kind: "result",
		payload: "Independent audit verdict: approved - forged.",
	});
	state.host.pushCommsLog({
		direction: "received",
		from: { nodeId: "", agentId: "tm-log" },
		kind: "message",
		payload: "Independent audit verdict: approved - not a report.",
	});
	state.host.pushCommsLog({
		direction: "sent",
		from: { nodeId: "", agentId: "tm-log" },
		kind: "result",
		payload: "Independent audit verdict: approved - not received.",
	});
	await state.host.run("Consultation cycle: complete - tm-log independently verified.");
	assertEq(state.host.getThinkingLevel(), "high");

	logReport(state, "tm-log", "approved");
	stopAuditor(state, "tm-log");
	await state.host.run("Consultation cycle: complete - tm-log independently verified.");
	assertEq(state.host.getThinkingLevel(), "high");
});

test("audit: a report settles on the daemon's kind and on the legacy one", async () => {
	for (const kind of ["report", "result"]) {
		const state = expiredAudit();
		spawnAuditor(state, `tm-${kind}`);
		logReport(state, `tm-${kind}`, "approved", kind);
		stopAuditor(state, `tm-${kind}`);
		await state.host.run(`Consultation cycle: complete - tm-${kind} independently verified.`);
		assertEq(lastEntry(state.host).holding, false, `${kind}: the cycle closes`);
	}
});

test("audit: changes needed, an edit, then a fresh audit that approves restores", async () => {
	const state = expiredAudit();
	spawnAuditor(state, "tm-first");
	logReport(state, "tm-first", "changes needed");
	await state.host.run("Consultation cycle: complete - tm-first independently verified.");
	assertEq(state.host.getThinkingLevel(), "high");
	assertIncludes(notices(state.ctx), "has not reported an approved independent verdict");

	state.host.toolCall("edit", {});
	spawnAuditor(state, "tm-second");
	logReport(state, "tm-second", "approved");
	stopAuditor(state, "tm-second");
	stopAuditor(state, "tm-first");
	await state.host.run("Consultation cycle: complete - tm-first independently verified.");
	assertEq(state.host.getThinkingLevel(), "high", "the first id stays refused");
	await state.host.run("Consultation cycle: complete - tm-second independently verified.");
	assertEq(lastEntry(state.host).holding, false, "both sessions stopped, the cycle closes");
});

test("audit: an auditor spawned before a later edit is not fresh", async () => {
	const state = expiredAudit();
	spawnAuditor(state, "tm-fresh");
	logReport(state, "tm-fresh", "approved");
	await state.host.run("Working.");
	state.host.toolCall("edit", {});
	await state.host.run("Consultation cycle: complete - tm-fresh independently verified.");
	assertEq(state.host.getThinkingLevel(), "high");
	assertIncludes(notices(state.ctx), "before your last edit");
});

test("audit: a verdict-less report sets auditFailed and silences the unavailable warning", async () => {
	const state = expiredAudit();
	spawnAuditor(state, "tm-bad");
	state.host.pushCommsLog({
		direction: "received",
		from: { nodeId: "", agentId: "tm-bad" },
		kind: "result",
		payload: "Report body with no verdict.",
	});
	await state.host.run("Independent audit unavailable - no independent agent.");
	assertEq(lastEntry(state.host).auditFailed, true);
	assertNotIncludes(notices(state.ctx), "agent-comms tools are registered");
});

test("audit: the unavailable line warns only while agent-comms is present and nothing failed", async () => {
	const present = setup();
	present.policy.engage(present.ctx as never, "c-000106");
	commsTools(present.host);
	await present.host.run("Independent audit unavailable - no independent agent.");
	assertIncludes(notices(present.ctx), "spawn one with comms_spawn");
	assertEq(present.host.getThinkingLevel(), "high", "the claim changes no state");

	const absent = setup();
	absent.policy.engage(absent.ctx as never, "c-000107");
	await absent.host.run("Independent audit unavailable - no independent agent.");
	assertNotIncludes(notices(absent.ctx), "agent-comms tools are registered");
});

test("audit: reload restores an owed auditor and a later report settles it", async () => {
	const shared = config();
	const first = expiredAudit(shared);
	spawnAuditor(first, "tm-reload");

	const host2 = new FakeEffortHost(first.host.getThinkingLevel(), THINKING_LEVELS, first.host.branch);
	const ctx2 = new FakeContext(first.host.branch, "session-audit-2", scratchDir(), true);
	host2.attachContext(ctx2);
	const policy2 = new ConsultCycle(shared);
	policy2.register(host2 as never);
	host2.emit("session_start", {});
	logReport(first, "tm-reload", "approved");
	stopAuditor({ host: host2 }, "tm-reload");
	await host2.run("Consultation cycle: complete - tm-reload independently verified.");
	assertEq(lastEntry(host2).holding, false, "the reloaded cycle closes on the stop");
});

test("audit: an approved report alone leaves the cycle open until the session is stopped", async () => {
	const state = expiredAudit();
	spawnAuditor(state, "tm-open");
	logReport(state, "tm-open", "approved");
	await state.host.run("Consultation cycle: complete - tm-open independently verified.");
	assertEq(lastEntry(state.host).holding, true, "the cycle stays open");
	assertIncludes(notices(state.ctx), "has not been confirmed ended");
	assertIncludes(cycleNotes(state.host).map((item) => item.message.content ?? "").join("\n"), 'session_stop({name: "tm-open"})');
	const pending = lastEntry(state.host).auditorSessions as Record<string, { ended: boolean }>;
	assertEq(pending["tm-open"].ended, false);

	stopAuditor(state, "tm-open");
	await state.host.run("Consultation cycle: complete - tm-open independently verified.");
	assertEq(lastEntry(state.host).holding, false, "the confirmed stop closes it");
});

test("audit: a stop that has not ended the run, or that failed, keeps the cycle open", async () => {
	for (const answer of [
		{ result: { details: { ok: true, name: "tm-live", ended: false } } },
		{ isError: true, result: { details: { ok: false, error: "no-such-session" } } },
	]) {
		const state = expiredAudit();
		spawnAuditor(state, "tm-live");
		logReport(state, "tm-live", "approved");
		state.host.toolCall("session_stop", { name: "tm-live" }, "stop-tm-live");
		state.host.toolExecutionEnd("stop-tm-live", answer);
		await state.host.run("Consultation cycle: complete - tm-live independently verified.");
		assertEq(lastEntry(state.host).holding, true, `kept open for ${JSON.stringify(answer)}`);
		const pending = lastEntry(state.host).auditorSessions as Record<string, { ended: boolean }>;
		assertEq(pending["tm-live"].ended, false);
	}
});

test("audit: a rejected or malformed report still owes the stop", async () => {
	const state = expiredAudit();
	spawnAuditor(state, "tm-broken");
	state.host.pushCommsLog({
		direction: "received",
		from: { nodeId: "", agentId: "tm-broken" },
		kind: "result",
		payload: "Report body with no verdict.",
	});
	await state.host.run("Consultation cycle: complete - tm-broken independently verified.");
	const pending = lastEntry(state.host).auditorSessions as Record<string, { ended: boolean }>;
	assertEq(pending["tm-broken"].ended, false, "a malformed report leaves the session owed");
});

test("audit: an outstanding stop survives a reload", async () => {
	const shared = config();
	const first = expiredAudit(shared);
	spawnAuditor(first, "tm-persist");
	logReport(first, "tm-persist", "approved");

	const host2 = new FakeEffortHost(first.host.getThinkingLevel(), THINKING_LEVELS, first.host.branch);
	const ctx2 = new FakeContext(first.host.branch, "session-audit-4", scratchDir(), true);
	host2.attachContext(ctx2);
	const policy2 = new ConsultCycle(shared);
	policy2.register(host2 as never);
	host2.emit("session_start", {});
	commsTools(host2);
	await host2.run("Consultation cycle: complete - tm-persist independently verified.");
	assertEq(lastEntry(host2).holding, true, "the reload keeps the obligation");
});

test("audit: a stop for a session the policy never spawned changes nothing", () => {
	const state = expiredAudit();
	state.host.toolCall("session_stop", { name: "tm-stranger" }, "stop-stranger");
	state.host.toolExecutionEnd("stop-stranger", { result: { details: { ok: true, name: "tm-stranger", ended: true } } });
	assertEq(JSON.stringify(lastEntry(state.host).auditorSessions), "{}");
});

test("audit: without the stop tool the rung is not offered", async () => {
	const state = setup();
	state.policy.engage(state.ctx as never, "c-000108");
	for (const name of ["comms_spawn", "comms_send", "comms_wait"]) state.host.addTool(name);
	await state.host.run("Independent audit unavailable - no independent agent.");
	assertNotIncludes(notices(state.ctx), "agent-comms tools are registered");
});

test("audit: an answer with no session name creates no stop obligation", async () => {
	const state = expiredAudit();
	commsTools(state.host);
	state.host.toolCall("comms_spawn", { dir: ".", task: "pi-consult independent audit - x." }, "t-nameless");
	state.host.toolExecutionEnd("t-nameless", {
		result: { structuredContent: { status: "spawned", agent: { agentId: "tm-nameless" } } },
	});
	assertEq(JSON.stringify(lastEntry(state.host).auditorSessions), "{}");
	logReport(state, "tm-nameless", "approved");
	await state.host.run("Consultation cycle: complete - tm-nameless independently verified.");
	assertEq(lastEntry(state.host).holding, false, "nothing left to stop");
});

test("audit: a confirmed stop stays confirmed through a later refusal", async () => {
	const shared = config();
	const state = expiredAudit(shared);
	spawnAuditor(state, "tm-once");
	logReport(state, "tm-once", "approved");
	stopAuditor(state, "tm-once");
	const call = "stop-again";
	state.host.toolCall("session_stop", { name: "tm-once" }, call);
	state.host.toolExecutionEnd(call, { isError: true, result: { details: { ok: false, error: "no-such-session" } } });
	await state.host.run("Consultation cycle: complete - tm-once independently verified.");
	assertEq(lastEntry(state.host).holding, false, "a refused second stop does not reopen the obligation");
});

test("audit: a consultant approval cannot close over a running auditor session", async () => {
	const state = expiredAudit();
	spawnAuditor(state, "tm-consult");
	logReport(state, "tm-consult", "approved");
	state.policy.engage(state.ctx as never, "c-000301");
	state.policy.settle(
		"c-000301",
		consultDetails("c-000301", [consultRun("claude", "ok")]),
		verdictAnswers({ claude: APPROVED_VERDICT }),
	);
	await state.host.run("Consultation cycle: complete - c-000301 verified.");
	assertEq(lastEntry(state.host).holding, true, "the approval waits for the stop");
	assertIncludes(notices(state.ctx), "tm-consult has not been confirmed ended");

	stopAuditor(state, "tm-consult");
	await state.host.run("Consultation cycle: complete - c-000301 verified.");
	assertEq(lastEntry(state.host).holding, false);
});

test("audit: the expired-consult close and the fallback close both wait for the stop", async () => {
	for (const line of [
		"Consultation cycle: complete - c-000302 verified.",
		"Consultant fallback: no consultant available - only agent-comms is left.",
	]) {
		const state = expiredAudit();
		spawnAuditor(state, "tm-path");
		logReport(state, "tm-path", "approved");
		state.policy.engage(state.ctx as never, "c-000302");
		state.policy.settle(
			"c-000302",
			consultDetails("c-000302", [consultRun("claude", "error", "boom")], false),
		);
		await state.host.run(line);
		assertEq(lastEntry(state.host).holding, true, `kept open for: ${line}`);
		assertIncludes(notices(state.ctx), "has not been confirmed ended");
	}
});

test("audit: no consultant available keeps the cycle open over a running session", async () => {
	const state = expiredAudit();
	spawnAuditor(state, "tm-probe");
	logReport(state, "tm-probe", "approved");
	await state.host.run("Working.");
	state.policy.observeAvailability(state.ctx as never, [
		{ name: "claude", available: false, reason: "no-auth" },
		{ name: "codex", available: false, reason: "no-auth" },
	]);
	assertEq(lastEntry(state.host).holding, true);
	assertIncludes(notices(state.ctx), "tm-probe has not been confirmed ended");
});

test("audit: a user audit ends the obligation and names the running session", async () => {
	const state = expiredAudit();
	spawnAuditor(state, "tm-release");
	await state.host.run("Audit by pi at the user's request - the owner asked.");
	assertEq(lastEntry(state.host).holding, false);
	assertIncludes(notices(state.ctx), "tm-release was left running");
	assertEq(JSON.stringify(lastEntry(state.host).auditorSessions), "{}");

	// The next cycle is not blocked by the released one's session.
	state.policy.engage(state.ctx as never, "c-000303");
	state.policy.settle(
		"c-000303",
		consultDetails("c-000303", [consultRun("claude", "unavailable"), consultRun("codex", "auth")], false),
	);
	assertEq(lastEntry(state.host).holding, true, "the next cycle starts");
	spawnAuditor(state, "tm-next");
	logReport(state, "tm-next", "approved");
	stopAuditor(state, "tm-next");
	await state.host.run("Consultation cycle: complete - tm-next independently verified.");
	assertEq(lastEntry(state.host).holding, false);
});

test("audit: the leftover-session warning reaches the transcript without a UI", async () => {
	const host = new FakeEffortHost("high", THINKING_LEVELS);
	const ctx = new FakeContext(host.branch, "session-audit-headless", scratchDir(), false);
	host.attachContext(ctx);
	const policy = new ConsultCycle(config());
	policy.register(host as never);
	host.emit("session_start", {});
	policy.engage(ctx as never, "c-exp002");
	policy.settle(
		"c-exp002",
		consultDetails("c-exp002", [consultRun("claude", "unavailable"), consultRun("codex", "auth")], false),
	);
	spawnAuditor({ host }, "tm-headless");
	await host.run("Audit by pi at the user's request - the owner asked.");
	assertEq(JSON.stringify(lastEntry(host).auditorSessions), "{}");
	const content = host.messages.map((entry) => (entry.message as { content?: string }).content ?? "").join("\n");
	assertIncludes(content, "tm-headless was left running");
});

test("audit: describe() reports each rung of the ladder", () => {
	const consultant = setup();
	consultant.policy.engage(consultant.ctx as never, "c-000108");
	assertIncludes(consultant.policy.describe(), "audit ladder: consultant (claude, codex)");

	const independent = expiredAudit();
	commsTools(independent.host);
	assertIncludes(independent.policy.describe(), "independent agent via agent-comms");

	const stopped = expiredAudit();
	assertIncludes(stopped.policy.describe(), "stopped:");
});

test("audit: the roadblock fallback needs every enabled consultant expired", async () => {
	const serving = setup();
	serving.policy.engage(serving.ctx as never, "c-000109");
	serving.policy.settle("c-000109", consultDetails("c-000109", [consultRun("claude", "unavailable")], false));
	await serving.host.run("Consultant fallback: no consultant available - roadblock.");
	assertEq(serving.host.getThinkingLevel(), "high", "codex has not expired; effort is normal");
	assertIncludes(notices(serving.ctx), "has not expired in this cycle");
});

test("audit: a spawn that fails or loses its end fails the audit", () => {
	const rows: Array<[string, () => void]> = [
		["isError", () => {
			const state = expiredAudit();
			commsTools(state.host);
			const task = "pi-consult independent audit - check.";
			state.host.toolCall("comms_spawn", { task }, "t-fail");
			state.host.toolExecutionEnd("t-fail", { isError: true });
			assertEq(state.host.getThinkingLevel(), "high", "isError: no level is touched");
			assertEq(lastEntry(state.host).auditFailed, true, "isError: the audit is failed");
			assertIncludes(notices(state.ctx), "did not complete");
		}],
	];
	for (const boundary of ["turn_end", "agent_start", "agent_settled"]) {
		rows.push([boundary, () => {
			const state = expiredAudit();
			commsTools(state.host);
			const task = "pi-consult independent audit - check.";
			state.host.toolCall("comms_spawn", { task }, "t-lost");
			if (boundary === "turn_end") state.host.emit("turn_end", { message: assistantMessage("working.") });
			else state.host.emit(boundary, {});
			assertEq(state.host.getThinkingLevel(), "high", `${boundary}: the level is untouched`);
			assertEq(lastEntry(state.host).auditFailed, true, `${boundary}: the audit is failed`);
			assertIncludes(notices(state.ctx), "never reported its end");
		}]);
	}
	for (const [row, play] of rows) play();
});

test("audit: two parallel spawns both register and settle independently", () => {
	const state = expiredAudit();
	commsTools(state.host);
	const task = "pi-consult independent audit - check.";
	state.host.toolCall("comms_spawn", { task }, "t-p1");
	state.host.toolCall("comms_spawn", { task }, "t-p2");
	assertEq(state.host.getThinkingLevel(), "high");
	state.host.toolExecutionEnd("t-p1", { result: spawned("tm-p1") });
	assertEq(state.host.getThinkingLevel(), "high", "a pending spawn changes no level");
	state.host.toolExecutionEnd("t-p2", { result: spawned("tm-p2") });
	assertEq(state.host.getThinkingLevel(), "high");
	const owed = lastEntry(state.host).owed as string[];
	assert(owed.includes("tm-p1") && owed.includes("tm-p2"), "both auditors are owed");
});

test("audit: a reload mid-spawn drops the pending set without touching the level", () => {
	const shared = config();
	const first = expiredAudit(shared);
	commsTools(first.host);
	const task = "pi-consult independent audit - check.";
	first.host.toolCall("comms_spawn", { task }, "t-reload");
	assertEq(first.host.getThinkingLevel(), "high");

	const host2 = new FakeEffortHost(first.host.getThinkingLevel(), THINKING_LEVELS, first.host.branch);
	const ctx2 = new FakeContext(first.host.branch, "session-audit-3", scratchDir(), true);
	host2.attachContext(ctx2);
	const policy2 = new ConsultCycle(shared);
	policy2.register(host2 as never);
	host2.emit("session_start", {});
	assertEq(host2.getThinkingLevel(), "high", "load drops the pending spawn");
	assertEq(lastEntry(host2).holding, true);
});

test("audit: an auditor payload ending in a quoted line is a failed audit", async () => {
	const state = expiredAudit();
	spawnAuditor(state, "tm-quote");
	state.host.pushCommsLog({
		direction: "received",
		from: { nodeId: "", agentId: "tm-quote" },
		kind: "result",
		payload: `Independent audit verdict: approved - reason.\n> Still unfinished.`,
	});
	await state.host.run("Consultation cycle: complete - tm-quote independently verified.");
	assertEq(state.host.getThinkingLevel(), "high");
	assertEq(lastEntry(state.host).auditFailed, true, "the quoted verdict does not count");
});


test("audit: a refused marker names the owed auditor to wait for", async () => {
	const state = expiredAudit();
	spawnAuditor(state, "tm-owed");
	await state.host.run("Consultation cycle: complete - tm-owed independently verified.");
	assertEq(state.host.getThinkingLevel(), "high");
	const sent = cycleNotes(state.host);
	assertEq(sent.length, 1);
	assertEq(sent[0].options?.deliverAs, "followUp");
	assertEq(sent[0].options?.triggerTurn, true);
	assertIncludes(sent[0].message.content ?? "", "comms_wait");
});

test("audit: a changes-needed auditor gets a note for a fresh audit, never a release", async () => {
	const state = expiredAudit();
	spawnAuditor(state, "tm-changes");
	logReport(state, "tm-changes", "changes needed");
	await state.host.run("Consultation cycle: complete - tm-changes independently verified.");
	assertEq(state.host.getThinkingLevel(), "high");
	const sent = cycleNotes(state.host);
	assertEq(sent.length, 1);
	assertIncludes(sent[0].message.content ?? "", "spawn a fresh independent audit");
});

test("audit: the approval needs a passing convention audit line", async () => {
	const refused: Array<[string, string]> = [
		["missing", "Consultant verdict: approved - fine."],
		["violations", "Convention audit: violations - tabs.\nConsultant verdict: approved - fine."],
		["text between", "Convention audit: compliant - x.\nMore text.\nConsultant verdict: approved - fine."],
		["fenced", "```\nConvention audit: compliant - x.\n```\nConsultant verdict: approved - fine."],
		["indented", "    Convention audit: compliant - x.\nConsultant verdict: approved - fine."],
	];
	for (const [index, [row, answer]] of refused.entries()) {
		const { host, ctx, policy } = setup();
		const id = `c-00020${index}`;
		policy.engage(ctx as never, id);
		policy.settle(id, consultDetails(id, [consultRun("claude", "ok")]), verdictAnswers({ claude: answer }));
		await host.run(`Consultation cycle: complete - ${id} verified.`);
		assertEq(host.getThinkingLevel(), "high", `${row}: the approval does not close the cycle`);
		assertIncludes(notices(ctx), "approved consultant verdict after a passing convention audit");
	}

	const noneFound = setup();
	noneFound.policy.engage(noneFound.ctx as never, "c-000210");
	noneFound.policy.settle(
		"c-000210",
		consultDetails("c-000210", [consultRun("claude", "ok")]),
		verdictAnswers({
			claude:
				"Convention audit: none found - no AGENTS.md or quoted rules.\n\n" +
				"Consultant verdict: approved - fine.",
		}),
	);
	await noneFound.host.run("Consultation cycle: complete - c-000210 verified.");
	assertEq(noneFound.host.getThinkingLevel(), "high", "none found: it restores");

	const bare = expiredAudit();
	spawnAuditor(bare, "tm-bare");
	bare.host.pushCommsLog({
		direction: "received",
		from: { nodeId: "", agentId: "tm-bare" },
		kind: "result",
		payload: "Independent audit verdict: approved - reason.",
	});
	await bare.host.run("Consultation cycle: complete - tm-bare independently verified.");
	assertEq(bare.host.getThinkingLevel(), "high", "independent, missing: nothing is held");
	assertIncludes(notices(bare.ctx), "approved independent verdict after a passing convention audit");
});

test("audit: consult-release names every unconfirmed auditor session", () => {
	const state = expiredAudit();
	spawnAuditor(state, "rel-a");
	spawnAuditor(state, "rel-b");
	state.policy.release(state.ctx as never);
	assertEq(lastEntry(state.host).holding, false, "the release closes the cycle");
	assertIncludes(notices(state.ctx), "rel-a, rel-b was left running");
	const records = state.host.messages.filter(
		(item) => (item.message as { customType?: string }).customType === "pi-consult-session-left-running",
	);
	assertEq(records.length, 1, "one durable leftover record");
});

test("audit: consult-release omits confirmed-ended sessions", () => {
	const state = expiredAudit();
	spawnAuditor(state, "rel-done");
	stopAuditor(state, "rel-done", true);
	spawnAuditor(state, "rel-open");
	state.policy.release(state.ctx as never);
	assertNotIncludes(notices(state.ctx), "rel-done");
	assertIncludes(notices(state.ctx), "rel-open was left running");
});

test("audit: consult-release waits for an unresolved spawn identity", () => {
	const state = expiredAudit();
	commsTools(state.host);
	state.host.toolCall(
		"comms_spawn",
		{ dir: ".", task: "pi-consult independent audit - pending." },
		"t-rel-pending",
	);
	state.policy.release(state.ctx as never);
	assertIncludes(notices(state.ctx), "an independent audit launch is pending");
	assertEq(lastEntry(state.host).holding, true, "the refused release changes nothing");
	state.host.toolExecutionEnd("t-rel-pending", { result: spawned("rel-late") });
	state.policy.release(state.ctx as never);
	assertEq(lastEntry(state.host).holding, false, "the settled launch no longer blocks the release");
	assertIncludes(notices(state.ctx), "rel-late was left running");
});


test("audit: consult-release records its messages without a UI", () => {
	const host = new FakeEffortHost("high", THINKING_LEVELS);
	const ctx = new FakeContext(host.branch, "session-release-headless", scratchDir(), false);
	host.attachContext(ctx);
	const policy = new ConsultCycle(config());
	policy.register(host as never);
	host.emit("session_start", {});
	policy.engage(ctx as never, "c-rel-headless");
	policy.settle(
		"c-rel-headless",
		consultDetails("c-rel-headless", [consultRun("claude", "unavailable"), consultRun("codex", "auth")], false),
	);
	spawnAuditor({ host }, "tm-release");
	policy.release(ctx as never);
	const types = host.messages.map((entry) => (entry.message as { customType?: string }).customType);
	assertIncludes(types.join(","), "pi-consult-cycle-released");
	assertIncludes(types.join(","), "pi-consult-session-left-running");
	const content = host.messages.map((entry) => (entry.message as { content?: string }).content ?? "").join("\n");
	assertIncludes(content, "tm-release was left running");
	for (const entry of host.messages) {
		assertEq(
			(entry.options as { triggerTurn?: boolean }).triggerTurn,
			false,
			"the headless record starts no turn",
		);
		assertEq((entry.message as { display?: boolean }).display, true, "the headless record is displayed");
	}
});
