/**
 * pi-consult — the fallback takeover decision and service.
 *
 * One owner for whether a finished primary fan-out hands the consultation
 * to the native fallback, and for running it: the configured enablement, the
 * failure classes eligible for takeover (a timeout or an abort never is),
 * the live model resolution, and the single native conversation that
 * results. It runs once per invocation and never cascades past it.
 */

import type { ConsultRequest, ConsultRole, ConsultantResult, FallbackMetadata, RunParticipant } from "./contracts.ts";
import type { ConsultPaths } from "./artifact-store.ts";
import { FallbackEvidence } from "./fallback-evidence.ts";
import { FallbackModels } from "./fallback-models.ts";
import type { FallbackSettings } from "./consult-config.ts";
import type { FailureClassifier } from "./failure-classifier.ts";
import type { NativeConsultant } from "./native-consultant.ts";

/** Everything one takeover needs, bound to the invocation it serves. */
export interface FallbackContext {
	consultId: string;
	brief: string;
	paths: ConsultPaths;
	/** The consultation's working directory: the root every native read stays under. */
	cwd: string;
	requests: readonly ConsultRequest[];
	results: readonly ConsultantResult[];
	signal: AbortSignal;
	/** The session that started the invocation; its scope binds the models. */
	environment: object;
	/** What this invocation asks the consultant to do; absent reads as audit. */
	role: ConsultRole;
	/** A continuation resumes this transcript under the saved selection. */
	resume?: { metadata: FallbackMetadata; messages: unknown[] };
	/** The request timeout that bounds the whole native loop. */
	timeoutMs: number;
}

/** How one fallback service call starts: after failures, or as a resume. */
export type NativeStart =
	| { kind: "takeover"; results: readonly ConsultantResult[] }
	| { kind: "resume"; metadata: FallbackMetadata; messages: unknown[] };

export interface FallbackServiceDeps {
	settings: () => FallbackSettings;
	models: () => FallbackModels | undefined;
	/** Builds the consultant bound to one invocation's environment and role. */
	native: (environment: object, role: ConsultRole) => NativeConsultant | undefined;
	classifier: FailureClassifier;
}

export class NativeFallbackService {
	private readonly deps: FallbackServiceDeps;

	constructor(deps: FallbackServiceDeps) {
		this.deps = deps;
	}

	/**
	 * Serve the fallback for one finished fan-out or continuation resume, or
	 * undefined when it does not apply. One conversation, one decision, no
	 * cascade.
	 */
	async takeover(context: FallbackContext & NativeStart): Promise<ConsultantResult | undefined> {
		const settings = this.deps.settings();
		if (!settings.enabled) return undefined;
		// Fallback fires only when every requested consultant ran to an eligible
		// failure: never while one has not produced a terminal result, never
		// when one succeeded. Disabled consultants never become targets, so the
		// requested set is the enabled set.
		const exhausted = context.results.length > 0 && context.results.every(
			(result) => NativeFallbackService.eligible(result, this.deps.classifier));
		const fallbackFor = context.kind === "resume"
			? context.metadata.fallbackFor
			: !exhausted
				? []
				: context.results.map((result) => result.consultant as Exclude<RunParticipant, "fallback">);
		if (fallbackFor.length === 0) return undefined;
		const models = this.deps.models();
		const native = this.deps.native(context.environment, context.role);
		if (!models || !native) return undefined;
		// A resume pins the saved selection; a takeover resolves the live one.
		const choice = context.kind === "resume"
			? models.resolve(context.environment as never, `${context.metadata.selectedProvider}/${context.metadata.selectedModel}`)
			: models.resolve(context.environment as never, settings.model);
		if (!choice) return undefined;
		const selected = {
			provider: choice.value.slice(0, choice.value.indexOf("/")),
			id: choice.value.slice(choice.value.indexOf("/") + 1),
		};
		// The reasoning level is read live from settings, unlike the pinned
		// resume model: a continuation takes the level configured now. A level
		// the resolved model does not support is dropped with a warning, never
		// guessed down to another level.
		const warnings: string[] = [];
		const reasoning = settings.reasoning
			&& FallbackModels.levels(choice.model).includes(settings.reasoning)
			? settings.reasoning
			: undefined;
		if (settings.reasoning && !reasoning) {
			warnings.push(
				`configured reasoning level '${settings.reasoning}' is not supported by ` +
					`${choice.value}; using the model default`,
			);
		}

		const outcome = await native.consult(
			choice.model,
			context.kind === "resume"
				? NativeFallbackService.continuation(context.metadata.verification, context.brief)
				: context.brief,
			context.paths,
			context.signal,
			{
				timeoutMs: context.timeoutMs,
				reasoning,
				maxRounds: settings.maxRounds,
				cwd: context.cwd,
			},
			context.kind === "resume" ? (context.messages as never) : undefined,
		);
		return {
			consultant: "fallback",
			fallback: native.metadata(outcome, fallbackFor, selected),
			status: outcome.status === "ok"
				? "ok"
				: outcome.status === "aborted"
					? "aborted"
					: outcome.status === "timeout"
						? "timeout"
						: outcome.status === "unavailable"
							? "unavailable"
							: "error",
			errorCode: outcome.errorCode,
			answer: outcome.answer,
			partial: outcome.status !== "ok" && outcome.status !== "unavailable",
			durationMs: outcome.durationMs,
			exitCode: null,
			usage: {
				inputTokens: outcome.usage?.inputTokens,
				outputTokens: outcome.usage?.outputTokens,
				costUsd: outcome.usage?.costUsd,
			},
			error: outcome.error,
			warnings,
		};
	}

	// The message a continuation opens with: what the earlier run verified is
	// history, and this invocation must verify the tree it is asked about. The
	// transcript alone would let a remembered read pass for a fresh one.
	private static continuation(verification: unknown, brief: string): string {
		const earlier = FallbackEvidence.valid(verification)?.paths ?? [];
		const history = earlier.length === 0
			? "The earlier run of this conversation verified no files."
			: `The earlier run of this conversation verified: ${JSON.stringify(earlier)}.`;
		return [
			history,
			"That verification belongs to the tree as it was then, and does not license this answer.",
			"Read the files this brief is about, in this invocation, before you answer.",
			"",
			brief,
		].join("\n");
	}

	/** Whether one failed primary result may hand its work to the fallback. */
	private static eligible(result: ConsultantResult, classifier: FailureClassifier): boolean {
		if (result.status === "unavailable" || result.status === "auth") return true;
		if (result.status !== "error" || !result.error) return false;
		const kind = classifier.classifyText(result.error);
		return kind === "quota" || kind === "auth" || kind === "rate_limited";
	}
}
