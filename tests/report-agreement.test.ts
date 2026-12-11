/**
 * pi-consult — one auditor report, two consumers.
 *
 * A launch is closed by the report it receives and the consultation cycle is
 * settled by the same report. Each extension reads that entry from its own
 * side of one session branch, so this case drives both owners over one
 * received report: the daemon's receipt, launch answer, close notice and
 * confirmed stop on one branch, with the real cycle observing the same
 * entries and events.
 *
 * The daemon sources come from `PI_DAEMON_ROOT`. Unset, the case reports
 * itself unsupported; set to a tree without those owners it fails.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
	assistantMessage,
	assert,
	assertEq,
	assertIncludes,
	assertNotIncludes,
	test,
	unsupported,
} from "./harness.ts";
import { expiredAudit, lastEntry, logReport, notices, type Setup } from "./consult-fixture.ts";

/** One registered tool, as the daemon declares it. */
interface ToolDef {
	name: string;
	execute: (
		callId: string,
		params: Record<string, unknown>,
		signal: unknown,
		updates: unknown,
		ctx: unknown,
	) => Promise<unknown>;
	annotations?: Record<string, unknown>;
}

interface Daemon {
	Contract: any;
	contract: any;
	policy: any;
	registry: any;
	tool: ToolDef;
}

/** The daemon's delegation owners, loaded from the checkout under test. */
async function daemon(root: string, host: unknown): Promise<Daemon> {
	const load = async (path: string): Promise<any> =>
		await import(pathToFileURL(resolve(root, path)).href);
	const [contractMod, ledgerMod, sizerMod, policyMod, toolMod, gateMod, reuseMod, closeMod, registryMod] =
		await Promise.all([
			load("pi/extensions/delegation/contract.ts"),
			load("pi/extensions/delegation/ledger.ts"),
			load("pi/extensions/delegation/task-size.ts"),
			load("pi/extensions/settings/delegation-policy.ts"),
			load("pi/extensions/delegation/tool.ts"),
			load("pi/extensions/delegation/gate.ts"),
			load("pi/extensions/delegation/reuse-gate.ts"),
			load("pi/extensions/delegation/close-notice.ts"),
			load("pi/extensions/delegation/registry.ts"),
		]);
	const policy = new policyMod.DelegationPolicy({
		section: () => ({
			delegation: { enabled: true, bandPercent: 10, largePercent: 0 },
		}),
	});
	const ledger = new ledgerMod.DelegationLedger();
	const sizer = new sizerMod.TaskSizer(policy);
	const contract = new contractMod.DelegationContract();
	new toolMod.PreDelegationTool(ledger, sizer, contract).register(host);
	new gateMod.DelegationGate(policy, ledger, sizer, contract).register(host);
	new reuseMod.ReuseGate(policy, contract, ledger, sizer).register(host);
	new closeMod.DelegationCloseNotice(policy).register(host);
	const Contract = contractMod.DelegationContract;
	const tool = (host as { toolDefs: Map<string, ToolDef> }).toolDefs.get(Contract.TOOL);
	assert(tool, "the assessment tool is registered on the host");
	return { Contract, contract, policy, registry: registryMod.DelegationRegistry, tool: tool! };
}

/** The refusal the daemon's gates give one launch, if any. */
function refusal(host: unknown, input: Record<string, unknown>): string | undefined {
	const handlers = (host as { handlers: Map<string, Array<(event: any, ctx: any) => any>> })
		.handlers.get("tool_call") ?? [];
	let reason: string | undefined;
	for (const handler of handlers) {
		const answer = handler({ toolName: "comms_spawn", input }, (host as { ctx?: unknown }).ctx);
		if (answer?.block) reason ??= String(answer.reason ?? "");
	}
	return reason;
}

/** One branch entry with an id and its parent. */
function entry(setup: Setup, value: Record<string, unknown>): void {
	const id = `b-${setup.host.branch.length}`;
	setup.host.branch.push({ ...value, id, parentId: setup.host.branch.at(-1)?.id ?? null } as never);
}

/** One assistant tool call and its result, as the daemon's registry reads them. */
function toolPair(setup: Setup, name: string, callId: string, args: Record<string, unknown>, details: unknown): void {
	entry(setup, {
		type: "message",
		message: { role: "assistant", content: [{ type: "toolCall", id: callId, name, arguments: args }] },
	});
	entry(setup, {
		type: "message",
		message: { role: "toolResult", toolName: name, toolCallId: callId, isError: false, details },
	});
}

/** The one assigned id the split receipt records. */
function assigned(answer: any): string {
	const units = answer?.details?.receipt?.units ?? [];
	assertEq(units.length, 1, "one unit is the split");
	const id = units[0]?.agentId;
	assert(typeof id === "string" && id.trim().length > 0, "the split assigns an agent id");
	return id;
}

test("agreement: one report settles the launch and the cycle", async () => {
	const root = process.env.PI_DAEMON_ROOT;
	if (!root) unsupported("PI_DAEMON_ROOT is not configured, so the daemon owners are not reachable");
	assert(existsSync(resolve(root, "pi/extensions/delegation/tool.ts")),
		`PI_DAEMON_ROOT names no daemon checkout: ${root}`);

	const state = expiredAudit();
	const owners = await daemon(resolve(root), state.host);
	(state.host as unknown as { ctx: unknown }).ctx = state.ctx;

	// 1. The receipt, its launch, and the gate that admits only its id.
	const answer = await owners.tool.execute(
		"call-assess",
		{
			acknowledge: true,
			decision: "split",
			units: [{
				id: "audit",
				work: "audit the change",
				after: [],
				fresh: "independent-audit",
				independenceReason: "the audit must not learn what the change set out to prove",
			}],
			reason: "one independent audit",
		},
		undefined,
		undefined,
		state.ctx,
	);
	assert(!(answer as { isError?: boolean })?.isError,
		`assessment refused: ${JSON.stringify((answer as any)?.content)}`);
	const receipt = (answer as any).details.receipt;
	assertEq(receipt.version ?? owners.Contract.VERSION, 8, "a v8 receipt");
	const id = assigned(answer);
	assertEq(receipt.units[0].fresh, "independent-audit", "the audit reason survives");
	assertEq(receipt.units[0].independenceReason,
		"the audit must not learn what the change set out to prove", "the reason survives");
	entry(state, {
		type: "message",
		message: { role: "toolResult", toolName: owners.Contract.TOOL, isError: false, details: (answer as any).details },
	});
	assertEq(refusal(state.host, { agentId: id }), undefined, "the gate admits the assigned id");
	assertIncludes(refusal(state.host, { agentId: "my-auditor" }) ?? "", "independent-audit",
		"the gate refuses an id the split did not assign");

	const session = id;
	state.host.toolCall(
		"comms_spawn",
		{ dir: ".", task: `pi-consult independent audit - ${id}` },
		"call-spawn",
	);
	const launchAnswer = {
		parent: { agentId: "parent" },
		status: "spawned",
		agent: { agentId: id },
		session: { name: session },
	};
	toolPair(state, "comms_spawn", "call-spawn", { dir: "." }, {
		answer: launchAnswer,
		argv: ["spawn"],
	});
	state.host.toolExecutionEnd("call-spawn", {
		result: {
			structuredContent: launchAnswer,
			details: { answer: launchAnswer, argv: ["spawn"] },
		},
	});

	// 2. One received report, read by both owners.
	logReport(state, id, "approved", "report", "m-agreed", "host-a");
	const turn = state.host.emit("turn_end", {
		message: assistantMessage("A turn with no marker."),
		outcome: "completed",
		entries: [],
	}) as { entries?: Array<Record<string, unknown>> } | undefined;
	const closeNotices = (turn?.entries ?? [])
		.filter((item) => item.customType === owners.Contract.CLOSE_NOTICE);
	assertEq(closeNotices.length, 1, "the report earns one close notice");
	assertEq((closeNotices[0].details as { agentId?: string }).agentId, id, "the notice names the launch");
	assertIncludes(String(closeNotices[0].content), "session_stop", "the notice asks for the stop");
	assertIncludes(String(closeNotices[0].content), session, "and names the session to stop");
	assert(turn?.continue === true, "the notice asks for the continuation");
	const settled = lastEntry(state.host);
	assertIncludes(JSON.stringify(settled.independent ?? []), id, "the cycle accepted the verdict");
	assert(!(settled.owed as string[] ?? []).includes(id), "and no longer owes the report");

	// 3. The cycle holds the verdict until the session is confirmed ended.
	const marker = `Consultation cycle: complete - ${id} independently verified.`;
	await state.host.run(marker);
	assertEq(lastEntry(state.host).holding, true, "the cycle still holds");
	assertIncludes(notices(state.ctx), "has not been confirmed ended", "it asks for the confirmed stop");

	// 4. The stop settles both readers.
	state.host.toolCall("session_stop", { name: session }, "call-stop");
	toolPair(state, "session_stop", "call-stop", { name: session }, { ok: true, name: session, ended: true });
	state.host.toolExecutionEnd("call-stop", {
		result: { details: { ok: true, name: session, ended: true } },
	});
	await state.host.run(marker);
	const closed = lastEntry(state.host);
	assertEq(closed.holding, false, "the confirmed stop closes the cycle");
	assertIncludes(notices(state.ctx), "the independent audit approved the work",
		"on the independent approval");
	assertNotIncludes(notices(state.ctx), "was left running",
		"with the session confirmed ended");
	const waiting = owners.registry.read(state.ctx).awaitingClose()
		.filter((row: { agentId: string }) => row.agentId === id);
	assertEq(waiting.length, 0, "the launch no longer awaits a close");
});
