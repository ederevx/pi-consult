/**
 * pi-consult — the `consult` tool.
 *
 * Orchestrates one consultation: validate the request, screen the brief,
 * persist it, start the invocation under the supervisor, and watch it in the
 * foreground. Escape or a queued user message detaches the call — the tool
 * returns immediately and the consultation keeps running, delivered when it
 * finishes.
 */

import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionAPI,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { Type } from "typebox";

import type {
	ConsultDetails,
	ConsultReceipt,
	ConsultRole,
	ConsultTarget,
	ConsultantName,
	ConsultantResult,
} from "./contracts.ts";
import { CONSULTANT_NAMES, NATIVE_CONSULTANT } from "./contracts.ts";
import { NativeEvidence } from "./native-evidence.ts";
import type { ConsultCycle } from "./consult-cycle.ts";
import type { AnswerFormatter } from "./answer-formatter.ts";
import type { ArtifactStore, ConsultPaths } from "./artifact-store.ts";
import type { BriefComposer } from "./brief-composer.ts";
import type { ConsultConfig } from "./consult-config.ts";
import type { ConsultBalancer } from "./consult-balancer.ts";
import type { ConsultForeground, ForegroundOutcome } from "./consult-foreground.ts";
import { ConsultCallView } from "./consult-call-view.ts";
import { ConsultPathsValidator } from "./consult-paths.ts";
import { ConsultStepCards, type ConsultStartInfo, type ConsultStepData } from "./consult-step-cards.ts";
import { ConsultStepRenderer } from "./consult-step-renderer.ts";
import type { ConsultIndex } from "./consult-index.ts";
import type { ConsultRecordStore } from "./consult-record-store.ts";
import type { ConsultInvocation, InvocationRequestSpec, InvocationSpec } from "./consult-invocation.ts";
import type { BoundEnvironment } from "./pi-models.ts";
import type { ConsultSupervisor } from "./consult-supervisor.ts";
import { ConsultResultView } from "./consult-result-view.ts";
import type { BranchEntry, ReceiptLedger } from "./receipt-ledger.ts";
import type { SecretScreen } from "./secret-screen.ts";
import type { SessionIdentity } from "./session-identity.ts";

/** The `consult` tool's parameters. */
export interface ConsultParams {
	target?: ConsultTarget;
	brief: string;
	files?: string[];
	continue?: string;
	/** What this call asks the consultant to do; absent reads as audit. */
	role?: ConsultRole;
	model?: string;
	/** Per-consultant timeout, in seconds. */
	timeoutSeconds?: number;
	/** Block the call until the consultant answers; omitted returns at once. */
	wait?: boolean;
	/** Retired: the call returns at once now. Honors its old meaning. */
	background?: boolean;
	contains_no_secrets: true;
}

/** Everything the tool composes. */
export interface ConsultToolDeps {
	config: ConsultConfig;
	ledger: ReceiptLedger;
	index: ConsultIndex;
	artifacts: ArtifactStore;
	/** The session in effect; cards outliving the call never land in another one. */
	identity?: SessionIdentity;
	records: ConsultRecordStore;
	screen: SecretScreen;
	composer: BriefComposer;
	formatter: AnswerFormatter;
	supervisor: ConsultSupervisor;
	foreground: ConsultForeground;
	/** The consultation cycle; opened by a consult, settled by its receipt. */
	cycle?: ConsultCycle;
	/** Snapshots the session that starts an invocation: registry, copied
	 *  scope, and default model, read once through the live API. */
	bindEnvironment?: (ctx: ExtensionToolContext) => BoundEnvironment;
	/** Ranks enabled consultants and tracks their assigned order. */
	balancer: Pick<ConsultBalancer, "rank" | "servable" | "assign">;
	/** Whether a saved session can be resumed; absent means always. */
	resumable?: (name: ConsultantName, sessionId: string) => Promise<boolean>;
}

/** A resolved continuation request. */
interface Continuation {
	consultId: string;
	/** The checkout the continued invocation worked in. */
	cwd: string;
	resumeFor: Map<ConsultantName, { sessionId: string; cwd: string; model?: string }>;
	/** Who an automatic continuation resumes, in run order. */
	owners: ConsultantName[];
	/** Legacy: a CLI a pre-0.31 native fallback replaced -> the native consultant. */
	aliases: Map<ConsultantName, ConsultantName>;
	/** The design plan this continuation carries, when it is one. */
	designPlanId?: string;
}

export class ConsultTool {
	private static readonly SUSPECT_FILE =
		/(^|[\\/])(?:\.env|id_[^\\/]*|credentials[^\\/]*)(?:$|[.\\/])|\.(?:pem|key|p12|pfx|jks)$|(^|[\\/])\.(?:ssh|aws|gnupg)(?:$|[\\/])/i;
	private static readonly MAX_SCREEN_BYTES = 512 * 1024;
	private readonly deps: ConsultToolDeps;
	private readonly paths = new ConsultPathsValidator();
	private readonly confirmedSessions = new Set<string>();
	private readonly callView = new ConsultCallView();
	private readonly resultView = new ConsultResultView();
	private readonly stepRenderer = new ConsultStepRenderer();
	private append?: (customType: string, data: ConsultStepData) => void;

	constructor(deps: ConsultToolDeps) {
		this.deps = deps;
	}

	/** Whether this call waits for the answer. Waiting is opt-in: an omitted
	 *  `wait` returns at once, and the retired `background` flag keeps its
	 *  old meaning for a caller that still passes it. */
	private static waits(params: ConsultParams): boolean {
		return params.wait === true || params.background === false;
	}

	/** Register the tool with pi. */
	register(pi: ExtensionAPI): void {
		this.append = (customType, data) => pi.appendEntry(customType, data);
		pi.registerEntryRenderer(ConsultStepCards.ENTRY, (entry, options, theme) =>
			this.stepRenderer.render(entry, options, theme));
		pi.registerTool({
			name: "consult",
			label: "consult",
			description:
				"Send a self-contained implementation brief to a consultant " +
				`(${CONSULTANT_NAMES.join(", ")}, or both; omit target to let the balancer choose) and return its answer. CLIs run as external processes and pi runs in-process with the configured pi model. You choose which ` +
				"consultant(s) and how many consults to run; consult as often as useful. " +
				"Offload thinking work (evaluation, audit, investigation) rather than " +
				"working it out alone. Prefer a single consultant for most tasks: use " +
				"target 'both' only when " +
				"the task demands two independent perspectives or cross-validation. " +
				"The answer is the plan of record: verify its claims rather than repeating " +
				"its investigation, and carry every doubt and every roadblock back with " +
				"continue instead of working around it. The consultant also verifies the " +
				"finished work, audits it against the conventions you brief, and ends " +
				"with a convention audit line and a verdict line: send the evidence back " +
				"with continue. Never audit consultant work yourself: when every " +
				"consultant has expired, a fresh agent spawned through agent-comms " +
				"audits it, and you " +
				"audit only on the user's explicit request, saying so. " +
				"consultants advise only; pi executes every change. Use `files` to " +
				"point a consultant at paths it should read itself instead of pasting " +
				"contents. Pass the returned consult id as `continue` to keep talking to " +
				"the same consultant session. The call returns at once and the " +
				"consultation runs in the background; its full result is delivered to " +
				"this session as a message when it finishes — keep working and do not " +
				"poll for it. Pass `wait: true` to block this call until the answer " +
				"arrives (Escape or a queued message still detaches a waited call " +
				"instead of cancelling it). Never include secrets in a brief.",
			parameters: Type.Object({
				target: Type.Optional(
					Type.Union(
						[
							...CONSULTANT_NAMES.map((name) => Type.Literal(name)),
							Type.Literal("auto"),
							Type.Literal("both"),
						],
						{
							description:
								"Omit (or 'auto') to let pi-consult's load balancer pick the least-busy " +
								"consultant that can serve; name one of " +
								`${CONSULTANT_NAMES.join(", ")} to pin it; 'both' runs two different ` +
								"consultants the balancer picks, only for tasks that demand two independent " +
								"perspectives. A continuation returns to the consultant that owns it.",
						},
					),
				),
				brief: Type.String({
					minLength: 1,
					description:
						"A self-contained question: goal, constraints, relevant file paths, " +
						"and what you want back. No secrets.",
				}),
				contains_no_secrets: Type.Literal(true, {
					description:
						"Attest that this brief contains no credentials, tokens, keys, " +
						"passwords, or private personal data.",
				}),
				files: Type.Optional(
					Type.Array(Type.String(), {
						maxItems: 50,
						description:
							"Paths (relative to the working directory) the consultant should read itself.",
					}),
				),
				continue: Type.Optional(
					Type.String({
						description:
							"Continue a prior consult: its consult id (e.g. 'c-3f9a1b') or 'last'.",
					}),
				),
				role: Type.Optional(
					Type.Union([Type.Literal("design"), Type.Literal("audit")], {
						description:
							'"design" produces or revises a plan of record and requires a single target. ' +
							'"audit" is the default for every call, including continuations. ' +
							'Pass continue with role "audit" to verify implementation in the same session.',
					}),
				),
				model: Type.Optional(
					Type.String({ description: "Model override; only with a named single target." }),
				),
				timeoutSeconds: Type.Optional(
					Type.Integer({ minimum: 30, maximum: 3600, description: "Per-consultant timeout in seconds." }),
				),
				wait: Type.Optional(
					Type.Boolean({
						description:
							"Block this call until the consultant answers. Omitted, the call " +
							"returns at once with the consult id and the full result is delivered " +
							"to this session as a message when it finishes.",
					}),
				),
			}),
			annotations: { readOnlyHint: true, openWorldHint: true },
			exposure: "model-only",
			execute: async (
				toolCallId: string,
				params: ConsultParams,
				signal: AbortSignal | undefined,
				onUpdate: AgentToolUpdateCallback<ConsultDetails> | undefined,
				ctx: ExtensionToolContext,
			): Promise<AgentToolResult<ConsultDetails>> =>
				this.execute(toolCallId, params, signal, onUpdate, ctx),
			renderCall: (args, theme, context) =>
				this.callView.render(args, theme, context),
			renderResult: (result, options, theme, context) =>
				this.resultView.render(result, options, theme, context),
		});
	}

	/** Run one consultation. */
	async execute(
		toolCallId: string,
		params: ConsultParams,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<ConsultDetails> | undefined,
		ctx: ExtensionToolContext,
	): Promise<AgentToolResult<ConsultDetails>> {
		if (toolCallId.includes("/")) {
			throw new Error(
				"consult must be called directly. A nested call does not produce the " +
					"transcript receipt the acknowledgement gate reads.",
			);
		}
		if (!this.deps.config.enabled) {
			return this.failure(ctx, "pi-consult is disabled in configuration.");
		}
		const target = params.target ?? "auto";
		const role = params.role ?? "audit";
		if (
			params.model &&
			!(CONSULTANT_NAMES as readonly string[]).includes(target)
		) {
			return this.failure(ctx, "model override requires a named single target.");
		}

		this.deps.ledger.rebuild(this.entries(ctx), this.branch(ctx));
		const resolved = await this.resolveContinuation(params.continue);
		if (resolved && "refused" in resolved) return this.failure(ctx, resolved.refused);
		const continuation: Continuation | undefined = resolved;
		if (params.continue && !continuation) {
			return this.failure(ctx, `unknown consult id: ${params.continue}`);
		}
		const selected = this.selection(target, continuation);
		if ("refused" in selected) return this.failure(ctx, selected.refused);
		const targets = selected.targets;
		if (role === "design" && targets.length !== 1) {
			return this.failure(ctx, "role design requires a single target.");
		}
		for (const name of targets) {
			if (!this.deps.config.consultant(name).enabled) {
				return this.failure(ctx, `consultant "${name}" is disabled in configuration.`);
			}
		}
		if (continuation) {
			// A design plan has one owner: its audit resumes that session, and a
			// second target could not see the plan.
			if (continuation.designPlanId && targets.length !== 1) {
				return this.failure(
					ctx,
					`consult ${continuation.designPlanId} is a design plan with one owner; ` +
						"continue it with a single target.",
				);
			}
			// A design workflow is bound to the checkout its plan was made in:
			// its files and receipt must describe the same tree.
			if (
				continuation.designPlanId &&
				resolve(continuation.cwd) !== resolve(ctx.cwd)
			) {
				return this.failure(
					ctx,
					`continue design plan ${continuation.designPlanId} from its original ` +
						`working directory: ${continuation.cwd}`,
				);
			}
			// A target without a saved session would silently start fresh while
			// the result still reports continuedFrom; refuse instead.
			for (const name of targets) {
				if (continuation.resumeFor.has(name)) continue;
				return this.failure(
					ctx,
					continuation.designPlanId
						? this.designLineageRefusal(
								continuation.designPlanId,
								`consult ${continuation.designPlanId} is a design plan with one owner, ` +
									`and ${name} has no saved session to continue.`,
							)
						: `consult ${continuation.consultId} has no saved ${name} session to ` +
							"continue; omit continue to consult fresh.",
				);
			}
			for (const name of targets) {
				const saved = continuation.resumeFor.get(name)!;
				if (await this.deps.resumable?.(name, saved.sessionId) === false) {
					const detail =
						`consult ${continuation.designPlanId ?? continuation.consultId}'s ${name} ` +
						"conversation is missing or unreadable";
					return this.failure(
						ctx,
						continuation.designPlanId
							? this.designLineageRefusal(continuation.designPlanId, `${detail}.`)
							: `${detail}; it cannot be continued.`,
					);
				}
			}
		}

		const composed = this.deps.composer.compose(
			params.brief,
			params.files ?? [],
			[...targets, ...selected.reserve].includes("codex"),
			role,
		);
		const hits = this.deps.screen.scan(composed);
		if (hits.length > 0) {
			const list = hits.map((hit) => `${hit.rule} (line ${hit.line})`).join(", ");
			return this.failure(
				ctx,
				`refusing to send a brief that looks like it contains secrets: ${list}. ` +
					"Rewrite the brief without the value (refer to the file by path instead).",
			);
		}

		const fileError = await this.validateFiles(params.files ?? [], ctx.cwd);
		if (fileError) return this.failure(ctx, fileError);

		if (!(await this.confirm(ctx, targets, signal ?? ctx.signal))) {
			return this.failure(
				ctx,
				this.deps.config.confirmFirstConsult && !ctx.hasUI
					? "brief approval is enabled but no interactive UI is available. Run pi " +
						"interactively, or turn confirmFirstConsult off in /consult-settings."
					: "the user declined to send this brief to an external consultant.",
			);
		}

		const consultId = this.deps.index.nextId();
		const sessionId = this.sessionId(ctx);
		let paths: ConsultPaths;
		try {
			paths = await this.deps.artifacts.prepare(sessionId, consultId);
			await this.deps.artifacts.write(paths.brief, composed);
		} catch (error) {
			return this.failure(ctx, `could not persist the brief: ${this.message(error)}`);
		}

		const waits = ConsultTool.waits(params);
		const spec = await this.spec(
			consultId, sessionId, params, targets, selected.reserve, role, composed, continuation, paths, ctx);
		const invocation = await this.deps.supervisor.start(spec);

		this.deps.cycle?.engage(ctx, consultId);
		const steps = ctx.mode === "tui" && this.append
			? new ConsultStepCards(consultId, this.stepAppend(sessionId)) : undefined;
		steps?.start(this.startInfo(params, spec));
		const unobserve = steps ? invocation.observeSteps(steps) : () => undefined;
		let outcome: ForegroundOutcome | undefined;
		try {
			outcome = waits
				? await this.deps.foreground.wait(
					invocation,
					signal ?? ctx.signal,
					() => ctx.hasPendingMessages(),
					onUpdate,
				)
				: { status: "detached", reason: "background" };
		} finally {
			if (outcome?.status === "detached") {
				this.closeOnSettle(invocation, steps, unobserve);
			} else {
				unobserve();
			}
		}
		if (outcome?.status === "detached") {
			const details = this.deps.supervisor.pending(invocation);
			return {
				content: [{ type: "text", text: this.detachedText(details, invocation.snapshot()) }],
				details,
			};
		}
		steps?.finish();

		const receipt: ConsultReceipt = await this.deps.supervisor.receipt(invocation);
		if (invocation.state === "terminated") {
			this.deps.cycle?.settle(consultId);
		} else {
			this.deps.cycle?.settle(consultId, receipt.details, receipt.answers);
		}
		return {
			content: [
				{
					type: "text",
					text: this.deps.formatter.format(receipt.details, receipt.answers),
				},
			],
			details: receipt.details,
			isError: !receipt.details.ok,
		};
	}

	/** A detached call no longer waits, but its cards keep flowing until the
	 *  run settles; then they flush with the trailing text, which the
	 *  returned result does not carry. */
	private closeOnSettle(
		invocation: ConsultInvocation,
		steps: ConsultStepCards | undefined,
		unobserve: () => void,
	): void {
		if (!steps) return;
		void invocation.done().then(() => {
			unobserve();
			steps.detach();
		});
	}

	/** The cards' writer, refusing once pi is in another session; the
	 *  refusal closes the stream. */
	private stepAppend(
		sessionId: string,
	): (customType: string, data: ConsultStepData) => void {
		return (customType, data) => {
			const current = this.deps.identity?.get();
			if (current && current !== sessionId) throw new Error("session changed");
			this.append?.(customType, data);
		};
	}

	/** The start card's body: what this invocation was asked to do. */
	private startInfo(params: ConsultParams, spec: InvocationSpec): ConsultStartInfo {
		return {
			target: params.target ?? "auto",
			continuedFrom: spec.continuedFrom,
			cwd: spec.cwd,
			briefPath: spec.paths.brief,
			brief: params.brief,
			files: params.files ?? [],
			runs: spec.requests.map((request) => ({
				consultant: request.consultant,
				model: request.model,
				timeoutSeconds: Math.round(request.timeoutMs / 1000),
			})),
		};
	}

	private async spec(
		consultId: string,
		sessionId: string,
		params: ConsultParams,
		targets: readonly ConsultantName[],
		reserveNames: readonly ConsultantName[],
		role: ConsultRole,
		composed: string,
		continuation: Continuation | undefined,
		paths: ConsultPaths,
		ctx: ExtensionToolContext,
	): Promise<InvocationSpec> {
		const providerSessions: Partial<Record<ConsultantName, string>> = {};
		const make = (
			name: ConsultantName,
			resume: { sessionId: string; cwd: string; model?: string } | undefined,
			single: boolean,
		): InvocationRequestSpec => {
			const settings = this.deps.config.consultant(name);
			const freshSessionId = !resume && name === "claude" ? randomUUID() : undefined;
			if (freshSessionId) providerSessions[name] = freshSessionId;
			return {
				consultant: name,
				settings,
				cwd: resume?.cwd ?? ctx.cwd,
				resumeSessionId: resume?.sessionId,
				sessionId: freshSessionId,
				model: (single ? params.model : undefined) ?? resume?.model ?? settings.model,
				// The runner measures its timeout in milliseconds.
				timeoutMs: (params.timeoutSeconds ?? settings.timeoutSeconds) * 1000,
			};
		};
		const requests = targets.map((name) =>
			make(name, continuation?.resumeFor.get(name), targets.length === 1));
		const reserve = reserveNames.map((name) => make(name, undefined, false));
		return {
			consultId,
			sessionId,
			cwd: ctx.cwd,
			targets,
			brief: composed,
			systemPrompt: this.deps.composer.systemPrompt(role),
			paths,
			continuedFrom: continuation?.consultId,
			role,
			designPlanId: continuation?.designPlanId,
			requests,
			reserve,
			providerSessions,
			environment: this.deps.bindEnvironment?.(ctx) ?? { modelRegistry: undefined, scopedModels: [], defaults: {} },
			background: !ConsultTool.waits(params),
		};
	}

	private detachedText(details: ConsultDetails, snapshot: string): string {
		const returned = details.detachedBy === "background";
		const reason = details.detachedBy ?? "interrupt";
		const lines = returned
			? [
				`pi-consult: consult ${details.consultId} is running in the background; ` +
					"this call did not wait for it.",
				"Keep working now. Its full result is delivered to this session as a " +
					"steered message when it finishes - after the current tool batch and " +
					"before the next model call, or as a new turn if idle. Waiting is your " +
					"call, never automatic: do not poll for it, and continue it only after " +
					"that result arrives.",
			]
			: [
				`pi-consult: consult ${details.consultId} was interrupted (${reason}) and ` +
					"keeps running in the background.",
				"Keep working now; its full result is delivered to this session as a " +
					"message when it finishes. Continue it only after that.",
			];
		if (snapshot) lines.push("", ConsultTool.clip(snapshot, 4_000));
		return lines.join("\n");
	}

	private async resolveContinuation(
		handle: string | undefined,
	): Promise<Continuation | { refused: string } | undefined> {
		if (!handle) return undefined;
		const owned = this.deps.supervisor.get(handle);
		if (owned?.live) {
			return {
				refused: `consult ${handle} is still running; its result is delivered ` +
					"to this session when it finishes - continue it after that.",
			};
		}
		if (owned) {
			return this.continuationFrom((await this.deps.supervisor.receipt(owned)).details);
		}
		const history = this.deps.index.resolve(handle);
		if (history) return this.continuationFrom(history);
		const record = await this.deps.records.load(handle);
		return record ? this.continuationFrom(record.details) : undefined;
	}

	private async continuationFrom(
		details: ConsultDetails,
	): Promise<Continuation | { refused: string }> {
		const resumeFor = new Map<ConsultantName, { sessionId: string; cwd: string; model?: string }>();
		for (const run of details.runs) {
			if (!run.sessionId) continue;
			resumeFor.set(run.consultant, {
				sessionId: run.sessionId,
				cwd: details.cwd,
				model: run.native
					? `${run.native.selectedProvider}/${run.native.selectedModel}`
					: undefined,
			});
		}
		const withSession = details.runs.filter((run) => run.sessionId);
		let owners = withSession
			.filter((run) => run.status === "ok")
			.map((run) => run.consultant);
		if (owners.length === 0) {
			owners = withSession
				.filter(
					(run) =>
						(run.status !== "unavailable" ||
							run.errorCode === NativeEvidence.UNVERIFIED) &&
						run.status !== "auth",
				)
				.map((run) => run.consultant);
		}
		owners = [...new Set(owners)];
		const aliases = new Map<ConsultantName, ConsultantName>();
		for (const run of details.runs) {
			for (const name of run.native?.replaced ?? []) aliases.set(name, NATIVE_CONSULTANT);
		}
		const continuation: Continuation = {
			consultId: details.consultId,
			cwd: details.cwd,
			resumeFor,
			owners,
			aliases,
		};
		// A design answer delivered as a plan carries that plan forward; any
		// other continuation carries the plan it already belonged to.
		const design = details.role === "design" && details.phase === "complete" && details.ok;
		const designPlanId = design ? details.consultId : details.designPlanId;
		if (designPlanId) continuation.designPlanId = designPlanId;
		return continuation;
	}

	private designLineageRefusal(planId: string, detail: string): string {
		return (
			`${detail} The design plan ${planId} stays open: a fresh consult cannot ` +
			"verify it, and when its design session cannot serve, the independent rung " +
			"applies once every enabled consultant has expired, while an audit by pi " +
			"needs the user's explicit request."
		);
	}

	private async validateFiles(files: readonly string[], cwd: string): Promise<string | undefined> {
		for (const file of files) {
			const refused = this.paths.relativeError(file);
			if (refused) return refused;
			if (ConsultTool.SUSPECT_FILE.test(file)) {
				return `refusing to point a consultant at a file that may hold secrets: ${file}`;
			}
		}
		const hits: string[] = [];
		for (const file of files) {
			try {
				const absolute = resolve(cwd, file);
				const info = await stat(absolute);
				if (info.size > ConsultTool.MAX_SCREEN_BYTES) {
					return (
						`refusing to send: ${file} is larger than the ` +
						`${ConsultTool.MAX_SCREEN_BYTES}-byte secret-screening limit`
					);
				}
				const text = await readFile(absolute, "utf8");
				for (const hit of this.deps.screen.scan(text)) {
					hits.push(`${file}: ${hit.rule} (line ${hit.line})`);
				}
			} catch {
				// A missing file is the consultant's problem to report, not a leak.
			}
		}
		return hits.length > 0
			? `refusing to send: the listed files contain possible secrets: ${hits.join(", ")}`
			: undefined;
	}

	private async confirm(
		ctx: ExtensionToolContext,
		targets: readonly ConsultantName[],
		signal: AbortSignal | undefined,
	): Promise<boolean> {
		if (!this.deps.config.confirmFirstConsult) return true;
		if (!ctx.hasUI) return false;
		const sessionId = this.sessionId(ctx);
		if (this.confirmedSessions.has(sessionId)) return true;
		try {
			const ok = await ctx.ui.confirm(
				"Send this brief to an external consultant?",
				`Targets: ${targets.join(", ")}. The brief and any files a consultant ` +
					"reads leave this machine.",
				{ signal },
			);
			if (ok) this.confirmedSessions.add(sessionId);
			return ok;
		} catch {
			return false;
		}
	}

	private entries(ctx: ExtensionToolContext): BranchEntry[] {
		return ctx.sessionManager.getEntries() as unknown as BranchEntry[];
	}

	private branch(ctx: ExtensionToolContext): BranchEntry[] {
		return ctx.sessionManager.getBranch() as unknown as BranchEntry[];
	}

	private selection(
		target: ConsultTarget,
		continuation: Continuation | undefined,
	): { targets: ConsultantName[]; reserve: ConsultantName[] } | { refused: string } {
		if (continuation) {
			if (target === "auto") {
				return continuation.owners.length > 0
					? { targets: [...continuation.owners], reserve: [] }
					: {
						refused: `consult ${continuation.consultId} has no saved consultant session to continue; omit continue to consult fresh.`,
					};
			}
			if (target === "both") {
				return continuation.owners.length >= 2
					? { targets: continuation.owners.slice(0, 2), reserve: [] }
					: {
						refused: `consult ${continuation.consultId} has one owner; continue it without a target or with that consultant's name.`,
					};
			}
			const chosen = continuation.aliases.get(target) ?? target;
			return (CONSULTANT_NAMES as readonly string[]).includes(chosen)
				? { targets: [chosen], reserve: [] }
				: { refused: `unknown target: ${String(target)}` };
		}
		if (target === "auto" || target === "both") {
			const count = target === "both" ? 2 : 1;
			const ranking = this.deps.balancer.rank();
			if (ranking.length < count) {
				return {
					refused: ranking.length === 0
						? "no consultant is enabled in configuration."
						: `target both needs two enabled consultants; only ${ranking.join(", ")} is enabled.`,
				};
			}
			const targets = ranking.slice(0, count);
			this.deps.balancer.assign(targets);
			return {
				targets,
				reserve: ranking.slice(count).filter((name) => this.deps.balancer.servable(name)),
			};
		}
		return (CONSULTANT_NAMES as readonly string[]).includes(target)
			? { targets: [target as ConsultantName], reserve: [] }
			: { refused: `unknown target: ${String(target)}` };
	}

	private sessionId(ctx: ExtensionToolContext): string {
		try {
			const id = ctx.sessionManager.getSessionId();
			if (typeof id === "string" && id.trim()) return id.trim();
		} catch {
			// fall through
		}
		const env = process.env.PI_SESSION_ID;
		if (env && env.trim()) return env.trim();
		return `pi-${process.pid}`;
	}

	private failure(ctx: ExtensionToolContext | undefined, text: string): AgentToolResult<ConsultDetails> {
		return {
			content: [{ type: "text", text: `pi-consult: ${text}` }],
			details: {
				schema: 2,
				consultId: "-",
				phase: "complete",
				ok: false,
				cwd: ctx?.cwd ?? process.cwd(),
				briefPath: "",
				runs: [],
			},
			isError: true,
		};
	}

	private message(error: unknown): string {
		return error instanceof Error ? error.message : String(error);
	}

	private static clip(text: string, maxBytes: number): string {
		if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
		return text.slice(0, maxBytes);
	}
}
