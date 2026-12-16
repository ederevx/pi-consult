/**
 * pi-consult — the pi consultant adapter.
 *
 * Owns the in-process conversation with the configured pi model: model
 * resolution from the invoking session's snapshot, the private transcript
 * that a continuation resumes, and the evidence and usage mapping that turns
 * one native outcome into an ordinary consultant result.
 */

import type { Message } from "@earendil-works/pi-ai";

import type { ArtifactStore } from "../artifact-store.ts";
import type { BriefComposer } from "../brief-composer.ts";
import type { PiSettings } from "../consult-config.ts";
import {
	NATIVE_CONSULTANT,
	type Consultant,
	type ConsultantAvailability,
	type ConsultantResult,
	type ConsultRequest,
	type NativeErrorCode,
	type NativeMetadata,
	type ReasoningLevel,
	type RunStatus,
} from "../contracts.ts";
import { NativeConsultant, type NativeOutcome, type NativeStream } from "../native-consultant.ts";
import { PiModels, type BoundEnvironment, type PiModelChoice } from "../pi-models.ts";

export interface PiConsultantDeps {
	settings: PiSettings;
	models: PiModels;
	artifacts: ArtifactStore;
	composer: BriefComposer;
	/** A saved conversation, validated; undefined when missing or malformed. */
	conversation(path: string): Promise<unknown[] | undefined>;
	/** The latest session's snapshot, for the availability probe only. */
	environment(): BoundEnvironment | undefined;
	/** Builds the conversation over one registry; tests substitute it. */
	native?(registry: NativeStream, systemPrompt: () => string): NativeConsultant;
}

export class PiConsultant implements Consultant {
	static readonly NO_MODEL =
		"no pi model resolves in this session (set pi.model, or a pi default model in scope)";
	readonly name = NATIVE_CONSULTANT;

	private readonly deps: PiConsultantDeps;

	constructor(deps: PiConsultantDeps) {
		this.deps = deps;
	}

	async probe(): Promise<ConsultantAvailability> {
		const env = this.deps.environment();
		const choice = env ? this.deps.models.resolve(env, this.deps.settings.model) : undefined;
		return choice
			? { name: this.name, available: true, version: choice.value }
			: { name: this.name, available: false, error: PiConsultant.NO_MODEL };
	}

	async resumable(sessionId: string): Promise<boolean> {
		return (await this.deps.conversation(sessionId)) !== undefined;
	}

	async consult(request: ConsultRequest, signal?: AbortSignal): Promise<ConsultantResult> {
		const env = request.environment as BoundEnvironment | undefined;
		const registry = env?.modelRegistry as unknown as NativeStream | undefined;
		// request.model is the explicit override, the session's pinned model, or pi.model.
		const choice = env && registry ? this.deps.models.resolve(env, request.model) : undefined;
		if (!registry || !choice) return this.failure(request, "unavailable", PiConsultant.NO_MODEL);
		let history: Message[] | undefined;
		if (request.resumeSessionId) {
			history = (await this.deps.conversation(request.resumeSessionId)) as Message[] | undefined;
			if (!history) {
				return this.failure(request, "error", "the saved pi conversation is missing or malformed");
			}
		}
		const { reasoning, warnings } = this.reasoning(choice);
		const native = this.conversationFor(registry, request.role);
		const outcome = await native.consult(
			choice.model,
			history ? PiConsultant.continuation(history, request.brief) : request.brief,
			request.conversationPath,
			signal ?? new AbortController().signal,
			{
				timeoutMs: request.timeoutMs,
				reasoning,
				maxRounds: this.deps.settings.maxRounds,
				cwd: request.cwd,
				onStep: (line) => {
					request.onActivity?.();
					request.onProgress?.(`${this.name}: ${line}`);
				},
			},
			history,
		);
		return this.result(native, outcome, choice, warnings);
	}

	private reasoning(choice: PiModelChoice): {
		reasoning?: ReasoningLevel;
		warnings: string[];
	} {
		const warnings: string[] = [];
		const configured = this.deps.settings.reasoning;
		const reasoning = configured && PiModels.levels(choice.model).includes(configured)
			? configured
			: undefined;
		if (configured && !reasoning) {
			warnings.push(
				`configured reasoning level '${configured}' is not supported by ` +
					`${choice.value}; using the model default`,
			);
		}
		return { reasoning, warnings };
	}

	private conversationFor(registry: NativeStream, role: ConsultRequest["role"]): NativeConsultant {
		if (this.deps.native) {
			return this.deps.native(registry, () => this.deps.composer.contextPrompt(role));
		}
		return new NativeConsultant({
			registry,
			artifacts: this.deps.artifacts,
			systemPrompt: () => this.deps.composer.contextPrompt(role),
		});
	}

	private result(
		native: NativeConsultant,
		outcome: NativeOutcome,
		choice: PiModelChoice,
		warnings: string[],
	): ConsultantResult {
		const slash = choice.value.indexOf("/");
		const selected = {
			provider: choice.value.slice(0, slash),
			id: choice.value.slice(slash + 1),
		};
		return {
			consultant: this.name,
			native: native.metadata(outcome, selected),
			status: outcome.status,
			sessionId: outcome.conversationPath,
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
			errorCode: outcome.errorCode,
			warnings,
		};
	}

	private failure(
		request: ConsultRequest,
		status: RunStatus,
		error: string,
		errorCode?: NativeErrorCode,
	): ConsultantResult {
		return {
			consultant: this.name,
			status,
			sessionId: request.resumeSessionId,
			answer: "",
			partial: false,
			durationMs: 0,
			exitCode: null,
			error,
			errorCode,
			warnings: [],
		};
	}

	private static continuation(history: readonly Message[], brief: string): string {
		const earlier = NativeConsultant.readHistory(history);
		const verified = earlier.length === 0
			? "The earlier run of this conversation verified no files."
			: `The earlier run of this conversation verified: ${JSON.stringify(earlier)}.`;
		return [
			verified,
			"That verification belongs to the tree as it was then, and does not license this answer.",
			"Read the files this brief is about, in this invocation, before you answer.",
			"",
			brief,
		].join("\n");
	}
}
