/**
 * pi-consult — the settings dock view.
 *
 * One responsibility: render settings rows through pi's own two-column
 * `SettingsList` (padded label | current value, the selected row's
 * description below) framed by `DynamicBorder`, and forward keyboard input
 * to the list. Pure presentation: it owns no persistence and no setting
 * catalog; accepted in-place changes go back through the caller's callback.
 * A pane's list is searchable and capped at pi's own visible-row count; the
 * root dock and every group submenu are the same pane, so they navigate the
 * same way.
 */

import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import {
	Container,
	type Component,
	type Focusable,
	isFocusable,
	SettingsList,
	type SettingItem,
	type SettingsListTheme,
} from "@earendil-works/pi-tui";

/** Reports an accepted in-place value change for one row. */
export type SettingsChange = (id: string, value: string) => void;

/** Reports a row failure, so one bad row does not end the dock. */
export type SettingsFailure = (message: string) => void;

/** The subset of pi's Theme the view styles with. */
export interface ViewTheme {
	fg(color: "accent" | "muted" | "dim" | "border", text: string): string;
}

/**
 * One bordered, searchable settings list: the root dock and every group
 * submenu share it, so a nested list keeps the parent's navigation, focus
 * forwarding and value refresh.
 */
export class SettingsPane extends Container implements Focusable {
	/** Rows shown before the list scrolls; the host cap for a pane. */
	private static readonly MAX_VISIBLE = 10;

	private readonly list: SettingsList;
	/** The rows this pane was built from, for a caller that inspects them. */
	private readonly owned: readonly SettingItem[];
	private readonly onFailure: SettingsFailure;
	private focusedFlag = false;
	/** The submenu currently open, so focus can follow the input. */
	private active: Component | undefined;

	constructor(
		items: readonly SettingItem[],
		theme: ViewTheme,
		onChange: SettingsChange,
		onCancel: () => void,
		onFailure: SettingsFailure = () => undefined,
		framed = true,
	) {
		super();
		this.onFailure = onFailure;
		// SettingsList mutates the items it is given, so it owns its own copies.
		const owned = items.map((item) => this.adopt(item));
		this.owned = owned;
		// Search and the visible-row cap are pi's own `/settings` behaviour.
		this.list = new SettingsList(
			owned,
			Math.min(SettingsPane.MAX_VISIBLE, owned.length),
			SettingsPane.themeFor(theme),
			onChange,
			onCancel,
			{ enableSearch: true },
		);
		// The dock is framed once: a submenu replaces its content, so a nested
		// pane must not draw a second border pair.
		if (framed) {
			const border = (text: string): string => theme.fg("border", text);
			this.addChild(new DynamicBorder(border));
			this.addChild(this.list);
			this.addChild(new DynamicBorder(border));
		} else {
			this.addChild(this.list);
		}
	}

	/** pi focuses the mounted root; forward it to the open submenu. */
	get focused(): boolean {
		return this.focusedFlag;
	}

	set focused(value: boolean) {
		this.focusedFlag = value;
		if (this.active && isFocusable(this.active)) this.active.focused = value;
	}

	/** Forward focus input to the list; the Container base has none. */
	handleInput(data: string): void {
		try {
			this.list.handleInput(data);
		} catch (failure) {
			this.onFailure(failure instanceof Error ? failure.message : String(failure));
		}
	}

	/** The rows this pane shows, in order. */
	rows(): readonly SettingItem[] {
		return this.owned;
	}

	/** Replace the displayed values with the latest committed ones. */
	updateValues(values: ReadonlyMap<string, string>): void {
		for (const [id, value] of values) this.list.updateValue(id, value);
	}

	/** Move the selection to a row id (programmatic navigation); a row inside
	 *  the open submenu is reached through it. */
	selectItem(id: string): void {
		if (this.owned.some((item) => item.id === id)) {
			this.list.selectItem(id);
			return;
		}
		if (this.active instanceof SettingsPane) this.active.selectItem(id);
	}

	/** A view-owned copy of one item, whose submenu records focus. */
	private adopt(item: SettingItem): SettingItem {
		const clone: SettingItem = { ...item };
		if (item.values) clone.values = [...item.values];
		const factory = item.submenu;
		if (!factory) return clone;
		clone.submenu = (currentValue, done) => {
			const component = factory(currentValue, (selectedValue, options) => {
				this.active = undefined;
				done(selectedValue, options);
			});
			this.active = component;
			if (isFocusable(component)) component.focused = this.focusedFlag;
			return component;
		};
		return clone;
	}

	/** pi's settings palette, built from the injected theme (jiti-safe). */
	private static themeFor(theme: ViewTheme): SettingsListTheme {
		return {
			label: (text, selected) => (selected ? theme.fg("accent", text) : text),
			value: (text, selected) =>
				selected ? theme.fg("accent", text) : theme.fg("muted", text),
			description: (text) => theme.fg("dim", text),
			cursor: theme.fg("accent", "→ "),
			hint: (text) => theme.fg("dim", text),
		};
	}
}

/**
 * One submenu that can exchange the component it shows. A selector whose
 * choice opens an editor needs this: the settings list keeps the mounted
 * submenu, so a returned-but-unmounted editor would never receive input.
 */
export class ArgumentEditorPane extends Container implements Focusable {
	private active: Component | undefined;
	private focusedFlag = false;

	get focused(): boolean {
		return this.focusedFlag;
	}

	set focused(value: boolean) {
		this.focusedFlag = value;
		if (this.active && isFocusable(this.active)) this.active.focused = value;
	}

	/** Mount a new component in place of the current one. */
	show(component: Component): void {
		this.clear();
		this.active = component;
		this.addChild(component);
		if (isFocusable(component)) component.focused = this.focusedFlag;
	}

	handleInput(data: string): void {
		this.active?.handleInput?.(data);
	}
}

/** The root settings dock: three direct leaves, the groups, and the action. */
export class ConsultSettingsView extends SettingsPane {}
