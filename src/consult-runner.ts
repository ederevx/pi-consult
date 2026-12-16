/**
 * pi-consult — consultant fan-out.
 *
 * Owns the set of adapters, one concurrency budget shared by every caller,
 * and batch cancellation. A run never rejects: a failed or cancelled
 * adapter becomes a result the caller can report. A cancelled run keeps
 * the consultant session id it was given, so a continuation can resume it.
 */

import type { ConsultantTarget } from "./consult-contract.ts";
import { ConsultThreadQueue } from "./consult-thread-queue.ts";
import type {
	Consultant,
	ConsultantAvailability,
	ConsultantName,
	ConsultantResult,
	ConsultRequest,
} from "./contracts.ts";

interface Waiter {
	run: () => void;
	cancel: () => void;
}

export class ConsultRunner {
	private readonly consultants = new Map<ConsultantName, Consultant>();
	private readonly maxConcurrent: number;
	private readonly batches = new Set<AbortController>();
	private readonly waiters: Waiter[] = [];
	/** One provider session accepts one writer at a time. */
	private readonly threads = new ConsultThreadQueue();
	private readonly inflight = new Map<ConsultantName, number>();
	private running = 0;

	constructor(consultants: readonly Consultant[], maxConcurrent: number) {
		for (const consultant of consultants) this.consultants.set(consultant.name, consultant);
		this.maxConcurrent = Math.max(1, maxConcurrent);
	}

	/** Whether an adapter is registered for a consultant. */
	has(name: ConsultantName): boolean {
		return this.consultants.has(name);
	}

	/** The registered consultants, in registration order. */
	names(): ConsultantName[] {
		return [...this.consultants.keys()];
	}

	/** The registered consultants and their configured CLIs, in registration order. */
	targets(): ConsultantTarget[] {
		return [...this.consultants.values()].map((consultant) => ({
			name: consultant.name,
			command: consultant.command,
		}));
	}

	/** Requests entered and not yet finished for one consultant: waiting on its
	 *  thread, queued for a slot, or running. */
	load(name: ConsultantName): number {
		return this.inflight.get(name) ?? 0;
	}

	/** Whether a saved session can still be resumed by its consultant. */
	async resumable(name: ConsultantName, sessionId: string): Promise<boolean> {
		const consultant = this.consultants.get(name);
		if (!consultant) return false;
		return consultant.resumable ? consultant.resumable(sessionId).catch(() => false) : true;
	}

	/** Probe every registered consultant for presence and version. */
	async probeAll(): Promise<ConsultantAvailability[]> {
		const probes = [...this.consultants.values()].map((consultant) =>
			consultant.probe().catch((error: unknown) => ({
				name: consultant.name,
				available: false,
				error: error instanceof Error ? error.message : String(error),
			})),
		);
		return Promise.all(probes);
	}

	/**
	 * Run every request under the shared concurrency budget. Aborting the
	 * batch cancels queued requests too: they resolve as aborted without
	 * spawning anything.
	 */
	async run(
		requests: readonly ConsultRequest[],
		signal?: AbortSignal,
	): Promise<ConsultantResult[]> {
		const batch = new AbortController();
		this.batches.add(batch);
		const onAbort = (): void => batch.abort();
		if (signal) {
			if (signal.aborted) batch.abort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}
		try {
			return await Promise.all(
				requests.map((request) => this.runOne(request, batch.signal)),
			);
		} finally {
			this.batches.delete(batch);
			if (signal) signal.removeEventListener("abort", onAbort);
		}
	}

	/** Abort every in-flight and queued run. Idempotent. */
	cancelAll(): void {
		for (const batch of [...this.batches]) batch.abort();
	}

	private async runOne(
		request: ConsultRequest,
		signal: AbortSignal,
	): Promise<ConsultantResult> {
		if (signal.aborted) return this.aborted(request);
		this.bump(request.consultant, 1);
		try {
			const thread = request.resumeSessionId
				? await this.threads.acquire(
					`${request.consultant}:${request.resumeSessionId}`, signal)
				: () => undefined;
			if (!thread) return this.aborted(request);
			try {
				const acquired = await this.acquire(signal);
				if (!acquired) return this.aborted(request);
				try {
					if (signal.aborted) return this.aborted(request);
					const consultant = this.consultants.get(request.consultant);
					if (!consultant) return this.unavailable(request.consultant);
					// The clock starts with the slot, so a queued request is never
					// counted as silent.
					request.onActivity?.();
					return await consultant.consult(request, signal);
				} catch (error) {
					return {
						consultant: request.consultant,
						sessionId: request.resumeSessionId,
						status: "error",
						answer: "",
						partial: false,
						durationMs: 0,
						exitCode: null,
						error: error instanceof Error ? error.message : String(error),
						warnings: [],
					};
				} finally {
					this.release();
					request.onEnded?.();
				}
			} finally {
				thread();
			}
		} finally {
			this.bump(request.consultant, -1);
		}
	}

	private bump(name: ConsultantName, delta: number): void {
		const next = (this.inflight.get(name) ?? 0) + delta;
		if (next > 0) this.inflight.set(name, next);
		else this.inflight.delete(name);
	}

	private acquire(signal: AbortSignal): Promise<boolean> {
		if (this.running < this.maxConcurrent) {
			this.running += 1;
			return Promise.resolve(true);
		}
		return new Promise<boolean>((resolve) => {
			let settled = false;
			let cancel = (): void => {};
			const run = (): void => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", cancel);
				this.running += 1;
				resolve(true);
			};
			const entry: Waiter = { run, cancel: () => undefined };
			cancel = (): void => {
				if (settled) return;
				settled = true;
				const index = this.waiters.indexOf(entry);
				if (index >= 0) this.waiters.splice(index, 1);
				resolve(false);
			};
			entry.cancel = cancel;
			this.waiters.push(entry);
			signal.addEventListener("abort", cancel, { once: true });
		});
	}

	private release(): void {
		this.running -= 1;
		const next = this.waiters.shift();
		if (next) next.run();
	}

	private aborted(request: ConsultRequest): ConsultantResult {
		return {
			consultant: request.consultant,
			sessionId: request.resumeSessionId,
			status: "aborted",
			answer: "",
			partial: false,
			durationMs: 0,
			exitCode: null,
			error: "aborted before start",
			warnings: [],
		};
	}

	private unavailable(name: ConsultantName): ConsultantResult {
		return {
			consultant: name,
			status: "unavailable",
			answer: "",
			partial: false,
			durationMs: 0,
			exitCode: null,
			error: `no adapter registered for ${name}`,
			warnings: [],
		};
	}
}
