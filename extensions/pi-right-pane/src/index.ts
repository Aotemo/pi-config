import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Component, type KeybindingsManager, truncateToWidth, type TuiMouseEventResult, visibleWidth } from "@earendil-works/pi-tui";
import { StockPiDock } from "./dock.js";
import { publishRightPaneHost, type RightPaneHost, registerRightPaneTab, rightPaneStatuses, rightPaneTabs } from "./registry.js";
import { RightPaneShell } from "./shell.js";

type ToggleButton = { from: number; to: number; run: () => void };

/**
 * Right pane host: splits the fullscreen renderer into transcript | divider |
 * pane, renders one toggle button per registered tab above the editor, and
 * publishes itself so other extensions can add tabs.
 */
export default function rightPaneExtension(pi: ExtensionAPI): void {
	if (process.env.PI_RIGHT_PANE_DISABLED === "1") return;
	let session: { dispose(): void; refreshLinks(): void } | undefined;

	pi.on("session_start", (_event, ctx) => {
		session?.dispose();
		session = undefined;
		if (ctx.mode !== "tui" || "setRightPane" in ctx.ui) return;

		ctx.ui.setWidget("pi-right-pane", (tui, theme) => {
			let buttons: ToggleButton[] = [];
			let dock: StockPiDock;
			const keys: Pick<KeybindingsManager, "matches"> = { matches: (data, action) => dock.keys.matches(data, action) };
			const shell = new RightPaneShell(tui, theme, keys, {
				tui,
				theme,
				cwd: ctx.cwd,
				keys,
				focusEditor: () => dock.focusEditor(),
				close: () => dock.setOpen(false),
				requestRender: () => tui.requestRender(),
				notify: (message, level) => ctx.ui.notify(message, level ?? "info"),
			});
			dock = new StockPiDock(tui, shell, {
				matches: (href) => shell.matchesLink(href),
				open: (href) => {
					dock.setOpen(true);
					dock.focus();
					shell.openLink(href);
				},
			}, (reason) => ctx.ui.notify(reason, "warning"), (text) => theme.fg("dim", text));

			const host: RightPaneHost = {
				register: registerRightPaneTab,
				activate(id) {
					if (!dock.isSupported()) {
						ctx.ui.notify("右栏需要兼容的 Pi 全屏模式。", "warning");
						return;
					}
					dock.setOpen(true);
					dock.focus();
					shell.show(id);
				},
				toggle(id) {
					if (dock.isSupported() && dock.isOpen() && shell.active() === id) {
						dock.setOpen(false);
						return;
					}
					host.activate(id);
				},
				active: () => shell.active(),
				isOpen: () => dock.isOpen(),
				isSupported: () => dock.isSupported(),
				refresh: () => tui.requestRender(),
			};
			const detach = publishRightPaneHost(host);

			const toggleRow = (width: number): string => {
				buttons = [];
				let line = "";
				let first = true;
				for (const tab of rightPaneTabs()) {
					const active = dock.isOpen() && shell.active() === tab.id;
					const label = `[${tab.title} ${active ? "◂" : "▸"}]`;
					const cells = visibleWidth(label);
					if (visibleWidth(line) + (first ? 0 : 1) + cells > width) break;
					if (!first) line += " ";
					const from = visibleWidth(line);
					line += active ? theme.fg("accent", label) : theme.fg("muted", label);
					buttons.push({ from, to: from + cells, run: () => host.toggle(tab.id) });
					first = false;
				}
				if (dock.isOpen() && !dock.isVisible()) line += theme.fg("warning", " 窗口太窄，右栏暂收");
				const statuses = rightPaneStatuses();
				if (statuses.length > 0) line += `${line === "" ? "" : "  "}${statuses.join("  ")}`;
				return line;
			};

			const widget: Component & { dispose(): void } = {
				render: (width) => {
					dock.mount(widget);
					if (!dock.isSupported()) return [];
					return [truncateToWidth(toggleRow(width), width)];
				},
				handleMouse: (event): TuiMouseEventResult | undefined => {
					if (event.type === "wheel" || event.button !== "left") return undefined;
					if (event.type === "press") return { handled: true, focus: false, render: false };
					if (event.type !== "click") return undefined;
					const action = buttons.find(({ from, to }) => event.x >= from && event.x < to);
					if (!action) return undefined;
					action.run();
					return { handled: true };
				},
				invalidate: () => { if (!dock.isVisible()) shell.invalidate(); },
				dispose: () => {
					detach();
					dock.dispose();
					shell.dispose();
				},
			};

			const current = { dispose: widget.dispose, refreshLinks: () => dock.refreshLinks() };
			session = current;
			return widget;
		}, { placement: "aboveEditor" });
	});

	pi.on("session_shutdown", () => {
		session?.dispose();
		session = undefined;
	});
	pi.on("message_start", () => session?.refreshLinks());
	pi.on("message_update", () => session?.refreshLinks());
	pi.on("message_end", () => session?.refreshLinks());
	pi.on("session_compact", () => session?.refreshLinks());
	pi.on("session_tree", () => session?.refreshLinks());
}
