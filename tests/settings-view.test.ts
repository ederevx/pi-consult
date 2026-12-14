import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { ExtensionInputComponent, initTheme } from "@earendil-works/pi-coding-agent";

import { ConsultSettings } from "../src/consult-settings.ts";
import { ConsultSettingsPresenter } from "../src/consult-settings-presenter.ts";
import { ModelSearchComponent } from "../src/consult-model-search.ts";
import { ConsultSettingsStore } from "../src/consult-settings-store.ts";
import { ArgumentEditorPane, ConsultSettingsView, SettingsPane } from "../src/consult-settings-view.ts";
import { assert, assertEq, assertIncludes, assertNotIncludes, scratchDir, test } from "./harness.ts";

/** A settings owner bound to its own settings document. */
function make(name: string): { settings: ConsultSettings; file: string } {
	const dir = join(scratchDir(), `${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	return { settings: new ConsultSettings(new ConsultSettingsStore(file)), file };
}

/** A theme with no color, so rendered text stays readable in assertions. */
const plainTheme = { fg: (_color: string, text: string): string => text };

// The dock's editor rows are pi's own input component, which reads the
// initialized pi theme; a TUI session always has it.
initTheme();

/** A store that counts committed writes, to prove one action writes once. */
class CountingSettingsStore extends ConsultSettingsStore {
	writes = 0;

	override set(path: readonly string[], value: unknown): string | undefined {
		this.writes += 1;
		return super.set(path, value);
	}
}

/** The document as stored on disk. */
function stored(file: string): Record<string, any> {
	return JSON.parse(readFileSync(file, "utf8"));
}

/** The editor component a row opens, with the completions it reported. */
interface OpenedEditor {
	component: ExtensionInputComponent;
	/** The arguments of every completion; empty until the submenu completes. */
	completions: unknown[][];
}

/** Open one row's editor exactly as the dock does. */
/** One row, whether it sits on the root or inside a group submenu. */
function row(presenter: ConsultSettingsPresenter, id: string): SettingItem | undefined {
	for (const item of presenter.items()) {
		if (item.id === id) return item;
		if (!item.id.startsWith("group.")) continue;
		const pane = item.submenu?.(String(item.currentValue), () => undefined) as SettingsPane;
		const found = pane.rows().find((candidate) => candidate.id === id);
		if (found) return found;
	}
	return undefined;
}

function openEditor(presenter: ConsultSettingsPresenter, id: string): OpenedEditor {
	const item = row(presenter, id);
	assert(item !== undefined, `row ${id} exists`);
	const completions: unknown[][] = [];
	const component = item?.submenu?.(String(item.currentValue), (...args) => {
		completions.push(args);
	}) as ExtensionInputComponent;
	return { component, completions };
}

interface Mounted {
	view: ConsultSettingsView;
	notifications: Array<{ message: string; kind?: string }>;
	/** Resolves when the dock's outer completion callback runs. */
	outcome: Promise<unknown>;
	completed(): boolean;
}

/** Mount the dock through a fake `ui.custom`, as the TUI would. */
function mount(presenter: ConsultSettingsPresenter): Mounted {
	const notifications: Array<{ message: string; kind?: string }> = [];
	let view: ConsultSettingsView | undefined;
	let settled = false;
	const ui = {
		custom: (
			factory: (
				tui: unknown,
				theme: unknown,
				keybindings: unknown,
				done: (result: unknown) => void,
			) => ConsultSettingsView,
		): Promise<unknown> =>
			new Promise((resolve) => {
				view = factory(undefined, plainTheme, undefined, (result) => {
					settled = true;
					resolve(result);
				});
			}),
		notify: (message: string, kind?: string): void => {
			notifications.push({ message, kind });
		},
	};
	const outcome = presenter.present({ hasUI: true, mode: "tui", ui } as never);
	return {
		view: view as unknown as ConsultSettingsView,
		notifications,
		outcome,
		completed: () => settled,
	};
}

test("settings dock: every setting becomes a row, plus restore", () => {
	const dir = join(scratchDir(), `dock-rows-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	const settings = new ConsultSettings(new ConsultSettingsStore(join(dir, "settings.json")), {
		choices: () => [],
		defaultChoice: () => undefined,
		resolve: () => ({
			value: "one/fast",
			label: "Fast (one/fast)",
			model: { provider: "one", id: "fast", name: "Fast", reasoning: true, thinkingLevelMap: { low: "low", high: "high" } },
		}),
		unset: () => undefined,
	});
	const presenter = new ConsultSettingsPresenter(settings);
	const items = presenter.items();
	assertEq(items.length, 10, "three direct leaves, six groups and the restore action");
	assertEq(
		items.map((item) => item.id).join(","),
		"enabled,confirmFirstConsult,maxConcurrent,group.claude,group.codex,group.artifacts,group.output,group.gate,group.fallback,restoreDefaults",
		"the root keeps the catalog's fixed order",
	);
	for (const id of [
		"claude.command", "claude.commandArgs", "claude.effort", "claude.timeoutSeconds",
		"codex.command", "codex.commandArgs", "codex.effort", "codex.silenceNoticeSeconds",
		"output.totalBytes", "gate.allow", "fallback.maxRounds",
	]) {
		assert(row(presenter, id) !== undefined, `leaf ${id} is reachable inside its group`);
	}
	assertEq(items[0].id, "enabled");
	assertEq(items[0].label, "Enabled");
	assertEq(items[0].currentValue, "true", "the effective default is shown");
	assertEq(items[0].values?.join(","), "false,true", "a flag cycles in place");
	assert(items[0].submenu === undefined, "a flag has no editor");
	assertEq(
		row(presenter, "claude.isolation")?.values?.join(","),
		"clean,inherit",
		"an enum cycles its fixed values",
	);
	assertEq(
		row(presenter, "codex.windowsSandbox")?.currentValue,
		"elevated",
		"an unset sandbox backend shows the one an isolated run names",
	);
	const reasoningRow = row(presenter, "fallback.reasoning");
	assertEq(reasoningRow?.values, undefined,
		"the model-driven row no longer freezes a level list");
	assertEq(typeof reasoningRow?.submenu, "function",
		"the model-driven row opens a live picker");
	assertEq(
		typeof items.find((item) => item.id === "maxConcurrent")?.submenu,
		"function",
		"a number opens an editor",
	);
	const last = items[items.length - 1];
	assertEq(last.id, ConsultSettingsPresenter.RESTORE_ID, "restore is last");
	assertEq(last.label, "Restore defaults");
	assertEq(typeof last.submenu, "function");
	assertEq(last.values, undefined);
});

test("settings dock: the reasoning row offers the model chosen in this session", () => {
	const dir = join(scratchDir(), `dock-live-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	const store = new ConsultSettingsStore(file);
	const fast = {
		provider: "one",
		id: "fast",
		name: "Fast",
		reasoning: true,
		thinkingLevelMap: { low: "low" },
	};
	const deep = {
		provider: "one",
		id: "deep",
		name: "Deep",
		reasoning: true,
		thinkingLevelMap: {
			minimal: null as string | null,
			low: null as string | null,
			medium: null as string | null,
			high: null as string | null,
			xhigh: null as string | null,
			max: "max",
		},
	};
	const settings = new ConsultSettings(store, {
		choices: () => [
			{ value: "one/fast", label: "Fast (one/fast)" },
			{ value: "one/deep", label: "Deep (one/deep)" },
		],
		defaultChoice: () => ({ value: "one/fast", label: "Fast (one/fast)" }),
		resolve: (configured?: string) => ({
			value: configured || "one/fast",
			label: configured || "one/fast",
			model: configured === "one/deep" ? deep : fast,
		}),
		unset: () => store.unset(["fallback", "model"]),
	});
	const presenter = new ConsultSettingsPresenter(settings);
	const mounted = mount(presenter);
	assertEq(presenter.apply("fallback.model", "one/deep"), undefined, "the session's model changes");
	const group = presenter.items().find((item) => item.id === "group.fallback");
	const pane = group?.submenu?.(String(group.currentValue), () => undefined) as SettingsPane;
	pane.selectItem("fallback.reasoning");
	pane.handleInput(" ");
	pane.handleInput("j");
	pane.handleInput("\n");
	assertEq(stored(file).piConsult.fallback.reasoning, "max",
		"the row offers the level only the newly chosen model declares");
});

test("settings dock: every row is addressable and the pane stays bounded", () => {
	const { settings } = make("dock-reach");
	const presenter = new ConsultSettingsPresenter(settings);
	const mounted = mount(presenter);
	for (const item of presenter.items()) {
		mounted.view.selectItem(item.id);
		assertIncludes(
			mounted.view.render(80).join("\n"),
			item.label,
			`row ${item.id} is reachable and rendered`,
		);
	}
	const lines = mounted.view.render(80);
	assert(lines.length >= 10, "the pane carries the catalog rows");
	assert(lines.length <= 25, "the ten-row viewport bounds the rendered pane");
});

test("settings dock: the gate arrays display as JSON that round-trips", () => {
	const { settings, file } = make("dock-json");
	writeFileSync(file, JSON.stringify({ piConsult: { gate: { block: ["b", "a"] } } }));
	const blank = make("dock-json-empty");
	assertEq(
		row(new ConsultSettingsPresenter(blank.settings), "gate.block")?.currentValue,
		"[]",
		"an empty array seeds as valid JSON",
	);
	const block = row(new ConsultSettingsPresenter(settings), "gate.block");
	assertEq(block?.currentValue, '["b","a"]', "stored arrays stay JSON, not comma-joined text");
	assertEq(JSON.parse(String(block?.currentValue)).length, 2, "the seed parses back");
});

test("settings dock: a flag cycles in place and writes once", async () => {
	const { settings, file } = make("dock-cycle");
	const mounted = mount(new ConsultSettingsPresenter(settings));
	assertEq(mounted.completed(), false);
	mounted.view.handleInput(" ");
	assertEq(stored(file).piConsult.enabled, false, "the first cycle writes the next value");
	assertIncludes(mounted.view.render(80).join("\n"), "false", "the row shows the committed value");
	assertEq(mounted.notifications.length, 0, "an accepted change does not notify");
	mounted.view.handleInput(" ");
	assertEq(stored(file).piConsult.enabled, true, "the second cycle writes back");
	assertEq(mounted.completed(), false, "the dock stays open");
	mounted.view.handleInput("\u001b");
	assertEq(JSON.stringify(await mounted.outcome), JSON.stringify({ shown: true }), "Escape completes the dock");
	assertEq(mounted.completed(), true);
});

test("settings dock: an editor submit applies once and shows the normalized value", () => {
	const { settings, file } = make("dock-editor");
	const presenter = new ConsultSettingsPresenter(settings);
	const mounted = mount(presenter);
	const opened = openEditor(presenter, "maxConcurrent");
	assertEq(opened.component.input.getValue(), "2", "the editor is seeded with the current value");
	opened.component.input.setValue("23.7");
	opened.component.handleInput("\n");
	assertEq(opened.completions.length, 0, "a fractional value is refused");
	assertEq(existsSync(file), false, "nothing was written");
	opened.component.input.setValue("23");
	opened.component.handleInput("\n");
	assertEq(opened.completions.length, 1, "the submenu completes once");
	assertEq(opened.completions[0].length, 0, "completion is bare, so no second write can follow");
	assertEq(stored(file).piConsult.maxConcurrent, 23, "the whole number is stored as typed");
	assertEq(
		new ConsultSettingsPresenter(settings)
			.items()
			.find((item) => item.id === "maxConcurrent")?.currentValue,
		"23",
		"the row shows the committed value, not the typed text",
	);
	assertEq(mounted.notifications.length, 1, "only the refused submit reported");
	assertEq(mounted.notifications[0].kind, "error");
});

test("settings dock: a rejected editor submit stays open and reports", () => {
	const { settings, file } = make("dock-reject");
	const presenter = new ConsultSettingsPresenter(settings);
	const mounted = mount(presenter);
	const opened = openEditor(presenter, "claude.timeoutSeconds");
	opened.component.input.setValue("not a number");
	opened.component.handleInput("\n");
	assertEq(opened.completions.length, 0, "a rejected value does not complete the submenu");
	assertEq(mounted.notifications.length, 1, "the failure is reported once");
	assertEq(mounted.notifications[0].kind, "error");
	assertIncludes(mounted.notifications[0].message, "Timeout (seconds)");
	assertEq(existsSync(file), false, "nothing was written");
	opened.component.input.setValue("5000");
	opened.component.handleInput("\n");
	assertEq(opened.completions.length, 1, "a corrected value completes the submenu");
	assertEq(
		opened.completions[0].filter((arg) => arg !== undefined).length,
		0,
		"completion stays bare",
	);
	assertEq(stored(file).piConsult.claude.timeoutSeconds, 5000, "a whole number of seconds is stored as entered");
});


test("settings: an empty document shows a declared default on every row", () => {
	const { settings } = make("defaults-display");
	const values = settings.current();
	for (const spec of settings.specs()) {
		const shown = values.get(spec.key) ?? "";
		assert(shown !== "", `row ${spec.key} names its effective value`);
	}
	assertEq(values.get("claude.model"), "CLI default", "an unset consultant model names the CLI default");
	assertEq(values.get("codex.effort"), "CLI default", "an unset effort names the CLI default");
	assertEq(values.get("fallback.reasoning"), "Model default", "an unset reasoning names the model default");
	assertEq(values.get("fallback.model"), "Pi default", "an unset fallback model names the pi default");
	assertEq(basename(values.get("artifactDir") ?? ""), "pi-consult",
		"the artifact directory resolves");
	assertEq(values.get("enabled"), "true", "a flag shows true");
});

test("settings dock: replacing a populated argument list mounts its editor", () => {
	const { settings, file } = make("dock-replace");
	const counting = new CountingSettingsStore(file);
	const owner = new ConsultSettings(counting);
	assertEq(owner.apply("claude.commandArgs", '["--old"]'), undefined);
	const presenter = new ConsultSettingsPresenter(owner);
	mount(presenter);
	counting.writes = 0;
	const item = row(presenter, "claude.commandArgs");
	const pane = item?.submenu?.(String(item.currentValue), () => undefined) as ArgumentEditorPane;
	// The first choice is Replace arguments; the selector mounts the editor in
	// the same submenu, so the next keystrokes reach it.
	pane.handleInput("\n");
	for (const key of ["[", '"', "a", '"', "]", " "]) pane.handleInput(key);
	pane.handleInput("\r");
	assertEq(JSON.stringify(stored(file).piConsult.claude.commandArgs), '["a"]', "one write replaces the list");
	assertEq(counting.writes, 1, "replacement commits exactly once");
	assertEq(
		row(new ConsultSettingsPresenter(settings), "claude.commandArgs")?.currentValue,
		"1 argument (masked)",
		"the row shows only the count",
	);
});

test("settings dock: cancelling a replacement keeps the stored arguments", () => {
	const { settings, file } = make("dock-cancel");
	const counting = new CountingSettingsStore(file);
	const owner = new ConsultSettings(counting);
	assertEq(owner.apply("claude.commandArgs", '["--keep"]'), undefined);
	const presenter = new ConsultSettingsPresenter(owner);
	counting.writes = 0;
	const item = row(presenter, "claude.commandArgs");
	const pane = item?.submenu?.(String(item.currentValue), () => undefined) as ArgumentEditorPane;
	pane.handleInput("\n");
	pane.handleInput("[");
	pane.handleInput("\u001b");
	assertEq(JSON.stringify(stored(file).piConsult.claude.commandArgs), '["--keep"]', "escape leaves the array intact");
	assertEq(counting.writes, 0, "cancellation never commits the draft");
});

test("settings dock: a failed grouped write restores the open submenu", () => {
	const { settings, file } = make("dock-group-rollback");
	writeFileSync(file, "{ not json");
	const presenter = new ConsultSettingsPresenter(settings);
	const mounted = mount(presenter);
	const group = presenter.items().find((item) => item.id === "group.claude");
	const pane = group?.submenu?.(String(group.currentValue), () => undefined) as SettingsPane;
	assertIncludes(pane.render(80).join("\n"), "true", "the child starts from the shown value");
	pane.selectItem("claude.enabled");
	pane.handleInput(" ");
	assertEq(mounted.notifications.length, 1, "the rejection is reported once");
	assertIncludes(pane.render(80).join("\n"), "true", "the open child shows the committed value again");
	assertEq(readFileSync(file, "utf8"), "{ not json", "the refused document is untouched");
});

test("settings: a timeout is bounded to the timer it feeds", () => {
	const { settings, file } = make("timeout-bound");
	assertEq(settings.apply("claude.timeoutSeconds", "2147483"), undefined);
	assertEq(stored(file).piConsult.claude.timeoutSeconds, 2147483, "the largest safe timeout is accepted");
	assert(settings.apply("claude.timeoutSeconds", "2147484") !== undefined, "one second past the bound is refused");
	assertEq(stored(file).piConsult.claude.timeoutSeconds, 2147483, "the refused value changed nothing");
	assertEq(settings.apply("claude.timeoutMs", "2147483000"), undefined);
	assertEq(stored(file).piConsult.claude.timeoutSeconds, 2147483, "a legacy value converts inside the bound");
});

test("settings: a write migrates the older spelling and keeps the canonical one", () => {
	const { settings, file } = make("legacy-migration");
	writeFileSync(
		file,
		JSON.stringify({ piConsult: { claude: { timeoutMs: 45000, silenceNoticeMs: 9000 }, unrelated: 1 }, keep: true }),
	);
	const migrated = new ConsultSettingsStore(file);
	assertEq(migrated.set(["enabled"], false), undefined);
	const written = stored(file);
	assertEq(written.piConsult.claude.timeoutSeconds, 45, "the millisecond timeout becomes seconds");
	assertEq(written.piConsult.claude.silenceNoticeSeconds, 9, "the millisecond notice becomes seconds");
	assertEq("timeoutMs" in written.piConsult.claude, false, "the alias is dropped");
	assertEq("silenceNoticeMs" in written.piConsult.claude, false, "the alias is dropped");
	assertEq(written.piConsult.claude.timeoutMs, undefined);
	assertEq(written.piConsult.unrelated, 1, "an unrelated namespace key survives");
	assertEq(written.keep, true, "an unrelated top-level key survives");
});

test("settings: an older millisecond spelling is stored in seconds", () => {
	const { settings, file } = make("legacy-ms");
	assertEq(settings.apply("claude.timeoutMs", "5000"), undefined);
	assertEq(stored(file).piConsult.claude.timeoutSeconds, 5, "milliseconds convert once");
	assertEq(settings.apply("claude.timeoutMs", "501"), undefined);
	assertEq(stored(file).piConsult.claude.timeoutSeconds, 1, "a partial second rounds up");
	assertIncludes(String(settings.apply("claude.timeoutMs", "5000x")), "whole number");
});

test("settings: a string list is validated as a whole", () => {
	const { settings, file } = make("string-array");
	assertEq(settings.apply("gate.block", '["read","grep"]'), undefined);
	assertEq(stored(file).piConsult.gate.block.join(","), "read,grep");
	assertEq(settings.apply("codex.commandArgs", '["--profile","my profile"]'), undefined);
	assertEq(stored(file).piConsult.codex.commandArgs[1], "my profile", "an embedded space survives");
	assertIncludes(String(settings.apply("gate.block", "[1]")), "non-empty strings");
	assertIncludes(String(settings.apply("gate.block", '["read",null]')), "non-empty strings");
	assertIncludes(String(settings.apply("gate.block", '["  "]')), "non-empty strings");
	assertIncludes(String(settings.apply("gate.block", "{}")), "non-empty strings");
});

test("settings: a sensitive list is shown by its cardinality only", () => {
	const { settings, file } = make("masked");
	settings.apply("claude.commandArgs", '["--token","synthetic-value"]');
	const listing = settings.current().get("claude.commandArgs") ?? "";
	assertEq(listing, "2 arguments (masked)", "the contents never render");
	assertIncludes(JSON.stringify([...settings.current()]), "masked");
	assertEq(stored(file).piConsult.claude.commandArgs[1], "synthetic-value", "the stored value is intact");
});

test("settings dock: the fallback picker starts on the stored selection, not the display", () => {
	const applied: string[] = [];
	const owner = {
		specs: () => [
			{
				key: "fallback.model",
				label: "Fallback model",
				path: ["fallback", "model"],
				kind: "model" as const,
				description: "The model a fallback consult runs on",
				unsetLabel: "Pi default",
				defaultValue: undefined,
				decode: (raw: unknown) => (typeof raw === "string" ? raw : undefined),
			},
		],
		// The row displays pi's default identifier, while nothing is stored.
		current: () => new Map([["fallback.model", "one/fast"]]),
		apply: (id: string, value: string) => {
			applied.push(`${id}=${value}`);
			return undefined;
		},
		reset: () => undefined,
		modelChoices: () => [
			{ value: "one/fast", label: "Fast (one/fast)", search: "one one/fast Fast" },
		],
		modelDefault: () => ({ value: "one/fast", label: "Fast (one/fast)" }),
		modelSelection: () => "",
	};
	const item = new ConsultSettingsPresenter(owner).items()[0];
	const picker = item.submenu?.(String(item.currentValue), () => undefined) as ModelSearchComponent;
	picker.handleInput("\r");
	assertEq(applied.join(","), "fallback.model=", "accepting the default stores no override");
});

test("settings dock: restore removes the namespace and shows the defaults", () => {
	const { settings, file } = make("dock-restore");
	writeFileSync(
		file,
		JSON.stringify({ theme: "light/dark", piConsult: { enabled: false, maxConcurrent: 9 } }),
	);
	const presenter = new ConsultSettingsPresenter(settings);
	assertEq(presenter.items().find((item) => item.id === "enabled")?.currentValue, "false");
	assertEq(presenter.restore(), undefined);
	assertEq(stored(file).piConsult, undefined, "the namespace is gone");
	assertEq(stored(file).theme, "light/dark", "the sibling pi setting survives");
	assertEq(
		presenter.items().find((item) => item.id === "enabled")?.currentValue,
		"true",
		"the rows show the built-in defaults again",
	);
});

test("settings dock: a failed write leaves the displayed value unchanged", () => {
	const { settings, file } = make("dock-rollback");
	const presenter = new ConsultSettingsPresenter(settings);
	assertEq(presenter.items()[0].currentValue, "true");
	// A corrupt document makes every write refuse; the display must not lie.
	writeFileSync(file, "{ not json");
	assertIncludes(String(presenter.apply("enabled", "off")), "refusing");
	assertEq(presenter.items()[0].currentValue, "true", "the row still shows the last committed value");
});

test("settings dock: the view renders labels, values, cursor, and borders", () => {
	const { settings } = make("dock-render");
	const mounted = mount(new ConsultSettingsPresenter(settings));
	const rendered = mounted.view.render(80).join("\n");
	assertIncludes(rendered, "Enabled");
	assertIncludes(rendered, "true");
	assertIncludes(rendered, "→", "the selected row carries pi's cursor");
	assertIncludes(rendered.toLowerCase(), "enter/space to change", "the list keeps pi's hint line");
	mounted.view.selectItem(ConsultSettingsPresenter.RESTORE_ID);
	assertIncludes(
		mounted.view.render(80).join("\n"),
		"Restore defaults",
		"the restore row is reachable past the viewport",
	);
	mounted.view.updateValues(new Map([["enabled", "off"]]));
	assertIncludes(mounted.view.render(80).join("\n"), "false", "an updated value re-renders");
});

test("settings dock: the view pushes focus into the editor it opens", () => {
	const created: ExtensionInputComponent[] = [];
	const view = new ConsultSettingsView(
		[
			{
				id: "note",
				label: "Note",
				currentValue: "1",
				submenu: (): ExtensionInputComponent => {
					const editor = new ExtensionInputComponent("Note", "", () => undefined, () => undefined, {
						initialValue: "1",
					});
					created.push(editor);
					return editor;
				},
			},
		],
		plainTheme,
		() => undefined,
		() => undefined,
	);
	view.focused = true;
	view.handleInput(" ");
	assertEq(created.length, 1, "the editor opened");
	assertEq(created[0].focused, true, "the editor received focus");
	view.focused = false;
	assertEq(created[0].focused, false, "later focus changes reach the editor");
});

test("settings dock: no TUI means the caller lists the settings instead", async () => {
	const { settings } = make("dock-fallback");
	const presenter = (): ConsultSettingsPresenter => new ConsultSettingsPresenter(settings);
	const absent = { shown: false };
	assertEq(
		JSON.stringify(await presenter().present({ hasUI: false, mode: "tui", ui: {} } as never)),
		JSON.stringify(absent),
		"no UI",
	);
	assertEq(
		JSON.stringify(await presenter().present({ hasUI: true, mode: "print", ui: {} } as never)),
		JSON.stringify(absent),
		"print mode",
	);
	assertEq(
		JSON.stringify(await presenter().present({ hasUI: true, mode: "tui", ui: {} } as never)),
		JSON.stringify(absent),
		"no custom",
	);
	assertEq(
		JSON.stringify(await presenter().present({ hasUI: true, mode: "tui" } as never)),
		JSON.stringify(absent),
		"no ui at all",
	);
	assertNotIncludes("", "unused", "the assertion helpers stay wired");
});

test("settings dock: a failed presentation reports why instead of a silent fallback", async () => {
	const { settings } = make("dock-mount-failure");
	const presented = await new ConsultSettingsPresenter(settings).present({
		hasUI: true,
		mode: "tui",
		ui: {
			custom: (): never => {
				throw new Error("no dock here");
			},
		},
	} as never);
	assertEq(presented.shown, false);
	assertIncludes(
		"failure" in presented ? presented.failure : "",
		"no dock here",
		"the presentation failure is carried out, not swallowed",
	);
});

test("settings dock: a row that cannot run is reported and the dock survives", () => {
	const reported: string[] = [];
	const view = new ConsultSettingsView(
		[
			{
				id: "broken",
				label: "Broken",
				currentValue: "1",
				submenu: (): never => {
					throw new Error("theme not initialized");
				},
			},
		],
		plainTheme,
		() => undefined,
		() => undefined,
		(message) => reported.push(message),
	);
	view.handleInput(" ");
	assertEq(reported.length, 1, "the failure is reported once");
	assertIncludes(reported[0], "theme not initialized");
	view.handleInput(" ");
	assertEq(reported.length, 2, "the dock keeps taking input afterwards");
});

test("settings dock: the presenter reports a catalog failure instead of notifying", async () => {
	const { settings } = make("dock-row-failure");
	const presenter = new ConsultSettingsPresenter(settings);
	// The catalog is the presenter's own owner; a failure there is a
	// presentation failure the command must answer for.
	presenter.items = (): never => {
		throw new Error("catalog unavailable");
	};
	const notifications: Array<{ message: string; kind?: string }> = [];
	const presented = await presenter.present({
		hasUI: true,
		mode: "tui",
		ui: {
			custom: (
				factory: (t: unknown, th: unknown, k: unknown, done: () => void) => ConsultSettingsView,
			): Promise<unknown> =>
				new Promise((resolve) => {
					factory(undefined, plainTheme, undefined, () => resolve(undefined));
				}),
			notify: (message: string, kind?: string): void => {
				notifications.push({ message, kind });
			},
		},
	} as never);
	assertEq(presented.shown, false, "a catalog failure is a presentation failure");
	assertIncludes("failure" in presented ? presented.failure : "", "catalog unavailable");
	assertEq(notifications.length, 0, "the presenter itself does not notify a presentation failure");
});

test("settings dock: a row failure reaches the presenter's own notify", async () => {
	const { settings } = make("dock-row-notify");
	const presenter = new ConsultSettingsPresenter(settings);
	const broken = [
		{
			id: "broken",
			label: "Broken",
			currentValue: "1",
			submenu: (): never => {
				throw new Error("theme not initialized");
			},
		},
	];
	presenter.items = () => broken as never;
	const notifications: Array<{ message: string; kind?: string }> = [];
	let view: ConsultSettingsView | undefined;
	const presented = presenter.present({
		hasUI: true,
		mode: "tui",
		ui: {
			custom: (
				factory: (t: unknown, th: unknown, k: unknown, done: () => void) => ConsultSettingsView,
			): Promise<unknown> =>
				new Promise((resolve) => {
					view = factory(undefined, plainTheme, undefined, () => resolve(undefined));
				}),
			notify: (message: string, kind?: string): void => {
				notifications.push({ message, kind });
			},
		},
	} as never);
	view?.handleInput(" ");
	assertEq(notifications.length, 1, "production wiring reports the row failure");
	assertEq(notifications[0].kind, "error");
	assertIncludes(notifications[0].message, "theme not initialized");
	view?.handleInput("\u001b");
	assertEq(JSON.stringify(await presented), JSON.stringify({ shown: true }), "the dock still closes");
});

// The fallback-model row picks from the live catalogue, so it searches rather
// than cycling: typing narrows the list, Enter applies the highlighted model,
// a rejected value keeps the picker open with the reason, and Escape cancels.
test("the model picker searches the catalogue like /model", async () => {
	const options = [
		{ value: "", label: "Pi default (Fast (one/fast))", isDefault: true },
		{ value: "one/fast", label: "Fast (one/fast)", search: "one one/fast Fast" },
		{ value: "one/deep", label: "Deep (one/deep)", search: "one one/deep Deep" },
		{ value: "two/smart", label: "Smart (two/smart)", search: "two two/smart Smart" },
	];
	const applied: string[] = [];
	let cancelled = false;
	const picker = new ModelSearchComponent(
		"Fallback model",
		options,
		plainTheme,
		(value) => {
			applied.push(value);
			return value === "two/smart" ? "two/smart is unavailable" : undefined;
		},
		() => {
			cancelled = true;
		},
		"one/deep",
	);
	const shown = (): string => picker.render(120).join("\n");

	assertIncludes(shown(), "Pi default (Fast (one/fast))", "the default row leads the list");
	assertIncludes(shown(), "· default", "the default row is marked");
	assertIncludes(shown(), "✓ Deep (one/deep)", "the stored selection is marked");

	picker.handleInput("\r");
	assertEq(applied.join(","), "one/deep", "Enter alone keeps the stored selection");

	for (const key of ["s", "m", "a", "r"]) picker.handleInput(key);
	assertIncludes(shown(), "Smart (two/smart)", "the fuzzy match stays");
	assertNotIncludes(shown(), "Deep (one/deep)", "typing narrows away from a mismatch");
	picker.handleInput("\r");
	assertEq(applied.join(","), "one/deep,two/smart", "Enter applies what is highlighted");
	assertIncludes(shown(), "two/smart is unavailable", "the rejection names the reason");
	assert(!cancelled, "a rejection does not close the picker");

	picker.handleInput("\u001b");
	assert(cancelled, "Escape cancels the picker");
});

test("the model picker pages, floats the default, and colors a rejection", () => {
	const many = Array.from({ length: 25 }, (_unused, row) => ({
		value: `p/m${row}`,
		label: `Model ${row} (p/m${row})`,
		search: `p p/m${row} Model ${row}`,
	}));
	const options = [
		{ value: "", label: "Pi default (Model 3 (p/m3))", isDefault: true },
		...many,
	];
	const colors: string[] = [];
	const theme = {
		fg: (color: string, text: string): string => {
			colors.push(color);
			return text;
		},
	};
	let rejected = false;
	const picker = new ModelSearchComponent(
		"Fallback model",
		options,
		theme,
		() => (rejected ? "p/m1 is unavailable" : undefined),
		() => undefined,
		"p/m24",
	);
	const shown = (): string => picker.render(120).join("\n");

	assertIncludes(shown(), "(26/26)", "a long list reports its page position");
	assertIncludes(shown(), "Model 24 (p/m24)", "the stored selection starts on screen");
	assertIncludes(shown(), "Model 15 (p/m15)", "the window ends at the selection");
	assertNotIncludes(shown(), "Model 0 (p/m0)", "the window does not fit every row");

	picker.handleInput("\u001b[5~");
	assertIncludes(shown(), "(16/26)", "PageUp moves the selection one page");
	picker.handleInput("\u001b[6~");
	assertIncludes(shown(), "(26/26)", "PageDown returns it, clamped at the last row");

	picker.handleInput("d");
	assertIncludes(shown(), "Pi default (Model 3 (p/m3))", "typing keeps the default row visible");
	picker.handleInput("\u007f");
	assertIncludes(shown(), "(1/26)", "backspace clears the query and rewinds the list");

	for (const key of ["m", "o", "d", "e", "l", " ", "1"]) picker.handleInput(key);
	rejected = true;
	picker.handleInput("\r");
	assertIncludes(shown(), "p/m1 is unavailable", "the rejection is rendered");
	assertEq(colors.at(-1), "error", "the rejection uses pi's error color");
});

test("settings dock: the model row's picker opens on the stored model", () => {
	const applied: string[] = [];
	const owner = {
		specs: () => [
			{
				key: "fallback.model",
				label: "Fallback model",
				path: ["fallback", "model"],
				kind: "model" as const,
				description: "The model a fallback consult runs on",
			},
		],
		current: () => new Map([["fallback.model", "one/deep"]]),
		apply: (key: string, value: string): string | undefined => {
			applied.push(`${key}=${value}`);
			return undefined;
		},
		reset: () => undefined,
		modelChoices: () => [
			{ value: "one/fast", label: "Fast (one/fast)", search: "one one/fast Fast" },
			{ value: "one/deep", label: "Deep (one/deep)", search: "one one/deep Deep" },
		],
		modelDefault: () => ({ value: "one/fast", label: "Fast (one/fast)" }),
	};
	const item = new ConsultSettingsPresenter(owner).items()[0];
	const picker = item.submenu?.(String(item.currentValue), () => undefined) as ModelSearchComponent;
	picker.handleInput("\r");
	assertEq(applied.join(","), "fallback.model=one/deep", "Enter alone keeps the stored model");
});

test("the model row shows the catalogue identifier an unqualified stored value resolves to", () => {
	const { file } = make("dock-unqualified");
	writeFileSync(file, JSON.stringify({ piConsult: { fallback: { model: "deep" } } }));
	const settings = new ConsultSettings(new ConsultSettingsStore(file), {
		choices: () => [
			{ value: "one/fast", label: "Fast (one/fast)", search: "one one/fast Fast" },
			{ value: "one/deep", label: "Deep (one/deep)", search: "one one/deep Deep" },
		],
		defaultChoice: () => ({ value: "one/fast", label: "Fast (one/fast)" }),
		resolve: (configured?: string) => {
			const value = configured === undefined
				? "one/fast"
				: configured.includes("/") ? configured : `one/${configured}`;
			return { value, label: value, model: {} as never };
		},
		unset: () => undefined,
	});
	const item = row(new ConsultSettingsPresenter(settings), "fallback.model");
	assertEq(String(item?.currentValue), "one/deep", "the row shows the resolved identifier");
	const picker = item?.submenu?.(String(item.currentValue), () => undefined) as ModelSearchComponent;
	assertIncludes(picker.render(120).join("\n"), "✓ Deep (one/deep)", "the stored model is checked");
	picker.handleInput("\r");
	assertEq(stored(file).piConsult.fallback.model, "one/deep",
		"Enter keeps the same model, now stored qualified");
});

test("the picker's default row searches the catalogue text of the same model", () => {
	const owner = {
		specs: () => [
			{
				key: "fallback.model",
				label: "Fallback model",
				path: ["fallback", "model"],
				kind: "model" as const,
				description: "The model a fallback consult runs on",
			},
		],
		current: () => new Map([["fallback.model", "one/deep"]]),
		apply: () => undefined,
		reset: () => undefined,
		modelChoices: () => [
			{ value: "one/fast", label: "Fast (one/fast)", search: "one one/fast Fast" },
			{ value: "one/deep", label: "Deep (one/deep)", search: "one one/deep Deep" },
		],
		modelDefault: () => ({ value: "one/fast", label: "Fast (one/fast)" }),
	};
	const item = new ConsultSettingsPresenter(owner).items()[0];
	const picker = item.submenu?.(String(item.currentValue), () => undefined) as ModelSearchComponent;
	for (const key of ["o", "n", "e", "o"]) picker.handleInput(key);
	assertIncludes(picker.render(120).join("\n"), "Pi default (Fast (one/fast))",
		"the default row matches the text its catalogue row matches");
});

// The production owner, with a catalogue that deliberately knows nothing of
// the CLI-only identifiers a consultant may name.
function withCatalogue(file: string): ConsultSettings {
	const store = new ConsultSettingsStore(file);
	return new ConsultSettings(store, {
		choices: () => [{ value: "one/fast", label: "Fast (one/fast)", search: "one one/fast Fast" }],
		defaultChoice: () => ({ value: "one/fast", label: "Fast (one/fast)" }),
		resolve: (configured?: string) =>
			configured === "one/fast"
				? { value: "one/fast", label: "Fast (one/fast)", model: { provider: "one", id: "fast", name: "Fast" } }
				: undefined,
		// The real deletion, so clearing the fallback row can be observed.
		unset: () => store.unset(["fallback", "model"]),
	});
}

test("settings: only the fallback row reads the live catalogue", () => {
	const dir = join(scratchDir(), `kinds-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	const settings = withCatalogue(join(dir, "settings.json"));
	const modelRows = settings.specs().filter((spec) => spec.kind === "model");
	assertEq(modelRows.map((spec) => spec.key).join(","), "fallback.model", "the consultant models are free strings");
});

test("settings: a consultant model accepts any identifier and clears alone", () => {
	const dir = join(scratchDir(), `models-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	const settings = withCatalogue(file);
	assertEq(settings.apply("claude.model", "cli-only-a"), undefined);
	assertEq(settings.apply("codex.model", "cli-only-b"), undefined);
	assertEq(settings.apply("fallback.model", "one/fast"), undefined);
	assertEq(settings.apply("claude.model", ""), undefined);
	assertEq(stored(file).piConsult.claude.model, undefined, "clearing removes only the claude override");
	assertEq(stored(file).piConsult.codex.model, "cli-only-b", "the codex override survives");
	assertEq(stored(file).piConsult.fallback.model, "one/fast", "the fallback override survives");
});

test("settings: an empty list edits to the declared default only where one exists", () => {
	const { settings, file } = make("prod-empty-lists");
	assertEq(settings.apply("gate.allow", '["mcp__one"]'), undefined);
	assertEq(settings.apply("gate.allow", "[]"), undefined);
	assertEq(stored(file).piConsult.gate.allow, undefined, "an empty allow-list removes the override");
	assertEq((settings.current().get("gate.allow") ?? "").length > 0, true, "and the declared names show");
	assertEq(settings.apply("gate.block", "[]"), undefined);
	assertEq(JSON.stringify(stored(file).piConsult.gate.block), "[]", "an empty block list is a stored list");
	assertEq(settings.apply("claude.commandArgs", "[]"), undefined);
	assertEq(JSON.stringify(stored(file).piConsult.claude.commandArgs), "[]");
});

test("settings dock: the fallback picker follows the stored selection, both ways", () => {
	const dir = join(scratchDir(), `picker-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	const settings = withCatalogue(file);
	assertEq(settings.apply("fallback.model", "one/fast"), undefined);
	const presenter = new ConsultSettingsPresenter(settings);
	const item = row(presenter, "fallback.model");
	assert(item !== undefined, "the fallback row exists");
	const picker = item?.submenu?.("Fast (one/fast)", () => undefined) as ModelSearchComponent;
	// The stored selection is explicit, so the default row is not what Enter
	// would accept: the picker opens on one/fast and keeps it.
	picker.handleInput("\r");
	assertEq(stored(file).piConsult.fallback.model, "one/fast", "an explicit selection is kept");
	const cleared = withCatalogue(file);
	assertEq(cleared.apply("fallback.model", "one/fast"), undefined);
	assertEq(cleared.apply("fallback.model", ""), undefined);
	const unset = row(new ConsultSettingsPresenter(cleared), "fallback.model");
	const inherit = unset?.submenu?.("Fast (one/fast)", () => undefined) as ModelSearchComponent;
	inherit.handleInput("\r");
	assertEq(stored(file).piConsult.fallback.model, undefined, "the default row stores no override");

	const explicit = withCatalogue(file);
	assertEq(explicit.apply("fallback.model", "one/fast"), undefined);
	const reopened = row(new ConsultSettingsPresenter(explicit), "fallback.model");
	const second = reopened?.submenu?.("Fast (one/fast)", () => undefined) as ModelSearchComponent;
	second.handleInput("\r");
	assertEq(stored(file).piConsult.fallback.model, "one/fast", "an explicit selection is preserved");
});

test("settings dock: a model is typed, cleared, and never touches the fallback", () => {
	const dir = join(scratchDir(), `dock-model-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	const settings = withCatalogue(file);
	assertEq(settings.apply("fallback.model", "one/fast"), undefined);
	const presenter = new ConsultSettingsPresenter(settings);
	mount(presenter);
	const editor = openEditor(presenter, "claude.model").component;
	for (const key of "cli-only-a") editor.handleInput(key);
	editor.handleInput("\r");
	assertEq(stored(file).piConsult.claude.model, "cli-only-a", "the typed identifier is stored");
	assertEq(stored(file).piConsult.fallback.model, "one/fast", "the fallback selection is untouched");
	const cleared = openEditor(presenter, "claude.model").component;
	for (let i = 0; i < "cli-only-a".length; i += 1) cleared.handleInput("\u007f");
	cleared.handleInput("\r");
	assertEq(stored(file).piConsult.claude.model, undefined, "an empty submit clears the override");
	assertEq(stored(file).piConsult.fallback.model, "one/fast", "and still leaves the fallback alone");
});

test("settings dock: an effort is cleared through its leading default row", () => {
	const { settings, file } = make("prod-dock-effort");
	assertEq(settings.apply("claude.effort", "high"), undefined);
	const presenter = new ConsultSettingsPresenter(settings);
	const item = row(presenter, "claude.effort");
	const selector = item?.submenu?.(String(item.currentValue), () => undefined) as { handleInput(input: string): void };
	selector.handleInput("\u001b[A");
	selector.handleInput("\r");
	assertEq(stored(file).piConsult.claude.effort, undefined, "the default row removes the stored effort");
});

test("settings dock: a group opens in the mounted dock with one border pair", async () => {
	const { settings } = make("prod-dock-borders");
	const mounted = mount(new ConsultSettingsPresenter(settings));
	const width = 80;
	const border = "─".repeat(width);
	mounted.view.selectItem("group.claude");
	mounted.view.handleInput("\r");
	const child = mounted.view.render(width);
	assertIncludes(child.join("\n"), "Command arguments", "the group's rows are shown");
	assertIncludes(child.join("\n"), "Timeout (seconds)");
	assertEq(
		child.filter((line) => line === border).length,
		2,
		"the mounted group has exactly one border pair",
	);
	mounted.view.handleInput("\u001b");
	assertEq(mounted.completed(), false, "Escape returns to the root without closing the dock");
	assertIncludes(mounted.view.render(width).join("\n"), "Claude", "the root is showing again");
	mounted.view.handleInput("\u001b");
	await mounted.outcome;
	assertEq(mounted.completed(), true, "the second Escape closes the dock");
});

test("settings dock: the mounted group forwards keys to a model editor", () => {
	const dir = join(scratchDir(), `dock-mount-model-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "settings.json");
	const settings = withCatalogue(file);
	const mounted = mount(new ConsultSettingsPresenter(settings));
	mounted.view.selectItem("group.claude");
	mounted.view.handleInput("\r");
	mounted.view.selectItem("claude.model");
	mounted.view.handleInput("\r");
	for (const key of "cli-only-a") mounted.view.handleInput(key);
	mounted.view.handleInput("\r");
	assertEq(stored(file).piConsult.claude.model, "cli-only-a", "the mounted editor commits the typed identifier");
	mounted.view.handleInput("\u001b");
	mounted.view.handleInput("\u001b");
});
