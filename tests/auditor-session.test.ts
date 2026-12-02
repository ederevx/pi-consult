/**
 * pi-consult — the independent-auditor session guard.
 *
 * An agent-comms child is an auditor only when PI_COMMS_PARENT_AGENT_ID is set
 * and its first task line is the audit header. The guard blocks edit, write and
 * powershell there; bash stays available because the auditor reports through
 * it.
 */

import { AuditorSession } from "../src/auditor-session.ts";
import { FakeContext, assertEq, test, textUserEntry } from "./harness.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

/** The pi surface AuditorSession registers against, with an emit. */
class GuardPi {
	readonly handlers = new Map<string, Handler[]>();

	on(event: string, handler: Handler): () => void {
		const list = this.handlers.get(event) ?? [];
		list.push(handler);
		this.handlers.set(event, list);
		return () => undefined;
	}

	emit(event: string, payload: unknown, ctx: unknown): unknown[] {
		return (this.handlers.get(event) ?? []).map((handler) => handler(payload, ctx));
	}
}

const AUDIT_PROMPT =
	"pi-consult independent audit - check the diff.\nThe plan is the diff below.";

/** Run a body with PI_COMMS_PARENT_AGENT_ID set, then restore the environment. */
function withParentId(value: string | undefined, body: () => void): void {
	const original = process.env.PI_COMMS_PARENT_AGENT_ID;
	if (value === undefined) delete process.env.PI_COMMS_PARENT_AGENT_ID;
	else process.env.PI_COMMS_PARENT_AGENT_ID = value;
	try {
		body();
	} finally {
		if (original === undefined) delete process.env.PI_COMMS_PARENT_AGENT_ID;
		else process.env.PI_COMMS_PARENT_AGENT_ID = original;
	}
}

/** Register a guard and decide through the first prompt. */
function guardForPrompt(prompt: string): { pi: GuardPi; ctx: FakeContext } {
	const pi = new GuardPi();
	const ctx = new FakeContext([]);
	new AuditorSession().register(pi as never);
	pi.emit("before_agent_start", { prompt }, ctx);
	return { pi, ctx };
}

/** The tool_call result for one tool, or undefined when it is allowed. */
function toolCall(pi: GuardPi, toolName: string): { block?: boolean; reason?: string } | undefined {
	const [result] = pi.emit("tool_call", { toolName }, undefined);
	return result as { block?: boolean; reason?: string } | undefined;
}

test("auditor session: blocks every writing tool and keeps the read tools", () => {
	withParentId("parent-1", () => {
		const { pi } = guardForPrompt(AUDIT_PROMPT);
		for (const tool of ["edit", "write", "bash", "powershell"]) {
			const result = toolCall(pi, tool);
			assertEq(result?.block, true, `${tool} is blocked`);
		}
		for (const tool of ["read", "grep", "find", "ls"]) {
			assertEq(toolCall(pi, tool), undefined, `${tool} stays available`);
		}
	});
});

test("auditor session: without PI_COMMS_PARENT_AGENT_ID nothing is blocked", () => {
	withParentId(undefined, () => {
		const pi = new GuardPi();
		new AuditorSession().register(pi as never);
		pi.emit("before_agent_start", { prompt: AUDIT_PROMPT }, new FakeContext([]));
		assertEq(toolCall(pi, "edit"), undefined);
	});
});

test("auditor session: a different first task line is not an audit", () => {
	withParentId("parent-1", () => {
		const { pi } = guardForPrompt('You are "x".\nTask:\nDo the thing.');
		assertEq(toolCall(pi, "edit"), undefined);
	});
});

test("auditor session: the header must be the first line, not a later one", () => {
	withParentId("parent-1", () => {
		const { pi } = guardForPrompt('You are "x".\nTask:\npi-consult independent audit - scope.');
		assertEq(toolCall(pi, "edit"), undefined, "a wrapped prompt is not this launch");
	});
});

test("auditor session: a prompt that starts with the header and has no Task line is an audit", () => {
	withParentId("parent-1", () => {
		const { pi } = guardForPrompt("pi-consult independent audit - scope.");
		assertEq(toolCall(pi, "write")?.block, true);
	});
});

test("auditor session: session_start reads the first prompt already on the branch", () => {
	withParentId("parent-1", () => {
		const pi = new GuardPi();
		new AuditorSession().register(pi as never);
		pi.emit("session_start", {}, new FakeContext([textUserEntry("u1", AUDIT_PROMPT)]));
		assertEq(toolCall(pi, "powershell")?.block, true, "the branch decides the session");

		const plain = new GuardPi();
		new AuditorSession().register(plain as never);
		plain.emit("session_start", {}, new FakeContext([textUserEntry("u2", 'You are "y".\nTask:\nDo work.')]));
		assertEq(toolCall(plain, "edit"), undefined);
	});
});

test("auditor session: a later prompt does not flip a decided session", () => {
	withParentId("parent-1", () => {
		const pi = new GuardPi();
		new AuditorSession().register(pi as never);
		pi.emit("session_start", {}, new FakeContext([textUserEntry("u1", 'You are "y".\nTask:\nDo work.')]));
		pi.emit("before_agent_start", { prompt: AUDIT_PROMPT }, new FakeContext([]));
		assertEq(toolCall(pi, "edit"), undefined, "the first decision stands");
	});
});
