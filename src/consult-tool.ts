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
	FallbackMetadata,
} from "./contracts.ts";
import type { ConsultCycle } from "./consult-cycle.ts";
import type { AnswerFormatter } from "./answer-formatter.ts";
import type { ArtifactStore, ConsultPaths } from "./artifact-store.ts";
import type { BriefComposer } from "./brief-composer.ts";
import type { ConsultConfig } from "./consult-config.ts";
import type { ConsultForeground, ForegroundOutcome } from "./consult-foreground.ts";
import { ConsultCallView } from "./consult-call-view.ts";
import { ConsultPathsValidator } from "./consult-paths.ts";
import { ConsultStepCards, type ConsultStartInfo, type ConsultStepData } from "./consult-step-cards.ts";
import { ConsultStepRenderer } from "./consult-step-renderer.ts";
import type { ConsultIndex } from "./consult-index.ts";
import type { ConsultRecordStore } from "./consult-record-store.ts";
import type { ConsultInvocation, InvocationRequestSpec, InvocationSpec } from "./consult-invocation.ts";
import type { FallbackContext, NativeStart } from "./native-fallback.ts";
import type { BoundEnvironment } from "./fallback-models.ts";
import type { ConsultSupervisor } from "./consult-supervisor.ts";
import { ConsultResultView } from "./consult-result-view.ts";
import type { BranchEntry, ReceiptLedger } from "./receipt-ledger.ts";
import type { SecretScreen } from "./secret-screen.ts";
import type { SessionIdentity } from "./session-identity.ts";

/** The `consult` tool's parameters. */
export interface ConsultParams {
	target: ConsultTarget;
	brief: string;
	files?: string[];
	continue?: string;
	/** What this call asks the consultant to do; absent reads as audit. */
	role?: ConsultRole;
	model?: string;
	/** Per-consultant timeout, in seconds. */
	timeoutSeconds?: number;
	/** Start and return without waiting; the result is steered back later. */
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
	/** Serves the native fallback after a failed primary fan-out, or
	 *  directly when a continuation resumes a native transcript. */
	fallback?: (
		context: FallbackContext & NativeStart,
	) => Promise<ConsultantResult | undefined>;
}

/** A resolved continuation request. */
interface Continuation {
	consultId: string;
	/** The checkout the continued invocation worked in. */
	cwd: string;
	resumeFor: Map<ConsultantName, { sessionId: string; cwd: string }>;
	/** The design plan this continuation carries, when it is one. */
	designPlanId?: string;
	/** A native fallback success this continuation resumes directly. */
	fallback?: { metadata: FallbackMetadata; messages: unknown[] };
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

	/** Register the tool with pi. */
	register(pi: ExtensionAPI): void {
		this.append = (customType, data) => pi.appendEntry(customType, data);
		pi.registerEntryRenderer(ConsultStepCards.ENTRY, (entry, options, theme) =>
			this.stepRenderer.render(entry, options, theme));
		pi.registerTool({
			name: "consult",
			label: "consult",
			description:
				"Send a self-contained implementation brief to an external consultant " +
				"(claude, codex, or both) and return its answer. You choose which " +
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
				"the same consultant session. Escape or a queued message detaches the " +
				"call instead of cancelling it: the consultation keeps running and its " +
				"full result is delivered to you as a message when it finishes; do not " +
				"poll for it. Set background true to return at once and keep working; " +
				"its result is steered back after the current tool batch. Never " +
				"include secrets in a brief.",
			parameters: Type.Object({
				target: Type.Union(
					[Type.Literal("claude"), Type.Literal("codex"), Type.Literal("both")],
					{ description: "Your choice of consultant(s); prefer a single one. 'both' runs claude and codex concurrently on the same brief - reserve it for tasks that demand two independent perspectives." },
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
					Type.String({ description: "Model override; only with a single target." }),
				),
				timeoutSeconds: Type.Optional(
					Type.Integer({ minimum: 30, maximum: 3600, description: "Per-consultant timeout in seconds." }),
				),
				background: Type.Optional(
					Type.Boolean({
						description:
							"Start the consult and return immediately so you can keep working; " +
							"its result arrives as a steered message after the current tool batch.",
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
		const targets = this.targets(params.target);
		if (targets.length === 0) return this.failure(ctx, `unknown target: ${String(params.target)}`);
		const role = params.role ?? "audit";
		if (role === "design" && targets.length !== 1) {
			return this.failure(ctx, "role design requires a single target.");
		}
		if (params.model && targets.length !== 1) {
			return this.failure(ctx, "model override requires a single target.");
		}
		for (const name of targets) {
			if (!this.deps.config.consultant(name).enabled) {
				return this.failure(ctx, `consultant "${name}" is disabled in configuration.`);
			}
		}

		const composed = this.deps.composer.compose(
			params.brief,
			params.files ?? [],
			targets.includes("codex"),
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

		this.deps.ledger.rebuild(this.entries(ctx), this.branch(ctx));
		const resolved = await this.resolveContinuation(params.continue);
		if (resolved && "refused" in resolved) return this.failure(ctx, resolved.refused);
		const continuation: Continuation | undefined = resolved;
		if (params.continue && !continuation) {
			return this.failure(ctx, `unknown consult id: ${params.continue}`);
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
			// A fallback-served consult resumes its private transcript, or
			// refuses when that transcript is gone; it never silently falls
			// back to a fresh CLI session under a continuedFrom label.
			const native = targets.every((name) =>
				continuation.fallback?.metadata.fallbackFor.includes(name));
			if (native && !continuation.fallback?.messages.length) {
				return this.failure(
					ctx,
					continuation.designPlanId
						? this.designLineageRefusal(
								continuation.designPlanId,
								`consult ${continuation.designPlanId} was served by the native fallback, ` +
									"whose transcript is missing or unreadable.",
							)
						: `consult ${continuation.consultId} was served by the native fallback, ` +
							"whose transcript is missing or unreadable; it cannot be continued.",
				);
			}
			// A target without a saved session would silently start fresh while
			// the result still reports continuedFrom; refuse instead.
			if (!native) {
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
			}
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
		// A native continuation serves every requested target itself; no CLI
		// attempt intervenes, so the spec carries the resume straight through.
		let nativeResume: { targets: readonly ConsultantName[]; metadata: FallbackMetadata; messages: unknown[] } | undefined;
		if (continuation?.fallback) {
			const saved = continuation.fallback;
			if (targets.every((name) => saved.metadata.fallbackFor.includes(name))) {
				nativeResume = { targets, metadata: saved.metadata, messages: saved.messages };
			}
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

		const spec = await this.spec(
			consultId, sessionId, params, targets, role, composed, continuation, paths, ctx, nativeResume);
		const invocation = await this.deps.supervisor.start(spec);

		this.deps.cycle?.engage(ctx, consultId);
		const steps = ctx.mode === "tui" && this.append
			? new ConsultStepCards(consultId, this.stepAppend(sessionId)) : undefined;
		steps?.start(this.startInfo(params, spec));
		const unobserve = steps ? invocation.observeSteps(steps) : () => undefined;
		let outcome: ForegroundOutcome | undefined;
		try {
			outcome = params.background
				? { status: "detached", reason: "background" }
				: await this.deps.foreground.wait(
					invocation,
					signal ?? ctx.signal,
					() => ctx.hasPendingMessages(),
					onUpdate,
				);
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
			target: params.target,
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

	// The result of a resume the gates refused: the consultation still runs,
	// and the failed run says why instead of leaving an empty receipt. It
	// names no responder and carries no evidence - the saved provenance
	// belongs to the earlier invocation, not to this one.
	static refusedResume(metadata: FallbackMetadata): ConsultantResult {
		return {
			consultant: "fallback",
			fallback: {
				...metadata,
				provider: "",
				model: "",
				servedBy: [],
				verification: undefined,
				conversationPath: undefined,
			},
			status: "unavailable",
			answer: "",
			partial: false,
			durationMs: 0,
			exitCode: null,
			error: "the native fallback is disabled or its saved model is no longer available",
			warnings: [],
		};
	}

	private async spec(
		consultId: string,
		sessionId: string,
		params: ConsultParams,
		targets: readonly ConsultantName[],
		role: ConsultRole,
		composed: string,
		continuation: Continuation | undefined,
		paths: ConsultPaths,
		ctx: ExtensionToolContext,
		nativeResume: { targets: readonly ConsultantName[]; metadata: FallbackMetadata; messages: unknown[] } | undefined,
	): Promise<InvocationSpec> {
		const providerSessions: Partial<Record<ConsultantName, string>> = {};
		const requests: InvocationRequestSpec[] = [];
		if (nativeResume) {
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
				providerSessions,
				environment: this.deps.bindEnvironment?.(ctx) ?? { modelRegistry: undefined, scopedModels: [], defaults: {} },
				// `AbortSignal.timeout` and the runner's timers take milliseconds.
				timeoutMs: params.timeoutSeconds
					? params.timeoutSeconds * 1000
					: this.deps.config.consultant(nativeResume.targets[0] ?? "claude").timeoutSeconds * 1000,
				fallback: async (context) =>
					(await this.deps.fallback?.({
						...context,
						kind: "resume" as const,
						metadata: nativeResume.metadata,
						messages: nativeResume.messages,
					})) ?? ConsultTool.refusedResume(nativeResume.metadata),
				background: params.background === true,
			};
		}
		for (const name of targets) {
			const settings = this.deps.config.consultant(name);
			const resume = continuation?.resumeFor.get(name);
			const freshSessionId = !resume && name === "claude" ? randomUUID() : undefined;
			if (freshSessionId) providerSessions[name] = freshSessionId;
			requests.push({
				consultant: name,
				settings,
				cwd: resume?.cwd ?? ctx.cwd,
				resumeSessionId: resume?.sessionId,
				sessionId: freshSessionId,
				model: params.model && targets.length === 1 ? params.model : settings.model,
				// The runner measures its timeout in milliseconds.
				timeoutMs: params.timeoutSeconds ? params.timeoutSeconds * 1000 : settings.timeoutSeconds * 1000,
			});
		}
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
			providerSessions,
			environment: this.deps.bindEnvironment?.(ctx) ?? { modelRegistry: undefined, scopedModels: [], defaults: {} },
			// A whole-run bound the runner hands to its own millisecond timer.
			timeoutMs: requests[0]?.timeoutMs ?? this.deps.config.claude.timeoutSeconds * 1000,
			fallback: continuation?.designPlanId ? undefined : this.deps.fallback,
			background: params.background === true,
		};
	}

	private detachedText(details: ConsultDetails, snapshot: string): string {
		const background = details.detachedBy === "background";
		const reason = details.detachedBy ?? "interrupt";
		const lines = background
			? [
				`pi-consult: consult ${details.consultId} is running in the background.`,
				"Do other work now; its full result is delivered to this session as a " +
					"steered message when it finishes, after the current tool batch and " +
					"before the next model call, or as a new turn if idle. Do not poll for " +
					"it, and continue it only after that.",
			]
			: [
				`pi-consult: consult ${details.consultId} was interrupted (${reason}) and keeps ` +
					"running in the background.",
				`Its full result is delivered to this session as a message when it ` +
					"finishes; continue it after that.",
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
		const resumeFor = new Map<ConsultantName, { sessionId: string; cwd: string }>();
		for (const run of details.runs) {
			if (run.sessionId) {
				resumeFor.set(run.consultant, { sessionId: run.sessionId, cwd: details.cwd });
			}
		}
		const continuation: Continuation = { consultId: details.consultId, cwd: details.cwd, resumeFor };
		// A design answer delivered as a plan carries that plan forward; any
		// other continuation carries the plan it already belonged to.
		const design = details.role === "design" && details.phase === "complete" && details.ok;
		const designPlanId = design ? details.consultId : details.designPlanId;
		if (designPlanId) continuation.designPlanId = designPlanId;
		// A verified answer and an unverified one both resume: the first keeps
		// its transcript, the second obtains the reads it never had. A saved
		// transcript that cannot be read is refused rather than replaced by an
		// empty conversation, which would silently drop the prior exchange.
		const fallback = details.runs.find(
			(run) =>
				run.consultant === "fallback"
				&& run.fallback !== undefined
				&& (run.status === "ok" || run.status === "unavailable"),
		);
		if (fallback?.fallback) {
			const messages = await this.deps.records.conversation(fallback.fallback.conversationPath);
			if (!messages) {
				return {
					refused: designPlanId
						? this.designLineageRefusal(
								designPlanId,
								"The saved native fallback transcript is missing or malformed.",
							)
						: "the saved native fallback transcript is missing or malformed; " +
							"start a new consultation",
				};
			}
			continuation.fallback = { metadata: fallback.fallback, messages };
		}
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



	private targets(target: ConsultTarget): ConsultantName[] {
		if (target === "both") return ["claude", "codex"];
		if (target === "claude" || target === "codex") return [target];
		return [];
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
