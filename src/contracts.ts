/**
 * pi-consult — shared value types.
 *
 * Types only: this module has no runtime behavior and owns no state.
 */

/** The consultants pi-consult can drive, in declaration (dock and tie-break) order. */
export type ConsultantName = "claude" | "codex" | "pi";

/** Every consultant name, in declaration order. */
export const CONSULTANT_NAMES: readonly ConsultantName[] =
	["claude", "codex", "pi"];

/** The consultant pi-consult serves in-process with a pi model; its answers
 *  carry native metadata and must earn read evidence. */
export const NATIVE_CONSULTANT: ConsultantName = "pi";

/** A consult request's audience: one named consultant, the balancer's
 *  choice ("auto"), or two different consultants the balancer picks ("both"). */
export type ConsultTarget = ConsultantName | "auto" | "both";

/** What one consult asks the consultant to do: plan the work, or audit it. */
export type ConsultRole = "design" | "audit";

/** Who can serve one run. Legacy "fallback" records are normalized to the
 *  native consultant at every read boundary. */
export type RunParticipant = ConsultantName;

/** Reasoning effort a pi model's stream may run at (pi-ai ThinkingLevel). */
export type ReasoningLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Every reasoning level, in pi-ai's own order. */
export const REASONING_LEVELS: readonly ReasoningLevel[] =
	["minimal", "low", "medium", "high", "xhigh", "max"];

/** What a native pi consultant did in the invocation that produced its answer. */
export interface NativeVerification {
	kind: "native-read";
	/** The distinct files the invocation read successfully, in read order. */
	paths: string[];
}

/** A typed reason a native pi answer is not usable as it stands. */
export type NativeErrorCode = "native_unverified";

/** Provenance of a pi consultant run. */
export interface NativeMetadata {
	/** Evidence from the invocation that answered; absent on legacy records,
	 *  which reads as unverified. */
	verification?: NativeVerification;
	/** The configured model to resume, provider and id as selected. */
	selectedProvider: string;
	selectedModel: string;
	/** The provider and model that actually answered; may differ by routing. */
	provider: string;
	model: string;
	/** Every identity that answered, when routing moved mid-conversation. */
	servedBy?: string[];
	/** The persisted private transcript a continuation resumes. */
	conversationPath?: string;
	/** The reasoning level the conversation actually ran at, when one was reported. */
	reasoning?: ReasoningLevel;
	/** Legacy only: the CLIs a pre-0.31 native fallback replaced. */
	replaced?: ConsultantName[];
}

/** The custom-message type a delivered background result uses. */
export const RESULT_MESSAGE = "pi-consult-result";

/** The custom-message type a consultant silence wake uses. */
export const STALL_MESSAGE = "pi-consult-stall";

/** How one consultant run ended. */
export type RunStatus =
	| "ok"
	| "error"
	| "timeout"
	| "aborted"
	| "unavailable"
	| "auth";

/** Lifecycle of one consult invocation, orthogonal to its attachment. */
export type InvocationState =
	| "queued"
	| "running"
	| "completed"
	| "failed"
	| "terminated";

/** Whether a tool call is still watching the invocation it started. */
export type AttachmentState = "foreground" | "detached";

/** Why a call stopped watching a still-running invocation. A stall is a
 *  consultant that stopped producing output, not a consultant request. */
export type DetachReason = "escape" | "steer" | "wait_timeout" | "pi_request" | "stall" | "background";

/** Whether a receipt describes a finished consultation or a live one. */
export type ConsultPhase = "running" | "complete";

/** Provider-reported token/cost usage for one run, when the CLI reports it. */
export interface ConsultantUsage {
	inputTokens?: number;
	cachedInputTokens?: number;
	outputTokens?: number;
	costUsd?: number;
}

/** One consultant's outcome inside a `consult` call. */
export interface ConsultRun {
	consultant: RunParticipant;
	/** Present exactly when the run was served by the pi consultant. */
	native?: NativeMetadata;
	status: RunStatus;
	sessionId?: string;
	answerPath?: string;
	answerBytes: number;
	truncated: boolean;
	partial: boolean;
	durationMs: number;
	exitCode: number | null;
	error?: string;
	/** A typed reason the run is unusable, when its status alone is too coarse. */
	errorCode?: NativeErrorCode;
	usage?: ConsultantUsage;
	warnings: string[];
}

/**
 * The `consult` tool result's structured details. It follows the session
 * branch, so the gate and continuation lookup can be rebuilt from it.
 */
export interface ConsultDetails {
	schema: 2 | 3;
	consultId: string;
	/** `complete` carries final runs; `running` is a detachable receipt. */
	phase: ConsultPhase;
	ok: boolean;
	cwd: string;
	briefPath: string;
	continuedFrom?: string;
	/** The role this invocation ran under; absent reads as an audit. */
	role?: ConsultRole;
	/** The design plan this invocation continues: the plan audited, or the
	 *  plan a design refinement revises. */
	designPlanId?: string;
	/** Set when this call did not wait: an interrupt, or a background start. */
	detachedBy?: DetachReason;
	/** The live invocation's state, when the receipt is a running one. */
	state?: InvocationState;
	runs: ConsultRun[];
}

/** The `pre_consult` tool result's structured details. */
export interface PreConsultDetails {
	schema: 1;
	ack: {
		contractVersion: number;
		at: string;
	};
}

/** Whether a consultant CLI is present and usable. */
export interface ConsultantAvailability {
	name: ConsultantName;
	available: boolean;
	version?: string;
	error?: string;
}

/** One final or pending consult result with the answers it renders. */
export interface ConsultReceipt {
	details: ConsultDetails;
	answers: Map<RunParticipant, string>;
}

/** The durable per-invocation manifest, written before any process spawns. */
export interface RunManifest {
	schema: 1;
	consultId: string;
	sessionId: string;
	cwd: string;
	briefPath: string;
	targets: ConsultantName[];
	continuedFrom?: string;
	role?: ConsultRole;
	designPlanId?: string;
	state: InvocationState;
	startedAt: number;
	providerSessions: Partial<Record<ConsultantName, string>>;
}

/** One fully-composed request to one consultant. */
export interface ConsultRequest {
	consultant: ConsultantName;
	brief: string;
	cwd: string;
	resumeSessionId?: string;
	/** A caller-chosen id for a fresh run, so the manifest can record it early. */
	sessionId?: string;
	model?: string;
	timeoutMs: number;
	/** Role preamble for CLIs with a system-prompt flag; others inline it. */
	systemPrompt?: string;
	/** Where the CLI's own "last message" file should be written, when it supports one. */
	lastMessagePath: string;
	/** A completed activity line, already prefixed with the consultant name. */
	onProgress?: (line: string) => void;
	/** A raw stdout line arrived, parsed or not: the run is still working. */
	onActivity?: () => void;
	/** This run ended, whatever its outcome; its process stopped here. */
	onEnded?: () => void;
	/** A chunk of streamed answer text. */
	onPartial?: (text: string) => void;
	/** A complete prose message (e.g. a Codex agent message): `summary` is the
	 *  prefixed activity line the progress transcript records; `text` is the
	 *  whole message, for the transcript cards only. */
	onMessage?: (text: string, summary: string) => void;
	/** What this invocation asks for; an in-process consultant picks its preamble by it. */
	role: ConsultRole;
	/** The invoking session's snapshot (registry, scope, defaults); CLIs ignore it. */
	environment?: object;
	/** Where a consultant that keeps its own transcript persists it. */
	conversationPath: string;
}

/** One consultant's parsed answer, before it is stored or formatted. */
export interface ConsultantResult {
	consultant: RunParticipant;
	/** Present exactly when the result was served by the pi consultant. */
	native?: NativeMetadata;
	status: RunStatus;
	sessionId?: string;
	answer: string;
	partial: boolean;
	usage?: ConsultantUsage;
	durationMs: number;
	exitCode: number | null;
	error?: string;
	/** A typed reason the result is unusable, when its status alone is too coarse. */
	errorCode?: NativeErrorCode;
	warnings: string[];
}

/** One consultant adapter. */
export interface Consultant {
	readonly name: ConsultantName;
	/** The executable that carries a brief off this machine; absent for an in-process consultant. */
	readonly command?: string;
	probe(): Promise<ConsultantAvailability>;
	/** Whether a saved session can still be resumed; absent means always. */
	resumable?(sessionId: string): Promise<boolean>;
	consult(
		request: ConsultRequest,
		signal?: AbortSignal,
	): Promise<ConsultantResult>;
}
