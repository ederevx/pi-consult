/**
 * pi-consult — the invocation registry.
 *
 * Owns every consult this process started: the live invocation map, the
 * completed receipts, and the one place a run is finalized. A finished
 * invocation is persisted once, announced once if it was detached, and then
 * only reclaimed by this owner's own idle policy.
 */

import type { ConsultDelivery } from "./consult-delivery.ts";
import { ConsultInvocation, type InvocationSpec } from "./consult-invocation.ts";
import type { ConsultRecordStore } from "./consult-record-store.ts";
import type { ConsultRunner } from "./consult-runner.ts";
import type { ConsultStall } from "./consult-stall-watch.ts";
import type { ConsultDetails, ConsultReceipt, ConsultantResult } from "./contracts.ts";
import type { FailureClassifier } from "./failure-classifier.ts";

export class ConsultSupervisor {
	private readonly runner: ConsultRunner;
	private readonly records: ConsultRecordStore;
	private readonly delivery: ConsultDelivery;
	private readonly classifier: Pick<FailureClassifier, "unservable"> | undefined;
	private readonly invocations = new Map<string, ConsultInvocation>();
	private readonly receipts = new Map<string, ConsultReceipt>();
	private readonly finishing = new Map<string, Promise<ConsultReceipt>>();

	constructor(
		runner: ConsultRunner,
		records: ConsultRecordStore,
		delivery: ConsultDelivery,
		classifier?: Pick<FailureClassifier, "unservable">,
	) {
		this.runner = runner;
		this.records = records;
		this.delivery = delivery;
		this.classifier = classifier;
	}

	/** Register, record the manifest, then start one invocation. A manifest
	 *  that cannot be written never blocks the consult: without one, nothing
	 *  can later mark the run abandoned. */
	async start(spec: InvocationSpec): Promise<ConsultInvocation> {
		const invocation = new ConsultInvocation(spec, this.runner, {
			onStall: (stalled, stall) => this.stalled(stalled, stall),
			classifier: this.classifier,
		});
		this.invocations.set(spec.consultId, invocation);
		await this.records.saveRun(invocation).catch(() => undefined);
		invocation.start();
		void invocation
			.done()
			.then((results) => this.finish(invocation, results))
			.catch(() => undefined);
		return invocation;
	}

	/** The invocation with this id, when this process still owns it. */
	get(consultId: string): ConsultInvocation | undefined {
		return this.invocations.get(consultId);
	}

	/** Every invocation this process started, oldest first. */
	list(): ConsultInvocation[] {
		return [...this.invocations.values()];
	}

	/** The ids of invocations that have not finished. */
	live(): Set<string> {
		const ids = new Set<string>();
		for (const invocation of this.invocations.values()) {
			if (invocation.live) ids.add(invocation.consultId);
		}
		return ids;
	}

	/** The final receipt, persisting and announcing it on first request. */
	async receipt(invocation: ConsultInvocation): Promise<ConsultReceipt> {
		const cached = this.receipts.get(invocation.consultId);
		if (cached) return cached;
		return this.finish(invocation, await invocation.done());
	}

	/** The pending receipt for a still-running invocation. */
	pending(invocation: ConsultInvocation): ConsultDetails {
		return {
			schema: 3,
			consultId: invocation.consultId,
			phase: "running",
			ok: false,
			cwd: invocation.cwd,
			briefPath: invocation.paths.brief,
			continuedFrom: invocation.continuedFrom,
			role: invocation.role,
			designPlanId: invocation.designPlanId,
			detachedBy: invocation.detachedBy,
			state: invocation.state,
			runs: [],
		};
	}

	/** Explicit termination: abort this process's invocation, then record it. */
	async terminate(consultId: string): Promise<boolean> {
		const invocation = this.invocations.get(consultId);
		if (!invocation) return false;
		invocation.terminate();
		await this.receipt(invocation).catch(() => undefined);
		return true;
	}

	/** End every invocation this process owns, for host shutdown. */
	cancelAll(): void {
		for (const invocation of this.invocations.values()) invocation.terminate();
	}

	/** Mark manifests this process no longer owns as abandoned. */
	async reconcile(): Promise<void> {
		await this.records.reconcile(new Set(this.invocations.keys()));
	}

	/** Drop finished records older than the retention window. */
	reclaim(maxAgeMs: number): void {
		const cutoff = Date.now() - maxAgeMs;
		for (const invocation of [...this.invocations.values()]) {
			if (invocation.live) continue;
			if (invocation.startedAt > cutoff) continue;
			this.invocations.delete(invocation.consultId);
			this.receipts.delete(invocation.consultId);
			this.finishing.delete(invocation.consultId);
		}
	}

	/** A consultant went quiet: free any blocking call so pi can act, then let
	 *  delivery wake the session that started the consult. A notice of the
	 *  first level is the card's, so it wakes nothing. */
	private stalled(invocation: ConsultInvocation, stall: ConsultStall): void {
		if (stall.level < 2) return;
		for (const live of this.list()) live.requestAttention("stall");
		this.delivery.stalled(invocation, stall);
	}

	/** Persist and announce the receipt once, however often it is asked for. */
	private finish(
		invocation: ConsultInvocation,
		results: readonly ConsultantResult[],
	): Promise<ConsultReceipt> {
		const pending = this.finishing.get(invocation.consultId);
		if (pending) return pending;
		const promise = this.records
			.saveResult(invocation, results)
			.then((receipt) => {
				this.receipts.set(invocation.consultId, receipt);
				try {
					this.delivery.announce(invocation, receipt);
				} catch {
					// Delivery is the host's; a refusal must not erase a receipt.
				}
				return receipt;
			})
			.catch((error: unknown) => {
				// Let a later call retry instead of caching the failure.
				this.finishing.delete(invocation.consultId);
				throw error;
			});
		this.finishing.set(invocation.consultId, promise);
		return promise;
	}
}
