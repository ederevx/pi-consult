/**
 * pi-consult — user-only slash commands.
 *
 * `/consult-status` reports acknowledgement and consultation history, and
 * `/consult-release` ends the current cycle without verification. Neither is
 * a model tool: only the user can call them.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import type { ConsultCycle } from "./consult-cycle.ts";
import type { ConsultContract } from "./consult-contract.ts";
import type { ConsultIndex } from "./consult-index.ts";
import type { BranchEntry, ReceiptLedger } from "./receipt-ledger.ts";

export class ConsultCommands {
	private readonly pi: ExtensionAPI;
	private readonly ledger: ReceiptLedger;
	private readonly index: ConsultIndex;
	private readonly contract: ConsultContract;
	private readonly cycle: ConsultCycle | undefined;

	constructor(
		pi: ExtensionAPI,
		ledger: ReceiptLedger,
		index: ConsultIndex,
		contract: ConsultContract,
		cycle?: ConsultCycle,
	) {
		this.pi = pi;
		this.ledger = ledger;
		this.index = index;
		this.contract = contract;
		this.cycle = cycle;
	}

	/** Register the commands with pi. */
	register(): void {
		this.pi.registerCommand("consult-status", {
			description: "Show the pi-consult acknowledgement and consultation history.",
			handler: async (_args: string, ctx: ExtensionCommandContext) => {
				this.ledger.rebuild(this.entries(ctx), this.branch(ctx));
				const names: string[] = [];
				for (const consult of this.index.all()) {
					for (const run of consult.runs) {
						if (!names.includes(run.consultant)) names.push(run.consultant);
					}
				}
				const last = this.index.latest()?.consultId ?? null;
				ctx.ui.notify(
					this.contract.statusText(this.ledger.current(), names, last, this.cycle?.describe() ?? "consultation cycle: closed"),
					"info",
				);
			},
		});
		this.pi.registerCommand("consult-release", {
			description: "Release the whole consultation cycle without verification.",
			handler: async (args: string, ctx: ExtensionCommandContext) => {
				if (args.trim()) {
					ctx.ui.notify(
						"Usage: /consult-release (releases the whole consultation cycle).",
						"warning",
					);
					return;
				}
				if (!this.cycle) {
					ctx.ui.notify("pi-consult: no open consultation cycle.", "info");
					return;
				}
				this.cycle.release(ctx);
			},
		});
	}

	private entries(ctx: ExtensionCommandContext): BranchEntry[] {
		return ctx.sessionManager.getEntries() as unknown as BranchEntry[];
	}

	private branch(ctx: ExtensionCommandContext): BranchEntry[] {
		return ctx.sessionManager.getBranch() as unknown as BranchEntry[];
	}
}