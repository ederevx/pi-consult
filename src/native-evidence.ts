/**
 * pi-consult — what makes a pi consultant answer usable.
 *
 * One owner for the evidence rule, so the receipt on disk, the session
 * history, the approval gate, and a resumed continuation cannot disagree
 * about whether a pi answer may close a consultation. The rule is evidence
 * from the invocation that answered: an `ok` pi answer without a successful
 * read is normalized to `unavailable` wherever it is read, which also covers
 * records written before the rule existed.
 */

import {
	NATIVE_CONSULTANT,
	type ConsultRun,
	type ConsultantName,
	type ConsultantResult,
	type NativeErrorCode,
	type NativeMetadata,
	type NativeVerification,
} from "./contracts.ts";

export class NativeEvidence {
	static readonly KIND: NativeVerification["kind"] = "native-read";
	static readonly UNVERIFIED: NativeErrorCode = "native_unverified";
	static readonly REASON =
		"the pi consultant produced an answer without a successful file read in this invocation";

	/** The evidence one invocation earned from the files it actually read. */
	static earned(paths: Iterable<string>): NativeVerification {
		const seen = new Set<string>();
		for (const path of paths) {
			if (typeof path === "string" && path.trim()) seen.add(path);
		}
		return { kind: NativeEvidence.KIND, paths: [...seen] };
	}

	/** A persisted verdict, accepted only in a shape this version wrote. */
	static valid(value: unknown): NativeVerification | undefined {
		if (typeof value !== "object" || value === null) return undefined;
		const record = value as { kind?: unknown; paths?: unknown };
		if (record.kind !== NativeEvidence.KIND || !Array.isArray(record.paths)) return undefined;
		const paths = record.paths.filter(
			(path): path is string => typeof path === "string" && path.trim().length > 0,
		);
		if (paths.length !== record.paths.length || paths.length === 0) return undefined;
		return { kind: NativeEvidence.KIND, paths: [...new Set(paths)] };
	}

	/** Whether this provenance carries usable evidence. */
	static verified(native: NativeMetadata | undefined): boolean {
		return NativeEvidence.valid(native?.verification) !== undefined;
	}

	/** Whether this run may supply an approval or close a consultation. */
	static usable(run: Pick<ConsultRun, "status" | "native">): boolean {
		return run.status === "ok" && NativeEvidence.verified(run.native);
	}

	/**
	 * A run as this version may read it: a pi `ok` without evidence is an
	 * unverified answer, which is unavailable rather than usable.
	 */
	static normalizeRun(run: ConsultRun): ConsultRun {
		const legacy = NativeEvidence.legacy(run);
		if (legacy.consultant !== NATIVE_CONSULTANT || legacy.status !== "ok") return legacy;
		const verification = NativeEvidence.valid(legacy.native?.verification);
		if (verification) {
			return { ...legacy, native: { ...legacy.native!, verification } };
		}
		return NativeEvidence.unavailableRun(legacy);
	}

	/** The same record for a result that has not been stored yet. */
	static normalizeResult(result: ConsultantResult): ConsultantResult {
		if (result.consultant !== NATIVE_CONSULTANT || result.status !== "ok") return result;
		const verification = NativeEvidence.valid(result.native?.verification);
		if (verification) {
			return { ...result, native: { ...result.native!, verification } };
		}
		return {
			...result,
			status: "unavailable",
			errorCode: NativeEvidence.UNVERIFIED,
			error: NativeEvidence.REASON,
			answer: "",
			partial: false,
		};
	}

	/** A receipt's runs and its `ok` flag, normalized together: an unusable
	 *  pi answer never keeps a receipt marked successful. */
	static normalizeDetails<T extends { runs: ConsultRun[]; ok: boolean; schema?: number }>(details: T): T {
		// A receipt older than the verification rule cannot carry evidence: the
		// field did not exist then, so a record that shows one was not written by
		// this plugin and its claim is dropped rather than believed.
		const runs = (details.schema !== undefined && details.schema < 3
			? details.runs.map(NativeEvidence.withoutVerification)
			: details.runs
		).map((run) => NativeEvidence.normalizeRun(run));
		// The flag is recomputed even when no run changed: a receipt can carry
		// `ok` whose only successful run no longer counts, and a stale success
		// is exactly what a reader would believe.
		const ok = runs.some((run) => NativeEvidence.usableRun(run));
		const changed = runs.some((run, index) => run !== details.runs[index]);
		if (!changed && details.ok === ok) return details;
		return { ...details, runs, ok };
	}

	/** A pre-0.31 native fallback run, read as the pi consultant's run. */
	private static legacy(run: ConsultRun): ConsultRun {
		const raw = run as ConsultRun & {
			consultant: string;
			fallback?: NativeMetadata & { fallbackFor?: ConsultantName[] };
		};
		if (raw.consultant !== "fallback") return run;
		const { fallback, ...rest } = raw;
		const native = fallback
			? { ...fallback, replaced: fallback.fallbackFor, fallbackFor: undefined }
			: undefined;
		if (native) delete (native as { fallbackFor?: unknown }).fallbackFor;
		return {
			...rest,
			consultant: NATIVE_CONSULTANT,
			native,
			sessionId: native?.conversationPath,
			errorCode: raw.errorCode === ("fallback_unverified" as never)
				? NativeEvidence.UNVERIFIED
				: raw.errorCode,
		};
	}

	private static usableRun(run: ConsultRun): boolean {
		if (run.consultant === NATIVE_CONSULTANT) return NativeEvidence.usable(run);
		return run.status === "ok";
	}

	/** The same run with no evidence claimed for it. */
	private static withoutVerification(run: ConsultRun): ConsultRun {
		const legacy = NativeEvidence.legacy(run);
		if (!legacy.native || legacy.native.verification === undefined) return legacy;
		return { ...legacy, native: { ...legacy.native, verification: undefined } };
	}

	private static unavailableRun(run: ConsultRun): ConsultRun {
		const native = run.native;
		return {
			...run,
			status: "unavailable",
			errorCode: NativeEvidence.UNVERIFIED,
			error: NativeEvidence.REASON,
			answerBytes: 0,
			truncated: false,
			partial: false,
			native: native ? { ...native, verification: undefined } : native,
		};
	}
}
