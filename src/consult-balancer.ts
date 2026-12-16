/**
 * pi-consult — consultant selection.
 *
 * One owner for where an unpinned consultation goes: every enabled
 * consultant ranked servable-first, then by work in flight, then by how
 * long ago it was last chosen, then by declaration order. State is
 * process-local on purpose: in-flight work never survives a reload, and
 * servability is read from the persisted cycle.
 */

import type { ConsultantName } from "./contracts.ts";

export interface BalancerDeps {
	/** Registered consultants, in declaration order. */
	names: readonly ConsultantName[];
	enabled(name: ConsultantName): boolean;
	load(name: ConsultantName): number;
	unservable(): ReadonlySet<ConsultantName>;
}

export class ConsultBalancer {
	private readonly deps: BalancerDeps;
	private readonly chosen = new Map<ConsultantName, number>();
	private sequence = 0;

	constructor(deps: BalancerDeps) {
		this.deps = deps;
	}

	/** Every enabled consultant, best first. */
	rank(): ConsultantName[] {
		const blocked = this.deps.unservable();
		const keys = new Map(
			this.deps.names.map((name, index) => [
				name,
				[
					blocked.has(name) ? 1 : 0,
					this.deps.load(name),
					this.chosen.get(name) ?? 0,
					index,
				],
			]),
		);
		return this.deps.names
			.filter((name) => this.deps.enabled(name))
			.sort((a, b) => ConsultBalancer.compare(keys.get(a)!, keys.get(b)!));
	}

	/** Whether the cycle's records let this consultant serve. */
	servable(name: ConsultantName): boolean {
		return !this.deps.unservable().has(name);
	}

	/** Record the consultants just chosen, so the next tie goes elsewhere. */
	assign(names: readonly ConsultantName[]): void {
		for (const name of names) this.chosen.set(name, ++this.sequence);
	}

	private static compare(a: readonly number[], b: readonly number[]): number {
		for (let i = 0; i < a.length; i += 1) {
			if (a[i] !== b[i]) return a[i] - b[i];
		}
		return 0;
	}
}
