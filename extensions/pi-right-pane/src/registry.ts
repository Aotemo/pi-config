/**
 * Shared right-pane registry.
 *
 * Each extension is loaded through its own jiti module graph, so a plain module
 * singleton would be duplicated per package. The registry and the host handle
 * therefore live on `globalThis` behind `Symbol.for` keys: every package sees
 * the same tabs, no matter which one loaded first.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component, KeybindingsManager, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

export interface RightPaneContext {
	readonly tui: TUI;
	readonly theme: Theme;
	readonly cwd: string;
	/** Keybindings of the running editor, so views follow the user's configuration. */
	readonly keys: Pick<KeybindingsManager, "matches">;
	/** Return keyboard focus to the prompt editor. */
	focusEditor(): void;
	/** Close the whole pane, whichever tab is active. */
	close(): void;
	requestRender(): void;
	notify(message: string, level?: "info" | "warning"): void;
}

/**
 * A tab body. The host owns the tab bar, so a view renders only the rows below
 * it: `resize()` announces the width and the rows available, `render()` returns
 * at most that many lines.
 */
export interface RightPaneView extends Component {
	/** Set by the host from its own focus state before every render. */
	focused?: boolean;
	/** True while the view edits text, so the host stops stealing Tab. */
	wantsKeys?(): boolean;
	resize?(width: number, rows: number): void;
	activate?(): void;
	deactivate?(): void;
	/** Open a link routed by `RightPaneTab.matchesLink`. */
	openLink?(href: string): void;
	dispose?(): void;
}

export interface RightPaneTab {
	/** Stable id, used by commands and by the host's tab bar. */
	id: string;
	/** Tab label, kept short: the pane can be 36 columns wide. */
	title: string;
	/** Lower sorts first; default 100. */
	order?: number;
	create(context: RightPaneContext): RightPaneView;
	/** Claim transcript links this tab can open. */
	matchesLink?(href: string): boolean;
}

export interface RightPaneHost {
	register(tab: RightPaneTab): () => void;
	/** Open the pane on a tab and focus it. */
	activate(id: string): void;
	/** Open the pane on a tab, or close it when that tab is already active. */
	toggle(id: string): void;
	active(): string | undefined;
	isOpen(): boolean;
	isSupported(): boolean;
	/** Repaint after the tab set changed. */
	refresh(): void;
}

const REGISTRY = Symbol.for("pi-right-pane:registry");
const HOST = Symbol.for("pi-right-pane:host");
const STATUS = Symbol.for("pi-right-pane:status");

function bag(): Record<symbol, unknown> {
	return globalThis as unknown as Record<symbol, unknown>;
}

function registry(): Map<string, RightPaneTab> {
	const globals = bag();
	let map = globals[REGISTRY] as Map<string, RightPaneTab> | undefined;
	if (!map) {
		map = new Map();
		globals[REGISTRY] = map;
	}
	return map;
}

function statusRegistry(): Map<string, string> {
	const globals = bag();
	let map = globals[STATUS] as Map<string, string> | undefined;
	if (!map) {
		map = new Map();
		globals[STATUS] = map;
	}
	return map;
}

/** Inline status fragments rendered beside the toggle buttons, in insertion order. */
export function rightPaneStatuses(): string[] {
	return [...statusRegistry().values()].filter((text) => text !== "");
}

/** Set or clear an inline status fragment rendered beside the toggle buttons. */
export function setRightPaneStatus(key: string, text: string | undefined): void {
	const map = statusRegistry();
	if (text === undefined || text === "") map.delete(key);
	else map.set(key, text);
	rightPane()?.refresh();
}

/** Tabs currently known to the host, in display order. */
export function rightPaneTabs(): RightPaneTab[] {
	return [...registry().values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.title.localeCompare(b.title));
}

/** The host of the running session, when pi-right-pane is installed and loaded. */
export function rightPane(): RightPaneHost | undefined {
	return bag()[HOST] as RightPaneHost | undefined;
}

/** Register a tab once; the host picks it up immediately, even after it started. */
export function registerRightPaneTab(tab: RightPaneTab): () => void {
	const map = registry();
	map.set(tab.id, tab);
	rightPane()?.refresh();
	return () => {
		if (map.get(tab.id) === tab) map.delete(tab.id);
	};
}

/** Called by the host when it takes over; returns a detach for shutdown. */
export function publishRightPaneHost(host: RightPaneHost): () => void {
	const globals = bag();
	const previous = globals[HOST] as RightPaneHost | undefined;
	globals[HOST] = host;
	return () => {
		if (globals[HOST] === host) globals[HOST] = previous;
	};
}

export type { Component, KeybindingsManager, TUI, TuiMouseEvent, TuiMouseEventResult };
