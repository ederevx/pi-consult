import { AuditorSession } from "../src/auditor-session.ts";
import { ConsultContract } from "../src/consult-contract.ts";
import { ImplementationGate } from "../src/implementation-gate.ts";
import { ReceiptLedger } from "../src/receipt-ledger.ts";
import { ToolClassifier } from "../src/tool-classifier.ts";
import {
	type BranchEntry,
	FakeContext,
	FakePi,
	assertEq,
	assertIncludes,
	assertNotIncludes,
	toolEntry,
	test,
	userEntry,
} from "./harness.ts";

function ack(version = ConsultContract.VERSION): unknown {
	return { schema: 1, ack: { contractVersion: version, at: "now" } };
}

function setup(branch: BranchEntry[], allow: string[] = ["mcp__docs__search"]) {
	const pi = new FakePi();
	pi.registerTool({ name: "read", annotations: { readOnlyHint: true } });
	pi.registerTool({ name: "edit" });
	pi.registerTool({ name: "bash" });
	pi.registerTool({ name: "pre_consult", annotations: { readOnlyHint: true } });
	pi.registerTool({ name: "consult", annotations: { readOnlyHint: true, openWorldHint: true } });
	pi.registerTool({ name: "mcp__docs__search", annotations: { readOnlyHint: true } });
	const ledger = new ReceiptLedger(ConsultContract.VERSION);
	const gate = new ImplementationGate(
		ledger,
		new ToolClassifier({
			allow,
			block: [],
			trustReadOnlyHint: false,
		}),
		new ConsultContract(),
	);
	const ctx = new FakeContext(branch);
	return { pi, gate, ctx };
}

function call(gate: ImplementationGate, pi: FakePi, ctx: FakeContext, toolName: string) {
	return gate.decide(pi, { toolName, toolCallId: "t", input: {} } as never, ctx as never);
}

test("gate: an implementation tool is blocked until pre_consult acknowledges", () => {
	const { pi, gate, ctx } = setup([]);
	const result = call(gate, pi, ctx, "edit") as { block?: boolean; reason?: string };
	assertEq(result?.block, true);
	assertIncludes(String(result?.reason), "pre_consult");
	assertIncludes(String(result?.reason), "No consultation receipt");
	assertNotIncludes(String(result?.reason), "consult_waive");
});

test("gate: a live declaration admits its own escape and nothing else", () => {
	// The ledger stays empty: an admission never acknowledges the session.
	const { pi, gate, ctx } = setup([]);
	const blocked = (name: string) =>
		(call(gate, pi, ctx, name) as { block?: boolean } | undefined)?.block === true;
	const declare = (escape: unknown) =>
		pi.registerTool({ name: "pre_memory", annotations: { piGateEscape: escape } });

	assertEq(blocked("comms_ack"), true, "undeclared");
	declare({ version: 2, admits: ["comms_ack"] });
	assertEq(blocked("comms_ack"), true, "an unknown version admits nothing");
	declare({ version: 1, admits: ["comms_ack"] });
	assertEq(blocked("comms_ack"), false, "the declared escape runs");
	assertEq(blocked("edit"), true, "a mutation stays blocked");
	assertEq(blocked("bash"), true, "a shell stays blocked");
	assertEq(blocked("pre_consult"), false, "the acknowledgement is always reachable");

	declare({ version: 1, admits: "comms_ack" });
	assertEq(blocked("comms_ack"), true, "a malformed declaration admits nothing");
	declare({ admits: ["comms_ack"] });
	assertEq(blocked("comms_ack"), true, "a versionless declaration admits nothing");
	declare({ version: 1, admits: ["comms_ack"] });
	assertEq(blocked("comms_ack"), false, "the union is read from every live registration");
	pi.tools.delete("pre_memory");
	assertEq(blocked("comms_ack"), true, "removing the declaration closes it again");
});

test("gate: acknowledgement alone opens every tool, with no consult owed", () => {
	const branch = [userEntry("u1"), toolEntry("t1", "pre_consult", ack())];
	const { pi, gate, ctx } = setup(branch);
	assertEq(call(gate, pi, ctx, "edit"), undefined, "edit");
	assertEq(call(gate, pi, ctx, "bash"), undefined, "bash");
	assertEq(call(gate, pi, ctx, "write"), undefined, "write");
});

test("gate: a new user prompt does not re-close the gate", () => {
	const branch = [
		userEntry("u1"),
		toolEntry("t1", "pre_consult", ack()),
		toolEntry("t2", "consult", {
			schema: 1,
			consultId: "c-abc123",
			ok: false,
			cwd: "/work",
			briefPath: "/b",
			runs: [],
		}),
		userEntry("u2"),
	];
	const { pi, gate, ctx } = setup(branch);
	assertEq(call(gate, pi, ctx, "edit"), undefined, "acknowledgement survives a prompt");
});

test("gate: an acknowledgement elsewhere in the session counts", () => {
	const { pi, gate, ctx } = setup([]);
	// The current branch has no ack; the session's other entries do.
	ctx.sessionEntries = [toolEntry("other-branch-ack", "pre_consult", ack())];
	assertEq(call(gate, pi, ctx, "edit"), undefined, "session-wide acknowledgement");
});

test("gate: a stale contract version is not an acknowledgement", () => {
	const branch = [userEntry("u1"), toolEntry("t1", "pre_consult", ack(0))];
	const { pi, gate, ctx } = setup(branch);
	const result = call(gate, pi, ctx, "edit") as { block?: boolean; reason?: string };
	assertEq(result?.block, true);
});

test("gate: reads and read-only tools are never blocked", () => {
	const { pi, gate, ctx } = setup([]);
	assertEq(call(gate, pi, ctx, "read"), undefined);
	assertEq(call(gate, pi, ctx, "mcp__docs__search"), undefined);
	assertEq(call(gate, pi, ctx, "pre_consult"), undefined);
	assertEq(call(gate, pi, ctx, "consult"), undefined);
});

test("gate: the operator's allow list cannot exempt built-in mutations", () => {
	const { pi, gate, ctx } = setup([], ["mcp__docs__search", "bash"]);
	const result = call(gate, pi, ctx, "bash") as { block?: boolean };
	assertEq(result?.block, true, "bash stays blocked before acknowledgement");
});

test("gate: the denial never demands an effort declaration or waiver", () => {
	const { pi, gate, ctx } = setup([]);
	const result = call(gate, pi, ctx, "write") as { block?: boolean; reason?: string };
	const reason = String(result?.reason);
	assertNotIncludes(reason, "consult_effort");
	assertNotIncludes(reason, "threshold");
	assertIncludes(reason, "acknowledge: true");
});

test("gate: the compaction reminder keeps the roadblock and cycle obligations", () => {
	const reminder = new ConsultContract().compactionReminder({ acknowledged: true } as never);
	assertIncludes(reminder, "every roadblock goes back to it");
	assertIncludes(reminder, "never to you");
	assertIncludes(reminder, "when every enabled consultant has ");
	assertIncludes(reminder, "a fresh agent-comms independent auditor");
	assertIncludes(reminder, "only after an approved");
});
/** The auditor guard and the gate as index.ts wires them: one auditor instance. */
function auditSession(options: {
	parent?: string;
	prompt?: string;
	branch?: BranchEntry[];
	block?: string[];
}): { pi: FakePi; ctx: FakeContext; decide: (toolName: string) => boolean } {
	const original = process.env.PI_COMMS_PARENT_AGENT_ID;
	if (options.parent === undefined) delete process.env.PI_COMMS_PARENT_AGENT_ID;
	else process.env.PI_COMMS_PARENT_AGENT_ID = options.parent;
	try {
		const pi = new FakePi();
		pi.registerTool({ name: "read", annotations: { readOnlyHint: true } });
		pi.registerTool({ name: "edit" });
		pi.registerTool({ name: "bash" });
		pi.registerTool({ name: "comms_send", annotations: { readOnlyHint: false } });
		pi.registerTool({ name: "comms_spawn", annotations: { readOnlyHint: false } });
		const auditor = new AuditorSession();
		auditor.register(pi as never);
		const gate = new ImplementationGate(
			new ReceiptLedger(ConsultContract.VERSION),
			new ToolClassifier({ allow: [], block: options.block ?? [], trustReadOnlyHint: false }),
			new ConsultContract(),
			auditor,
		);
		const ctx = new FakeContext(options.branch ?? []);
		if (options.prompt !== undefined) {
			for (const handler of pi.handlers.get("before_agent_start") ?? []) {
				handler({ prompt: options.prompt }, ctx);
			}
		}
		const decide = (toolName: string): boolean => {
			const event = { toolName, toolCallId: "t", input: {} };
			const guard = (pi.handlers.get("tool_call") ?? []).some((handler) =>
				(handler(event, ctx) as { block?: boolean } | undefined)?.block === true,
			);
			const gated = (gate.decide(pi as never, event as never, ctx as never) as
				| { block?: boolean }
				| undefined)?.block === true;
			return guard || gated;
		};
		return { pi, ctx, decide };
	} finally {
		if (original === undefined) delete process.env.PI_COMMS_PARENT_AGENT_ID;
		else process.env.PI_COMMS_PARENT_AGENT_ID = original;
	}
}

const AUDIT_TASK = "pi-consult independent audit - check the diff.";

test("gate: an auditor sends its report before acknowledging pre_consult", () => {
	const session = auditSession({ parent: "parent-1", prompt: AUDIT_TASK });
	assertEq(session.decide("comms_send"), false, "the report leaves the session");
	assertEq(session.decide("read"), false, "reading the evidence is not work");
});

test("gate: the reporting exemption needs the auditor session, not just the tools", () => {
	assertEq(auditSession({ prompt: AUDIT_TASK }).decide("comms_send"), true, "no parent env");
	assertEq(auditSession({ parent: "parent-1", prompt: "Do the work." }).decide("comms_send"), true, "no audit header");
	assertEq(auditSession({ parent: "parent-1" }).decide("comms_send"), true, "an undecided session is gated");
});

test("gate: the exemption admits nothing but comms_send", () => {
	const session = auditSession({ parent: "parent-1", prompt: AUDIT_TASK });
	assertEq(session.decide("comms_spawn"), true, "spawning is not reporting");
	assertEq(session.decide("bash"), true, "a shell is not reporting");
	assertEq(session.decide("edit"), true, "editing is not reporting");
	assertEq(session.decide("write"), true, "writing is not reporting");
	assertEq(session.decide("powershell"), true, "a shell is not reporting");
});

test("gate: an explicit block wins over the auditor's reporting exemption", () => {
	const session = auditSession({ parent: "parent-1", prompt: AUDIT_TASK, block: ["comms_send"] });
	assertEq(session.decide("comms_send"), true, "the operator refused that tool");
});

test("gate: the auditor stays read-only after the acknowledgement opens the gate", () => {
	const branch = [userEntry("u1"), toolEntry("t1", "pre_consult", ack())];
	const session = auditSession({ parent: "parent-1", prompt: AUDIT_TASK, branch });
	assertEq(session.decide("edit"), true, "the guard outlives the gate");
	assertEq(session.decide("write"), true);
	assertEq(session.decide("powershell"), true);
	assertEq(session.decide("bash"), true, "a shell can write, so it is blocked too");
	assertEq(session.decide("read"), false, "the read tools stay available");
});

test("gate: any other session acknowledges as usual", () => {
	const branch = [userEntry("u1"), toolEntry("t1", "pre_consult", ack())];
	const session = auditSession({ parent: "parent-1", prompt: "Do the work.", branch });
	assertEq(session.decide("edit"), false, "an ordinary child is not read-only");
});
