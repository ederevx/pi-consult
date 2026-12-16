/**
 * pi-consult — the consultation cycle.
 *
 * Owns one consultation cycle: a consult opens it, and a qualifying completion
 * line, a fallback the records support, an explicit user audit, or an
 * availability probe that no consultant can serve closes it. The completion
 * line itself qualifies on a passing convention audit and an approved verdict,
 * or, once every enabled consultant has expired, on an approved report from a
 * dedicated independent auditor spawned through agent-comms. A refused
 * completion line is answered once with what still closes the cycle; it closes
 * unverified only when every consultant the cited consult ran against has
 * expired. Every change is persisted on the session branch. pi's own thinking
 * level is never touched here, and consultant `effort` settings are not touched
 * either.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { ConsultConfig } from "./consult-config.ts";
import type { ConsultDetails, ConsultRun, ConsultantAvailability, ConsultantName, RunParticipant } from "./contracts.ts";
import { CONSULTANT_NAMES, NATIVE_CONSULTANT } from "./contracts.ts";
import { FailureClassifier } from "./failure-classifier.ts";
import { NativeEvidence } from "./native-evidence.ts";

/** The persisted cycle state, written on every change. */
interface CycleEntry {
	/** Whether the consultation cycle is open. */
	holding: boolean;
	owed: string[];
	fresh: string[];
	approved: string[];
	/** Each plan id to the id it belongs to: a self-entry opens a plan, an
	 *  approved audit entry links its plan to the audit's consult id. */
	planByConsult: Record<string, string>;
	verifiedFallbackApprovals: string[];
	failures: Partial<Record<ConsultantName, number>>;
	expired: ConsultantName[];
	unavailable: ConsultantName[];
	auditors: string[];
	independent: string[];
	/** Each auditor's session and whether its run is confirmed ended. */
	auditorSessions: Record<string, AuditorSession>;
	auditFailed: boolean;
	consulted: Record<string, RunParticipant[]>;
	nudged?: string;
}

/** One spawned auditor's session, and whether its run is confirmed ended. */
interface AuditorSession {
	name: string;
	ended: boolean;
}

/** Why a completion marker does not close the cycle, and the agent's next step. */
interface Refusal {
	kind: "owed" | "auditor" | "unverified" | "session";
	reason: string;
	action: string;
}

/** One non-blank source line and the Markdown context it sits in. */
interface SourceLine {
	text: string;
	kind: "plain" | "quote" | "fence" | "indented";
}

export class ConsultCycle {
	static readonly ENTRY = "pi-consult-effort";
	static readonly AUDIT_HEADER = /^pi-consult independent audit - \S.*$/;
	private static readonly COMPLETE = /^Consultation cycle: complete - (c-[0-9a-f]+) verified\.$/;
	private static readonly INDEPENDENT = /^Consultation cycle: complete - (\S+) independently verified\.$/;
	private static readonly VERDICT = /^Consultant verdict: approved - \S.*$/;
	private static readonly CONVENTIONS = /^Convention audit: (compliant|none found) - \S.*$/;
	private static readonly AUDIT_VERDICT = /^Independent audit verdict: (approved|changes needed) - \S.*$/;
	private static readonly AUDIT_UNAVAILABLE = /^Independent audit unavailable - \S.*$/;
	private static readonly FALLBACK = /^Consultant fallback: no consultant available - \S.*$/;
	private static readonly USER_AUDIT = /^Audit by pi at the user's request - \S.*$/;
	private static readonly COMMS_LOG = "pi-agent-comms-log";
	/** The kinds an auditor's one report may arrive as: `report` is also the
	 *  kind pi-daemon closes a launch on, and `result` stays a legacy input
	 *  from cycles written before the two sides agreed. */
	private static readonly REPORT_KINDS: readonly string[] = ["report", "result"];
	private static readonly NUDGE = "pi-consult-cycle";
	private static readonly LEFTOVER = "pi-consult-session-left-running";
	private static readonly RELEASED = "pi-consult-cycle-released";
	private static readonly MUTATIONS = new Set(["edit", "write", "bash", "powershell"]);
	private static readonly RETRYABLE = new Set(["error", "timeout"]);
	private static readonly EXPIRING = new Set(["unavailable", "auth"]);
	private static readonly NAMES: readonly ConsultantName[] = CONSULTANT_NAMES;
	private readonly config: ConsultConfig;
	private readonly classifier = new FailureClassifier();
	private pi: ExtensionAPI | undefined;
	private open = false;
	private owed = new Set<string>();
	private fresh = new Set<string>();
	/** Consult ids this process engaged; only they can be settled here. */
	private readonly owned = new Set<string>();
	private approved = new Set<string>();
	/** A design plan opens with a self-entry; its audit records its own link. */
	private planByConsult = new Map<string, string>();
	private verifiedFallbackApprovals = new Set<string>();
	private failures = new Map<ConsultantName, number>();
	private expired = new Set<ConsultantName>();
	private unavailable = new Set<ConsultantName>();
	private auditors = new Set<string>();
	private independent = new Set<string>();
	private auditorSessions = new Map<string, AuditorSession>();
	private auditFailed = false;
	private consulted = new Map<string, RunParticipant[]>();
	private nudged: string | undefined;
	private readonly spawns = new Set<string>();
	private readonly stops = new Map<string, string>();
	private lastMessage: unknown;
	private live: ExtensionContext | undefined;
	private outcome = "completed";

	constructor(config: ConsultConfig) {
		this.config = config;
	}

	/** Register the cycle's observers. */
	register(pi: ExtensionAPI): void {
		this.pi = pi;
		pi.on("session_start", (_event, ctx: ExtensionContext) => this.load(ctx));
		pi.on("session_tree", (_event, ctx: ExtensionContext) => this.load(ctx));
		pi.on("agent_start", (_event, ctx: ExtensionContext) => {
			this.rollback(ctx);
			this.lastMessage = undefined;
			this.outcome = "completed";
		});
		pi.on("tool_call", (event) =>
			this.observeCall(
				String(event.toolName ?? ""),
				String(event.toolCallId ?? ""),
				(event as { input?: Record<string, unknown> }).input,
			),
		);
		// tool_execution_end fires for every call, including one another
		// extension blocked or the user aborted; tool_result does not.
		pi.on("tool_execution_end", (event, ctx: ExtensionContext) => this.observeEnd(event, ctx));
		pi.on("turn_end", (event, ctx: ExtensionContext) => {
			this.rollback(ctx);
			this.observeTurn(event.message, ctx);
		});
		pi.on("agent_before_settle", (event) => {
			this.outcome = event.outcome;
		});
		pi.on("agent_settled", (_event, ctx: ExtensionContext) => {
			this.rollback(ctx);
			this.settled(ctx);
		});
	}

	/** A consult was launched: start the cycle, or join the running one. */
	engage(ctx: ExtensionContext | undefined, consultId: string): void {
		if (!this.pi || !this.active()) return;
		if (!this.open) {
			this.open = true;
			this.resetCycle();
		}
		if (ctx) this.live = ctx;
		this.owned.add(consultId);
		this.owed.add(consultId);
		this.fresh.add(consultId);
		this.persist();
	}

	/** The model received this consult's final receipt (delivered or returned). */
	settle(
		consultId: string,
		details?: ConsultDetails,
		answers?: ReadonlyMap<RunParticipant, string>,
	): void {
		if (!this.owed.delete(consultId)) return;
		this.owned.delete(consultId);
		let answered: ConsultRun[] = [];
		if (details?.phase === "complete") {
			this.consulted.set(
				consultId,
				details.runs.filter((run) => run.status !== "aborted").map((run) => run.consultant),
			);
			answered = details.runs.filter((run) => run.status === "ok");
			if (details.role === "design") {
				// A delivered plan is an obligation; its answer never approves the
				// cycle, whatever marker lines it prints. A refinement supersedes
				// the plan it revises, and an audit of the earlier plan earns no
				// credit for the revision.
				if (
					details.ok &&
					answered.length > 0 &&
					answered.every((run) => run.consultant !== NATIVE_CONSULTANT || NativeEvidence.usable(run))
				) {
					const revised = details.designPlanId;
					this.planByConsult.set(consultId, consultId);
					if (revised && revised !== consultId && this.planByConsult.get(revised) === revised) {
						this.planByConsult.delete(revised);
					}
				}
			} else if (
				details.ok &&
				answered.length > 0 &&
				answered.every(
					(run) =>
						ConsultCycle.approves(answers?.get(run.consultant)) &&
						(run.consultant !== NATIVE_CONSULTANT || NativeEvidence.usable(run)),
				)
			) {
				this.approved.add(consultId);
				// An approved audit of an open plan is the plan's verification;
				// an unrelated approval covers nothing.
				if (
					details.continuedFrom &&
					details.designPlanId &&
					this.planByConsult.get(details.designPlanId) === details.designPlanId
				) {
					this.planByConsult.set(consultId, details.designPlanId);
				}
				// A pi approval is recorded with its proof, so a reload can tell a
				// read-verified one from an answer that merely read well.
				if (answered.some((run) => run.consultant === NATIVE_CONSULTANT)) {
					this.verifiedFallbackApprovals.add(consultId);
				}
			}
			for (const run of details.runs) this.account(run);
		}
		this.persist();
	}

	/** The `pre_consult` probe result. */
	observeAvailability(ctx: ExtensionContext | undefined, availability: readonly ConsultantAvailability[]): void {
		for (const item of availability) {
			if (item.available) this.unavailable.delete(item.name);
			else this.unavailable.add(item.name);
		}
		if (!this.open) return;
		this.persist();
		if (!this.fallbackRefusal()) this.close(ctx, "no consultant available");
	}

	/** A one-line state for `/consult-status`. */
	describe(): string {
		const owed = this.owed.size > 0 ? ` (owed: ${[...this.owed].join(", ")})` : "";
		return `consultation cycle: ${this.open ? "open" : "closed"}${owed} | audit ladder: ${this.ladder()}`;
	}

	/** End the current cycle on the user's authority, without verification. */
	release(ctx: ExtensionContext): void {
		const pi = this.pi;
		if (!pi || !this.open) {
			this.notify(ctx, "pi-consult: no open consultation cycle.", "info");
			return;
		}
		if (this.spawns.size > 0) {
			this.notify(
				ctx,
				"pi-consult: an independent audit launch is pending. " +
					"Run /consult-release again after the launch settles.",
				"warning",
			);
			return;
		}
		const plans = this.activePlans();
		const owed = [...this.owed];
		const content =
			"pi-consult: the user released the consultation cycle without verification.";
		this.finish(ctx, "released by the user without verification");
		pi.sendMessage(
			{
				customType: ConsultCycle.RELEASED,
				content,
				display: true,
				details: { plans, owed },
			},
			{ triggerTurn: false },
		);
	}

	private ladder(): string {
		const serving = this.serving();
		if (serving.length > 0) return `consultant (${serving.join(", ")})`;
		if (this.commsPresent()) return "independent agent via agent-comms (every enabled consultant expired)";
		return "stopped: no consultant and no agent-comms; pi audits only on the user's explicit request";
	}

	private finish(ctx: ExtensionContext | undefined, reason: string): void {
		const pi = this.pi;
		if (!pi || !this.open) return;
		const context = ctx ?? this.live;
		const left = [...this.auditorSessions.values()].filter((item) => !item.ended);
		this.open = false;
		this.spawns.clear();
		this.resetCycle();
		this.persist();
		this.notify(context, `pi-consult: ${reason}; consultation cycle closed.`, "info");
		if (left.length > 0) {
			const names = left.map((item) => item.name).join(", ");
			const content =
				`pi-consult: ${names} was left running: the cycle ended before a confirmed session_stop.`;
			// The record outlives the session's UI, so the message carries the
			// warning into the transcript whether or not a UI can show it.
			this.pi?.sendMessage(
				{ customType: ConsultCycle.LEFTOVER, content, display: true },
				{ triggerTurn: false },
			);
			this.notify(context, content, "warning");
		}
	}

	private resetCycle(): void {
		// A cycle owes only what it is still waiting for; an id whose receipt
		// never arrived must not outlive it.
		this.owed.clear();
		this.fresh.clear();
		this.approved.clear();
		this.planByConsult.clear();
		this.verifiedFallbackApprovals.clear();
		this.failures.clear();
		this.expired.clear();
		// A cycle owns the sessions it spawned: an ended cycle stops
		// waiting for a stop, and finish() names any left running.
		this.auditorSessions.clear();
		this.stops.clear();
		this.auditors.clear();
		this.independent.clear();
		this.auditFailed = false;
		this.consulted.clear();
		this.nudged = undefined;
	}

	private account(run: ConsultRun): void {
		const name = run.consultant;
		if (run.status === "aborted") return;
		if (run.status === "ok") {
			this.failures.delete(name);
			this.expired.delete(name);
			return;
		}
		if (run.errorCode === NativeEvidence.UNVERIFIED) {
			this.failures.set(name, (this.failures.get(name) ?? 0) + 1);
			return;
		}
		const kind = run.error ? this.classifier.classifyExpiry(run.error) : null;
		if (ConsultCycle.EXPIRING.has(run.status) || kind !== null) {
			this.expired.add(name);
			return;
		}
		if (ConsultCycle.RETRYABLE.has(run.status)) {
			this.failures.set(name, (this.failures.get(name) ?? 0) + 1);
		}
	}

	/** Consultants this cycle records as unable to serve: probe-unavailable,
	 *  expired, or failed twice. */
	unservable(): ReadonlySet<ConsultantName> {
		return new Set(
			CONSULTANT_NAMES.filter(
				(name) =>
					this.unavailable.has(name) ||
					this.expired.has(name) ||
					(this.failures.get(name) ?? 0) >= 2,
			),
		);
	}

	private serving(): ConsultantName[] {
		const blocked = this.unservable();
		return CONSULTANT_NAMES.filter(
			(name) => this.config.consultant(name).enabled && !blocked.has(name),
		);
	}

	private commsPresent(): boolean {
		try {
			const tools = this.pi?.getAllTools() ?? [];
			// A spawn without a way to end the session would leave an auditor
			// running, so the rung needs the stop tool too.
			return ["comms_spawn", "comms_send", "comms_wait", "session_stop"]
				.every((name) => tools.some((tool) => tool.name === name));
		} catch {
			return false;
		}
	}

	private observeCall(name: string, toolCallId: string, input: Record<string, unknown> | undefined): void {
		if (ConsultCycle.MUTATIONS.has(name)) {
			if (this.open && this.fresh.size > 0) {
				this.fresh.clear();
				this.persist();
			}
			return;
		}
		const pi = this.pi;
		if (name === "session_stop") {
			const target = input?.name;
			if (toolCallId && typeof target === "string" && target.trim()) {
				this.stops.set(toolCallId, target.trim());
			}
			return;
		}
		if (name !== "comms_spawn" || !toolCallId || !pi || !this.open) return;
		// The tool treats an empty argv as absent, so one task means what it means
		// for the launch itself.
		const argv = input?.argv;
		if ((Array.isArray(argv) && argv.length > 0) || !ConsultCycle.isAudit(input?.task)) return;
		this.spawns.add(toolCallId);
	}

	private observeEnd(
		event: { toolCallId?: string; result?: unknown; isError?: boolean },
		ctx: ExtensionContext,
	): void {
		const stopped = this.stops.get(String(event.toolCallId ?? ""));
		if (stopped !== undefined) {
			this.stops.delete(String(event.toolCallId ?? ""));
			this.confirmStop(stopped, event);
			return;
		}
		if (!this.spawns.delete(String(event.toolCallId ?? ""))) return;
		if (this.open) {
			const result = (event.result ?? {}) as {
				structuredContent?: unknown;
				details?: unknown;
			};
			const id = event.isError ? undefined : ConsultCycle.auditorId(result);
			const session = event.isError ? undefined : ConsultCycle.auditorSession(result);
			const serving = this.serving();
			if (!id) {
				this.auditFailed = true;
				this.notify(
					ctx,
					"pi-consult: the independent audit spawn did not complete (blocked, aborted, or failed); it is recorded as a failed audit.",
					"warning",
				);
			} else if (serving.length > 0) {
				this.notify(
					ctx,
					`pi-consult: independent audit ${id} was spawned while ${serving.join(", ")} can still serve; its verdict will not complete the cycle.`,
					"warning",
				);
			} else if (!this.auditors.has(id)) {
				this.auditors.add(id);
				this.owed.add(id);
				this.fresh.add(id);
				// The launch leaves a session that outlives its report, so the
				// cycle stays open until a stop is confirmed for it. Without a
				// session name there is nothing to stop or verify.
				if (session) this.auditorSessions.set(id, { name: session, ended: false });
			}
			this.persist();
		}
	}

	/** Record a stop only when the tool answered that the run has ended. A
	 *  confirmed stop stays confirmed: a later stop for that session is
	 *  refused because there is nothing left to end. */
	private confirmStop(name: string, event: { result?: unknown; isError?: boolean }): void {
		if (!this.open) return;
		const entry = [...this.auditorSessions.values()].find((item) => item.name === name);
		if (!entry || entry.ended) return;
		const details = ((event.result ?? {}) as { details?: unknown }).details as
			{ ended?: unknown } | undefined;
		if (event.isError || details?.ended !== true) return;
		entry.ended = true;
		this.persist();
	}

	/** Undo a spawn record whose call never reported its end. */
	private rollback(ctx: ExtensionContext | undefined): void {
		if (this.spawns.size === 0) return;
		this.spawns.clear();
		this.stops.clear();
		if (!this.open) return;
		this.auditFailed = true;
		this.persist();
		this.notify(
			ctx,
			"pi-consult: an independent audit spawn never reported its end; the audit is recorded as failed.",
			"warning",
		);
	}

	private observeTurn(message: unknown, ctx: ExtensionContext): void {
		this.lastMessage = message;
		if (!this.open) return;
		this.collectReports(ctx);
		const lines = ConsultCycle.plainLines(ConsultCycle.assistantText(message));
		if (lines.some((line) => ConsultCycle.USER_AUDIT.test(line))) {
			this.finish(ctx, "audit by pi at the user's request");
			return;
		}
		if (
			lines.some((line) => ConsultCycle.AUDIT_UNAVAILABLE.test(line)) &&
			this.commsPresent() &&
			!this.auditFailed
		) {
			this.notify(
				ctx,
				"pi-consult: independent audit stated unavailable, but agent-comms tools are registered and no independent audit has failed in this cycle; spawn one with comms_spawn.",
				"warning",
			);
		}
		if (!lines.some((line) => ConsultCycle.FALLBACK.test(line))) return;
		const refusal = this.fallbackRefusal();
		if (refusal) this.notify(ctx, `pi-consult: consultant fallback stated, but ${refusal}; the cycle stays open.`, "warning");
		else this.close(ctx, "consultant fallback");
	}

	/** Settle owed auditors from the reports agent-comms logged on the branch. */
	private collectReports(ctx: ExtensionContext): void {
		if (this.auditors.size === 0) return;
		const branch = ctx.sessionManager.getBranch() as unknown as Array<Record<string, unknown>>;
		let changed = false;
		for (const entry of branch) {
			if (entry?.type !== "custom" || entry.customType !== ConsultCycle.COMMS_LOG) continue;
			const data = (entry.data ?? {}) as Record<string, unknown>;
			const from = (data.from as { agentId?: unknown } | undefined)?.agentId;
			if (data.direction !== "received" || !ConsultCycle.reports(data.kind) || typeof from !== "string") continue;
			if (!this.auditors.has(from) || !this.owed.has(from)) continue;
			this.owed.delete(from);
			const payload = typeof data.payload === "string" ? data.payload : "";
			const last = ConsultCycle.lastPlain(payload) ?? "";
			const verdict = last.match(ConsultCycle.AUDIT_VERDICT)?.[1];
			if (verdict === "approved") {
				if (ConsultCycle.audited(payload)) this.independent.add(from);
			} else if (!verdict) this.auditFailed = true;
			changed = true;
		}
		if (changed) this.persist();
	}

	private settled(ctx: ExtensionContext): void {
		this.live = ctx;
		const message = this.lastMessage;
		this.lastMessage = undefined;
		if (!this.open) return;
		if (this.outcome !== "completed") return;
		this.collectReports(ctx);
		const line = ConsultCycle.finalLine(message);
		const consultId = line?.match(ConsultCycle.COMPLETE)?.[1];
		const auditor = consultId ? undefined : line?.match(ConsultCycle.INDEPENDENT)?.[1];
		if (!consultId && !auditor) return;
		const refusal = consultId ? this.completionRefusal(consultId) : this.independentRefusal(auditor as string);
		if (!refusal) {
			this.close(ctx, consultId ? "the consultant handed control back" : "the independent audit approved the work");
			return;
		}
		const spent = consultId && refusal.kind === "unverified" ? this.outOfAgent(consultId) : undefined;
		if (spent) {
			this.close(ctx, `${spent.join(" and ")} expired before verifying ${consultId}; the cycle closes unverified`);
		} else {
			this.nudge(ctx, refusal);
		}
	}

	private owedRefusal(): Refusal | undefined {
		if (this.owed.size === 0) return undefined;
		const owed = [...this.owed];
		const auditors = owed.filter((id) => this.auditors.has(id));
		const reason = `${owed.join(", ")} is still running or undelivered`;
		if (auditors.length > 0) {
			return {
				kind: "auditor",
				reason,
				action: `collect ${auditors.join(", ")} with comms_wait, then close the cycle again`,
			};
		}
		return {
			kind: "owed",
			reason,
			action: "wait for its delivered result, then close the cycle against the consult that approves",
		};
	}

	/** A spawned auditor session that has not been confirmed ended keeps the
	 *  cycle open, whichever way it would otherwise close. */
	private sessionRefusal(): Refusal | undefined {
		const pending = [...this.auditorSessions].filter(([, item]) => !item.ended);
		if (pending.length === 0) return undefined;
		const [id, item] = pending[0];
		return {
			kind: "session",
			reason: `${id} has not been confirmed ended${item.name === id ? "" : ` (session ${item.name})`}`,
			action: `end its session with session_stop({name: "${item.name}"}), then close the cycle again once the answer reads ended: true`,
		};
	}

	/** Automatic closure waits for every auditor session to end. Only a
	 *  user-requested audit or the user's release can leave one running. */
	private close(ctx: ExtensionContext | undefined, reason: string): void {
		const pending = this.sessionRefusal();
		if (pending) {
			if (ctx) this.nudge(ctx, pending);
			return;
		}
		this.finish(ctx, reason);
	}

	private completionRefusal(consultId: string): Refusal | undefined {
		const owed = this.owedRefusal();
		if (owed) return owed;
		const session = this.sessionRefusal();
		if (session) return session;
		const plans = this.activePlans();
		if (plans.length > 0) return this.planRefusal(consultId, plans);
		const resend = `return the work with continue: "${consultId}", ask for its convention audit and verdict lines, and once it approves end your final reply with "Consultation cycle: complete - <its new consult id> verified."`;
		if (!this.approved.has(consultId)) {
			const action = this.consulted.has(consultId)
				? resend
				: "cite the consult whose delivered answer ends with the approved verdict, or return the work through continue for one";
			return {
				kind: "unverified",
				reason: `${consultId}'s answer does not end with an approved consultant verdict after a passing convention audit`,
				action,
			};
		}
		if (!this.fresh.has(consultId)) {
			return {
				kind: "unverified",
				reason: `${consultId} started before your last edit, write, or command`,
				action: resend,
			};
		}
		return undefined;
	}

	private independentRefusal(auditor: string): Refusal | undefined {
		const owed = this.owedRefusal();
		if (owed) return owed;
		const fresh = "spawn a fresh independent audit with comms_spawn and close the cycle on its approved report";
		if (!this.auditors.has(auditor)) {
			return {
				kind: "unverified",
				reason: `${auditor} is not an independent auditor spawned after every enabled consultant expired`,
				action: `climb the audit ladder: a serving consultant through continue, else ${fresh}`,
			};
		}
		if (!this.independent.has(auditor)) {
			return {
				kind: "unverified",
				reason: `${auditor} has not reported an approved independent verdict after a passing convention audit`,
				action: `fix what it found, then ${fresh}`,
			};
		}
		if (!this.fresh.has(auditor)) {
			return {
				kind: "unverified",
				reason: `${auditor} was spawned before your last edit, write, or command`,
				action: fresh,
			};
		}
		const pending = this.sessionRefusal();
		if (pending) return pending;
		return undefined;
	}

	private fallbackRefusal(): string | undefined {
		const owed = this.owedRefusal();
		if (owed) return owed.reason;
		const plans = this.activePlans();
		if (plans.length > 0) return `${plans.join(", ")} still needs a closing audit`;
		const serving = this.serving();
		return serving.length > 0 ? `${serving.join(", ")} has not expired in this cycle` : undefined;
	}

	/** Every plan still awaiting the audit of its implementation. */
	private activePlans(): string[] {
		return [...this.planByConsult.entries()]
			.filter(([consultId, planId]) => consultId === planId)
			.map(([consultId]) => consultId);
	}

	/** Active plans are verified only by a fresh approved audit of their own
	 *  lineage; an unrelated approval, however fresh, covers nothing. */
	private planRefusal(consultId: string, plans: readonly string[]): Refusal | undefined {
		const verified = new Set<string>();
		const covered = new Set<string>();
		for (const [id, planId] of this.planByConsult) {
			if (id === planId) continue;
			if (this.planByConsult.get(planId) !== planId) continue;
			if (!this.approved.has(id) || !this.fresh.has(id)) continue;
			verified.add(id);
			covered.add(planId);
		}
		const uncovered = plans.filter((planId) => !covered.has(planId));
		if (uncovered.length > 0) {
			// A plan whose own consultant can no longer serve cannot be audited
			// in its design session; only the ladder's independent rung, or the
			// user's explicit request, remains.
			const serving = this.serving();
			const stranded = uncovered.filter((planId) => this.ownerGone(planId, serving));
			if (stranded.length > 0) {
				return {
					kind: "design",
					reason: `${stranded.join(", ")} cannot be audited by its design consultant; the plan stays open`,
					action:
						"spawn the independent rung only once every enabled consultant has " +
						"expired, or ask the user for an explicit audit by pi",
				};
			}
			return {
				kind: "design",
				reason: `${uncovered.join(", ")} needs a fresh audit of its implementation in the design session`,
				action:
					`continue "${uncovered[0]}" with role: "audit", send the finished work and ` +
					"verification evidence, then cite the approved audit's consult id",
			};
		}
		if (verified.has(consultId)) return undefined;
		return {
			kind: "design",
			reason: `${consultId} is not the linked audit for ${plans.join(", ")}`,
			action: `cite ${[...verified].join(", ")}, the fresh approved audit of ${plans.join(", ")}`,
		};
	}

	/** Whether a plan has no resumable owner: a pi owner stays resumable,
	 *  and a CLI owner counts only while it serves. */
	private ownerGone(planId: string, serving: readonly ConsultantName[]): boolean {
		const owners = this.consulted.get(planId) ?? [];
		return owners.length > 0 && owners.every((name) => !serving.includes(name));
	}

	/** The consult's every answerable participant expired: no verdict can
	 *  come. */
	private outOfAgent(consultId: string): RunParticipant[] | undefined {
		const names = this.consulted.get(consultId) ?? [];
		if (names.length === 0) return undefined;
		return names.every((name) => this.expired.has(name) || this.unavailable.has(name))
			? names
			: undefined;
	}

	/** Tell the agent once per distinct refusal what still closes the cycle. */
	private nudge(ctx: ExtensionContext, refusal: Refusal): void {
		this.notify(ctx, `pi-consult: cycle marked complete, but ${refusal.reason}; the cycle stays open.`, "warning");
		const content = `pi-consult: the consultation cycle is still open: ${refusal.reason}. Next: ${refusal.action}.`;
		if (!this.pi || content === this.nudged) return;
		// Record first so a throwing API can never send the same note twice.
		this.nudged = content;
		this.persist();
		this.pi.sendMessage(
			{ customType: ConsultCycle.NUDGE, content, display: false },
			refusal.kind === "owed" ? { deliverAs: "nextTurn" } : { deliverAs: "followUp", triggerTurn: true },
		);
	}

	private load(ctx: ExtensionContext): void {
		const pi = this.pi;
		if (!pi) return;
		this.live = ctx;
		const data = ConsultCycle.latest(ctx);
		this.open = data?.holding === true && this.active();
		// A fresh process cannot receive a delivery for a run it did not
		// start, so a persisted obligation with no live owner is dropped:
		// only a hosted auditor, which is re-read from the comms log, and an
		// obligation this process engaged can still be settled.
		const auditors = new Set(data?.auditors ?? []);
		this.owed = new Set(
			(data?.owed ?? []).filter((id) => auditors.has(id) || this.owned.has(id)),
		);
		this.consulted = new Map(Object.entries(data?.consulted ?? {}));
		this.verifiedFallbackApprovals = new Set(data?.verifiedFallbackApprovals ?? []);
		this.approved = ConsultCycle.approvals(
			data?.approved,
			this.verifiedFallbackApprovals,
			this.consulted,
		);
		this.planByConsult = new Map(Object.entries(data?.planByConsult ?? {}));
		// An approved audit of an active plan stays fresh across a reload, so
		// the plan it verified is not stranded; legacy or unverified pi
		// approvals never regain freshness.
		const plans = this.activePlans();
		this.fresh = new Set(
			(data?.fresh ?? []).filter(
				(id) =>
					this.owed.has(id) ||
					(this.approved.has(id) && plans.includes(this.planByConsult.get(id) ?? "")),
			),
		);
		this.failures = new Map(Object.entries(data?.failures ?? {}) as Array<[ConsultantName, number]>);
		this.expired = new Set(data?.expired ?? []);
		this.unavailable = new Set(data?.unavailable ?? []);
		this.auditors = auditors;
		this.independent = new Set(data?.independent ?? []);
		this.auditorSessions = new Map(Object.entries(data?.auditorSessions ?? {}));
		this.auditFailed = data?.auditFailed === true;
		this.nudged = data?.nudged;
		this.spawns.clear();
		this.stops.clear();
		this.lastMessage = undefined;
	}

	private persist(): void {
		const data: CycleEntry = {
			holding: this.open,
			owed: [...this.owed],
			fresh: [...this.fresh],
			approved: [...this.approved],
			planByConsult: Object.fromEntries(this.planByConsult),
			verifiedFallbackApprovals: [...this.verifiedFallbackApprovals],
			failures: Object.fromEntries(this.failures),
			expired: [...this.expired],
			unavailable: [...this.unavailable],
			auditors: [...this.auditors],
			independent: [...this.independent],
			auditorSessions: Object.fromEntries(this.auditorSessions),
			auditFailed: this.auditFailed,
			consulted: Object.fromEntries(this.consulted),
			nudged: this.nudged,
		};
		this.pi?.appendEntry(ConsultCycle.ENTRY, data);
	}

	private active(): boolean {
		return this.config.enabled && CONSULTANT_NAMES.some((name) => this.config.consultant(name).enabled);
	}

	private notify(ctx: ExtensionContext | undefined, text: string, type: "info" | "warning"): void {
		if (ctx?.hasUI) ctx.ui.notify(text, type);
	}

	/** The last persisted entry on the branch, validated; undefined when absent. */
	private static latest(ctx: ExtensionContext): Partial<CycleEntry> | undefined {
		const branch = ctx.sessionManager.getBranch() as unknown as Array<Record<string, unknown>>;
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry?.type !== "custom" || entry.customType !== ConsultCycle.ENTRY) continue;
			const raw = (entry.data ?? {}) as Record<string, unknown>;
			const strings = (value: unknown): string[] =>
				Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
			const names = (value: unknown): RunParticipant[] =>
				ConsultCycle.runNames(strings(value));
			const failures: Partial<Record<ConsultantName, number>> = {};
			const rawFailures = (typeof raw.failures === "object" && raw.failures !== null ? raw.failures : {}) as Record<string, unknown>;
			for (const name of ConsultCycle.NAMES) {
				const count = rawFailures[name];
				if (typeof count === "number" && Number.isFinite(count) && count > 0) failures[name] = Math.floor(count);
			}
			return {
				holding: raw.holding === true,
				owed: strings(raw.owed),
				fresh: strings(raw.fresh),
				approved: strings(raw.approved),
				planByConsult: ConsultCycle.plans(raw.planByConsult),
				verifiedFallbackApprovals: strings(raw.verifiedFallbackApprovals),
				failures,
				expired: names(raw.expired),
				unavailable: names(raw.unavailable),
				auditors: strings(raw.auditors),
				independent: strings(raw.independent),
				auditorSessions: ConsultCycle.auditorSessionsFrom(raw.auditorSessions),
				auditFailed: raw.auditFailed === true,
				consulted: ConsultCycle.consulted(raw.consulted),
				nudged: typeof raw.nudged === "string" ? raw.nudged : undefined,
			};
		}
		return undefined;
	}

	/** Persisted plan links, keeping only well-formed non-empty entries. */
	private static plans(value: unknown): Record<string, string> {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
		const out: Record<string, string> = {};
		for (const [id, planId] of Object.entries(value as Record<string, unknown>)) {
			if (id.trim() && typeof planId === "string" && planId.trim()) out[id] = planId;
		}
		return out;
	}

	/** The persisted run names, the native participant included, so a
	 *  pi-served consult stays answerable across a reload. */
	private static runNames(value: readonly string[]): RunParticipant[] {
		const names: ConsultantName[] = [];
		for (const name of value) {
			const mapped = name === "fallback" ? NATIVE_CONSULTANT : name;
			if ((CONSULTANT_NAMES as readonly string[]).includes(mapped)) {
				names.push(mapped as ConsultantName);
			}
		}
		return [...new Set(names)];
	}

	/** Persisted consult→run maps, keeping only well-formed non-empty entries. */
	private static consulted(value: unknown): Record<string, RunParticipant[]> {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
		const out: Record<string, RunParticipant[]> = {};
		for (const [id, names] of Object.entries(value as Record<string, unknown>)) {
			if (!Array.isArray(names)) continue;
			const valid = ConsultCycle.runNames(
				names.filter((name): name is string => typeof name === "string"),
			);
			if (valid.length > 0) out[id] = valid;
		}
		return out;
	}

	private static isAudit(task: unknown): boolean {
		if (typeof task !== "string") return false;
		const first = task.split("\n").find((line) => line.trim() !== "")?.trim() ?? "";
		return ConsultCycle.AUDIT_HEADER.test(first);
	}

	private static auditorId(event: { structuredContent?: unknown; details?: unknown }): string | undefined {
		const answer = (event.structuredContent ??
			(event.details as { answer?: unknown } | undefined)?.answer) as
			{ status?: unknown; agent?: { agentId?: unknown } } | undefined;
		const id = answer?.agent?.agentId;
		return answer?.status === "spawned" && typeof id === "string" && id.trim()
			? id.trim()
			: undefined;
	}

	/** The spawned session's name, which is what `session_stop` takes. */
	private static auditorSession(event: { structuredContent?: unknown; details?: unknown }): string | undefined {
		const answer = (event.structuredContent ??
			(event.details as { answer?: unknown } | undefined)?.answer) as
			{ status?: unknown; session?: { name?: unknown } } | undefined;
		const name = answer?.session?.name;
		return answer?.status === "spawned" && typeof name === "string" && name.trim()
			? name.trim()
			: undefined;
	}

	/** Persisted auditor sessions, keeping only well-formed entries. */
	private static auditorSessionsFrom(value: unknown): Record<string, AuditorSession> {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
		const out: Record<string, AuditorSession> = {};
		for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
			const entry = raw as { name?: unknown; ended?: unknown } | null;
			const name = entry?.name;
			if (!id.trim() || typeof name !== "string" || !name.trim()) continue;
			out[id] = { name: name.trim(), ended: entry?.ended === true };
		}
		return out;
	}

	private static approves(answer: string | undefined): boolean {
		if (!answer) return false;
		return ConsultCycle.VERDICT.test(ConsultCycle.audited(answer) ?? "");
	}

	/** The approvals a reload may keep: a CLI consultant's answer stands on
	 *  its own, while a pi answer's stands only on proof recorded beside it.
	 *  Legacy saves carry no proof, so their pi approvals lapse. */
	private static approvals(
		approved: readonly string[] | undefined,
		verified: ReadonlySet<string>,
		consulted: ReadonlyMap<string, readonly RunParticipant[]>,
	): Set<string> {
		const kept = new Set<string>();
		for (const consultId of approved ?? []) {
			const served = consulted.get(consultId) ?? [];
			if (served.includes(NATIVE_CONSULTANT) && !verified.has(consultId)) continue;
			kept.add(consultId);
		}
		for (const consultId of verified) kept.add(consultId);
		return kept;
	}

	/** The final plain line, only when a passing convention audit plainly precedes it. */
	private static audited(text: string): string | undefined {
		const [audit, last] = ConsultCycle.classify(text).slice(-2);
		if (audit?.kind !== "plain" || last?.kind !== "plain") return undefined;
		return ConsultCycle.CONVENTIONS.test(audit.text) ? last.text : undefined;
	}

	/** The last plain line of a final, tool-free assistant message. */
	private static finalLine(message: unknown): string | undefined {
		const record = message as { role?: string; content?: unknown };
		if (record?.role !== "assistant" || !Array.isArray(record.content)) return undefined;
		if (record.content.some((part) => (part as { type?: string })?.type === "toolCall")) return undefined;
		return ConsultCycle.lastPlain(ConsultCycle.assistantText(message));
	}

	private static assistantText(message: unknown): string {
		const record = message as { role?: string; content?: unknown };
		if (record?.role !== "assistant" || !Array.isArray(record.content)) return "";
		return record.content
			.filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
			.map((part) => part.text)
			.join("\n");
	}

	/** Classify every non-blank line by Markdown context; nothing is dropped. */
	private static classify(text: string): SourceLine[] {
		const out: SourceLine[] = [];
		let fence: { char: string; length: number } | undefined;
		let quoted = false;
		for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
			const line = raw.replace(/\t/g, "    ");
			const body = line.trim();
			const indent = line.length - line.trimStart().length;
			if (fence) {
				const close = indent <= 3 ? body.match(/^(`{3,}|~{3,})$/) : null;
				if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = undefined;
				if (body) out.push({ text: body, kind: "fence" });
				continue;
			}
			if (body === "") {
				quoted = false;
				continue;
			}
			if (indent <= 3) {
				const open = body.match(/^(`{3,}|~{3,})(.*)$/);
				if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
					fence = { char: open[1][0], length: open[1].length };
					quoted = false;
					out.push({ text: body, kind: "fence" });
					continue;
				}
				if (body.startsWith(">")) {
					quoted = true;
					out.push({ text: body, kind: "quote" });
					continue;
				}
			}
			if (quoted) out.push({ text: body, kind: "quote" });
			else if (indent >= 4) out.push({ text: body, kind: "indented" });
			else out.push({ text: body, kind: "plain" });
		}
		return out;
	}

	/** Plain lines anywhere: where a pi disclosure line may sit. */
	private static plainLines(text: string): string[] {
		return ConsultCycle.classify(text)
			.filter((line) => line.kind === "plain")
			.map((line) => line.text);
	}

	/** The final non-blank source line, only when it is plain. */
	private static lastPlain(text: string): string | undefined {
		const last = ConsultCycle.classify(text).at(-1);
		return last?.kind === "plain" ? last.text : undefined;
	}

	/** Whether a logged message kind carries an auditor's report. */
	private static reports(kind: unknown): boolean {
		return typeof kind === "string"
			&& ConsultCycle.REPORT_KINDS.includes(kind);
	}
}
