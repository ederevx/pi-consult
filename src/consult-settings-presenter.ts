/**
 * pi-consult — the settings dock presenter.
 *
 * One responsibility: turn the setting catalog into pi's `SettingItem` rows,
 * run the dock's interactions (cycle a flag, edit a value, restore the
 * defaults), and persist every accepted change through the settings owner.
 * A value is applied exactly once and the displayed values always come back
 * from the owner, so a rejected write is never shown as accepted. When no
 * TUI is available the caller keeps its text listing.
 */

import {
	type Component,
	type SettingItem,
} from "@earendil-works/pi-tui";
import {
	ExtensionInputComponent,
	ExtensionSelectorComponent,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";

import type { SettingSpec } from "./consult-settings.ts";
import { ModelSearchComponent, type SearchChoice, type SearchTheme } from "./consult-model-search.ts";
import { ConsultSettingsStore } from "./consult-settings-store.ts";
import {
	ArgumentEditorPane,
	ConsultSettingsView,
	SettingsPane,
	type ViewTheme,
} from "./consult-settings-view.ts";

/** The settings owner operations the presenter drives. */
export interface SettingsOwner {
	specs(): readonly SettingSpec[];
	current(): Map<string, string>;
	apply(key: string, value: string): string | undefined;
	reset(): string | undefined;
	/** The model choices a "model" row offers, and its resolved default. */
	modelChoices?(): { value: string; label: string; search?: string }[];
	modelDefault?(): { value: string; label: string } | undefined;
	/** The reasoning levels the resolved fallback model offers, for the
	 *  model-driven enum row. */
	modelLevels?(): readonly string[] | undefined;
	/** The stored fallback selection, distinct from its effective display. */
	modelSelection?(): string;
}

/** The slice of pi's command context the dock needs. */
export interface SettingsContext {
	hasUI: boolean;
	mode?: string;
	ui?: Partial<Pick<ExtensionUIContext, "custom" | "notify">>;
}

/** How a presentation attempt ended. */
export type Presentation =
	/** The dock was shown and has closed. */
	| { shown: true }
	/** No TUI can host a dock; the caller lists the settings instead. */
	| { shown: false }
	/** Presentation failed. */
	| { shown: false; failure: string };

/** The SettingsList submenu completion callback. */
type SubmenuDone = (
	selectedValue?: string,
	options?: { navigateTo?: string },
) => void;

export class ConsultSettingsPresenter {
	/** The trailing action row's id. */
	static readonly RESTORE_ID = "restoreDefaults";

	/** The submenu groups, in dock order; the root holds three leaves. */
	private static readonly GROUPS: readonly { id: string; label: string; description: string }[] = [
		{ id: "claude", label: "Claude", description: "The claude consultant's launcher and limits" },
		{ id: "codex", label: "Codex", description: "The codex consultant's launcher and limits" },
		{ id: "artifacts", label: "Artifacts", description: "Where a consultation's briefs and answers are kept" },
		{ id: "output", label: "Output", description: "How much consultant text reaches the model" },
		{ id: "gate", label: "Acknowledgement gate", description: "Which tools the pre-consult gate covers" },
		{ id: "fallback", label: "Native fallback", description: "How a failed consultation falls back to a pi model" },
	];

	/** The submenu currently open, so a refresh or a rollback reaches it. */
	private child: SettingsPane | undefined;

	private readonly owner: SettingsOwner;
	private ctx: SettingsContext | undefined;
	private view: ConsultSettingsView | undefined;
	/** The values last displayed to the user, for rollback on a failed write. */
	private displayed = new Map<string, string>();
	/** The mounted dock's theme; undefined while no dock is mounted. */
	private theme: SearchTheme | undefined;

	constructor(owner: SettingsOwner) {
		this.owner = owner;
	}

	/** The root dock: three direct leaves, the six groups, then the action. */
	items(): SettingItem[] {
		this.displayed = this.owner.current();
		this.child = undefined;
		const root: SettingItem[] = [];
		for (const spec of this.owner.specs()) {
			if (!spec.group) root.push(this.item(spec));
		}
		for (const group of ConsultSettingsPresenter.GROUPS) {
			const specs = this.owner.specs().filter((spec) => spec.group === group.id);
			if (specs.length === 0) continue;
			root.push(this.groupItem(group, specs));
		}
		root.push(this.restoreItem());
		return root;
	}

	/** One leaf row: a cycling flag or enum, a model picker, a masked list, or
	 *  an editor seeded with the committed value. */
	private item(spec: SettingSpec): SettingItem {
		const currentValue = this.displayed.get(spec.key) ?? "";
		const item: SettingItem = {
			id: spec.key,
			label: spec.label,
			description: spec.description,
			currentValue,
		};
		// A sensitive list is never seeded or echoed: the row offers replace and
		// clear, and the stored array stays out of every rendered surface.
		if (spec.sensitive) {
			item.submenu = (current, done) => this.sensitiveEditor(spec, current, done);
			return item;
		}
		if (spec.valuesFromModel) {
			item.submenu = (_current, done) => this.levelPicker(spec, done);
		} else if (spec.values && spec.unsetLabel) {
			// A declared unset label leads the choices, so the override can be
			// removed through the dock; "default" is the unset operation.
			item.submenu = (_current, done) =>
				this.chooser(spec, [spec.unsetLabel as string, ...spec.values!], ["default", ...spec.values!], done);
		} else if (spec.values) item.values = [...spec.values];
		else if (spec.kind === "model") item.submenu = (current, done) => this.picker(spec, current, done);
		else item.submenu = (current, done) => this.editor(spec, current, done);
		return item;
	}

	/** One group row: a searchable child list of its leaves, cancelled back to
	 *  the root by Escape. */
	private groupItem(
		group: { id: string; label: string; description: string },
		specs: readonly SettingSpec[],
	): SettingItem {
		return {
			id: `group.${group.id}`,
			label: group.label,
			description: group.description,
			currentValue: `${specs.length} settings`,
			submenu: (_current, done) => {
				this.displayed = this.owner.current();
				const pane = new SettingsPane(
					specs.map((spec) => this.item(spec)),
					this.theme ?? { fg: (_color, text) => text },
					(id, value) => this.changed(id, value),
					() => {
						this.child = undefined;
						done();
					},
					(message) => this.notify(message, "error"),
					false,
				);
				this.child = pane;
				return pane;
			},
		};
	}

	/** Apply one accepted row value; returns an error, or undefined. */
	apply(id: string, value: string): string | undefined {
		const spec = this.owner.specs().find((candidate) => candidate.key === id);
		if (!spec) return `unknown setting: ${id}`;
		const before = new Map(this.displayed);
		let error: string | undefined;
		try {
			error = this.owner.apply(id, value);
		} catch (failure) {
			error = ConsultSettingsPresenter.message(failure);
		}
		if (error !== undefined) {
			// The rejected value may have been shown already by the list's own
			// cycling, so restore the root and the open submenu together.
			this.updateValues(before);
			return error;
		}
		this.refresh();
		return undefined;
	}

	/** Delete the stored overrides; returns an error, or undefined. */
	restore(): string | undefined {
		let error: string | undefined;
		try {
			error = this.owner.reset();
		} catch (failure) {
			error = ConsultSettingsPresenter.message(failure);
		}
		if (error === undefined) this.refresh();
		return error;
	}

	/**
	 * Mount the dock in pi's settings layout. A missing TUI reports no dock; a
	 * failed presentation reports why, so the caller can say so instead of
	 * leaving the command looking inert.
	 */
	async present(ctx: SettingsContext): Promise<Presentation> {
		const custom = ctx.ui?.custom;
		if (ctx.mode !== "tui" || !ctx.hasUI || typeof custom !== "function") {
			return { shown: false };
		}
		this.ctx = ctx;
		try {
			const items = this.items();
			await custom.call(ctx.ui, (_tui, theme, _keybindings, done) => {
				this.theme = theme as SearchTheme;
				const view = new ConsultSettingsView(
					items,
					theme as ViewTheme,
					(id, value) => this.changed(id, value),
					() => done(undefined),
					(message) => this.notify(message, "error"),
				);
				this.view = view;
				return view;
			});
			return { shown: true };
		} catch (failure) {
			return { shown: false, failure: ConsultSettingsPresenter.message(failure) };
		} finally {
			this.view = undefined;
			this.child = undefined;
			this.theme = undefined;
			this.ctx = undefined;
		}
	}

	/** One accepted in-place change: report a rejection, else commit. */
	private changed(id: string, value: string): void {
		const error = this.apply(id, value);
		if (error !== undefined) this.notify(`${id}: ${error}`, "error");
	}

	/** Re-read the committed values and show them. */
	/** Show one set of values on the root and on the open submenu. */
	private updateValues(values: ReadonlyMap<string, string>): void {
		this.view?.updateValues(values);
		this.child?.updateValues(values);
	}

	private refresh(): void {
		this.displayed = this.owner.current();
		this.updateValues(this.displayed);
	}

	/** The live-catalogue picker for one model row: pi's /model layout with a
	 *  fuzzy search over the available models, the resolved default first, and
	 *  the stored selection as the row it opens on. */
	private picker(spec: SettingSpec, currentValue: string, done: SubmenuDone): Component {
		const fallback = this.owner.modelDefault?.();
		const choices = this.owner.modelChoices?.() ?? [];
		const options: SearchChoice[] = [];
		if (fallback) {
			options.push({
				value: "",
				label: `Pi default (${fallback.label})`,
				search: choices.find((choice) => choice.value === fallback.value)?.search,
				isDefault: true,
			});
		}
		for (const choice of choices) {
			options.push({ value: choice.value, label: choice.label, search: choice.search });
		}
		if (options.length === 0) {
			return new ExtensionSelectorComponent(
				spec.label,
				["No available model", "Cancel"],
				() => done(),
				() => done(),
			);
		}
		return new ModelSearchComponent(
			spec.label,
			options,
			this.theme ?? { fg: (_color, text) => text },
			(value) => {
				const error = this.apply(spec.key, value);
				if (error !== undefined) return error;
				done();
				return undefined;
			},
			() => done(),
			this.owner.modelSelection?.() ?? currentValue,
		);
	}

	/** The live level picker for the model-driven row: the resolved model's
	 *  own levels, read when the row opens, so a model changed in this session
	 *  is honoured; the unset state leads, as the cycle row had it. */
	private levelPicker(spec: SettingSpec, done: SubmenuDone): Component {
		const levels = this.owner.modelLevels?.() ?? [];
		return this.chooser(spec, ["Model default", ...levels], ["default", ...levels], done);
	}

	/** One selector over parallel labels and stored values: apply once, then
	 *  close; a rejection keeps the selector open and reports. */
	private chooser(
		spec: SettingSpec,
		options: string[],
		values: string[],
		done: SubmenuDone,
	): Component {
		return new ExtensionSelectorComponent(
			spec.label,
			options,
			(option) => {
				const error = this.apply(spec.key, values[options.indexOf(option)] ?? "");
				if (error !== undefined) {
					this.notify(`${spec.label}: ${error}`, "error");
					return;
				}
				done();
			},
			() => done(),
		);
	}

	/** The seeded editor for one non-cycling row. A row that names its unset
	 *  state seeds empty, so the display string is never submitted as a value. */
	private editor(spec: SettingSpec, currentValue: string, done: SubmenuDone): Component {
		const seed = spec.unsetLabel !== undefined && currentValue === spec.unsetLabel
			? ""
			: currentValue;
		const submit = (raw: string): void => {
			const error = this.apply(spec.key, raw);
			// A rejected value keeps the editor open with the error reported;
			// an accepted one is already applied, so completion stays bare and
			// no second write happens.
			if (error !== undefined) {
				this.notify(`${spec.label}: ${error}`, "error");
				return;
			}
			done();
		};
		return new ExtensionInputComponent(spec.label, spec.description, submit, () => done(), {
			initialValue: seed,
			description: spec.description,
		});
	}

	/** A populated sensitive list offers replacement or clearing, never a seed
	 *  of the masked text; an empty one opens an unseeded editor. */
	private sensitiveEditor(
		spec: SettingSpec,
		currentValue: string,
		done: SubmenuDone,
	): Component {
		const pane = new ArgumentEditorPane();
		if (currentValue === "[]") {
			pane.show(this.argumentsEditor(spec, done));
			return pane;
		}
		// The editor must replace the selector inside the mounted submenu: the
		// settings list keeps this pane, so a discarded return value would never
		// receive input.
		const selector = new ExtensionSelectorComponent(
			spec.label,
			["Replace arguments", "Clear arguments", "Cancel"],
			(option) => {
				if (option === "Cancel") {
					done();
					return;
				}
				if (option === "Clear arguments") {
					const error = this.apply(spec.key, "[]");
					if (error !== undefined) {
						this.notify(`${spec.label}: ${error}`, "error");
						return;
					}
					done();
					return;
				}
				pane.show(this.argumentsEditor(spec, done));
			},
			() => done(),
		);
		pane.show(selector);
		return pane;
	}

	/** An unseeded editor for a sensitive list: the draft is typed from
	 *  scratch, so a masked display can never be submitted as a value. */
	private argumentsEditor(spec: SettingSpec, done: SubmenuDone): Component {
		const submit = (raw: string): void => {
			const error = this.apply(spec.key, raw);
			if (error !== undefined) {
				this.notify(`${spec.label}: ${error}`, "error");
				return;
			}
			done();
		};
		return new ExtensionInputComponent(spec.label, undefined, submit, () => done(), {
			description: spec.description,
		});
	}

	/** The trailing row that deletes the stored overrides. */
	private restoreItem(): SettingItem {
		return {
			id: ConsultSettingsPresenter.RESTORE_ID,
			label: "Restore defaults",
			description:
				"Delete the stored " +
				`${ConsultSettingsStore.NAMESPACE} overrides and return every option to its ` +
				"built-in default. Takes effect on /reload.",
			currentValue: "",
			submenu: (_current, done) =>
				new ExtensionSelectorComponent(
					"Restore defaults?",
					["Cancel", "Restore defaults"],
					(option) => {
						if (option !== "Restore defaults") {
							done();
							return;
						}
						const error = this.restore();
						// A failed reset stays in the confirmation so the error is
						// reported next to the action that produced it.
						if (error !== undefined) {
							this.notify(error, "error");
							return;
						}
						done();
					},
					() => done(),
				),
		};
	}

	/** Report through the command's UI, never letting a failure escape. */
	private notify(message: string, kind: "info" | "warning" | "error"): void {
		try {
			this.ctx?.ui?.notify?.(message, kind);
		} catch {
			// No notification surface; the change itself already succeeded.
		}
	}

	private static message(error: unknown): string {
		return error instanceof Error ? error.message : String(error);
	}
}
