import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type KeybindingsManager,
	truncateToWidth,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { type RightPaneContext, rightPaneTabs, type RightPaneTab, type RightPaneView } from "./registry.js";

type Button = { from: number; to: number; run: () => void };

/** The docked component: one tab bar row plus the active tab's rows. */
export class RightPaneShell implements Component {
	readonly capturesViewportInput = true;
	focused = false;
	private readonly views = new Map<string, RightPaneView>();
	private activeId: string | undefined;
	private buttons: Button[] = [];
	private disposed = false;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		readonly keys: Pick<KeybindingsManager, "matches">,
		private readonly context: RightPaneContext,
	) {}

	tabs(): RightPaneTab[] {
		return rightPaneTabs();
	}

	active(): string | undefined {
		return this.activeId;
	}

	/** Create the view for a tab once; the view keeps its state while the pane is closed. */
	view(tab: RightPaneTab): RightPaneView {
		let view = this.views.get(tab.id);
		if (!view) {
			view = tab.create(this.context);
			this.views.set(tab.id, view);
		}
		return view;
	}

	activeView(): RightPaneView | undefined {
		const tab = this.tabs().find((candidate) => candidate.id === this.activeId);
		return tab ? this.view(tab) : undefined;
	}

	show(id: string): void {
		const tab = this.tabs().find((candidate) => candidate.id === id);
		if (!tab) return;
		if (this.activeId !== id) {
			this.activeView()?.deactivate?.();
			this.activeId = id;
		}
		const view = this.view(tab);
		view.activate?.();
		this.context.requestRender();
	}

	/** True when the tab claims a transcript link. */
	matchesLink(href: string): boolean {
		return this.tabs().some((tab) => tab.matchesLink?.(href) === true);
	}

	openLink(href: string): void {
		const tab = this.tabs().find((candidate) => candidate.matchesLink?.(href) === true);
		if (!tab) return;
		this.show(tab.id);
		this.view(tab).openLink?.(href);
	}

	render(width: number): string[] {
		const rows = Math.max(2, this.tui.terminal.rows);
		const bodyRows = rows - 1;
		this.buttons = [];
		const lines = [this.tabBar(width)];
		const view = this.activeView();
		if (view) {
			view.focused = this.focused;
			view.resize?.(width, bodyRows);
			const body = view.render(width);
			for (let index = 0; index < bodyRows; index++) lines.push(body[index] ?? "");
		} else {
			for (let index = 0; index < bodyRows; index++) lines.push("");
		}
		return lines.map((line) => truncateToWidth(line, width));
	}

	private tabBar(width: number): string {
		const tabs = this.tabs();
		const closeLabel = "[关闭]";
		const closeWidth = visibleWidth(closeLabel);
		const limit = Math.max(0, width - closeWidth - 2);
		let line = "";
		let first = true;
		for (const tab of tabs) {
			const label = ` ${tab.title} `;
			const cells = visibleWidth(label);
			const separator = first ? 0 : 1;
			if (visibleWidth(line) + separator + cells > limit) break;
			if (!first) line += this.theme.fg("borderMuted", "│");
			const active = tab.id === this.activeId;
			const text = active
				? this.theme.bg("selectedBg", this.theme.fg("accent", label))
				: this.theme.fg("muted", label);
			const from = visibleWidth(line);
			line += text;
			this.buttons.push({ from, to: from + cells, run: () => this.show(tab.id) });
			first = false;
		}
		const pad = Math.max(1, width - visibleWidth(line) - closeWidth);
		const closeFrom = visibleWidth(line) + pad;
		this.buttons.push({ from: closeFrom, to: closeFrom + closeWidth, run: () => this.context.close() });
		return `${line}${" ".repeat(pad)}${this.theme.fg("dim", closeLabel)}`;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") return this.forward({ ...event, y: event.y - 1 });
		if (event.y === 0) {
			if (event.type === "press") return { handled: true, focus: true };
			if (event.type !== "click" || event.button !== "left") return undefined;
			this.buttons.find(({ from, to }) => event.x >= from && event.x < to)?.run();
			return { handled: true };
		}
		const result = this.forward({ ...event, y: event.y - 1, height: event.height - 1 });
		if (result) return result;
		return event.type === "press" ? { handled: true, focus: true } : undefined;
	}

	private forward(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return this.activeView()?.handleMouse?.(event);
	}

	handleInput(data: string): void {
		const view = this.activeView();
		if (!view) return;
		if (!view.wantsKeys?.() && this.keys.matches(data, "tui.input.tab")) {
			this.cycle(1);
			return;
		}
		view.handleInput?.(data);
	}

	private cycle(delta: number): void {
		const tabs = this.tabs();
		if (tabs.length < 2) return;
		const index = tabs.findIndex((tab) => tab.id === this.activeId);
		const next = tabs[(index + delta + tabs.length) % tabs.length];
		if (next) this.show(next.id);
	}

	invalidate(): void {
		for (const view of this.views.values()) view.invalidate();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const view of this.views.values()) view.dispose?.();
		this.views.clear();
	}
}
