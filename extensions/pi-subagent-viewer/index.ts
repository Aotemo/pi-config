import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerRightPaneTab, rightPane, setRightPaneStatus } from "../pi-right-pane/dist/src/registry.js";
import { SUBAGENT_VIEW_EVENT, type ViewerEvent } from "../subagent/viewer-events.ts";
import { SubagentPane } from "./pane.ts";
import { ViewerState } from "./state.ts";

const TAB = "agents";

export default function subagentViewer(pi: ExtensionAPI): void {
	if (process.env.PI_SUBAGENT_VIEWER_DISABLED === "1" || process.env.PI_RIGHT_PANE_DISABLED === "1") return;
	let dispose: (() => void) | undefined;

	pi.on("session_start", (_event, ctx) => {
		dispose?.();
		dispose = undefined;
		if (ctx.mode !== "tui") return;
		const state = new ViewerState();
		const unregister = registerRightPaneTab({
			id: TAB,
			title: TAB,
			order: 30,
			create: (context) => new SubagentPane(context, state, (title, placeholder, options) =>
				ctx.ui.input(title, placeholder, options)),
		});
		const unsubscribe = pi.events.on(SUBAGENT_VIEW_EVENT, (data) => {
			const event = data as ViewerEvent;
			if (!state.apply(event)) return;
			if (event.type === "event") {
				const host = rightPane();
				if (host?.isOpen() && host.active() === TAB) host.refresh();
				return;
			}
			let running = 0;
			let pending = 0;
			for (const batch of state.batches.values()) {
				if (!batch.steer) continue;
				for (const task of batch.tasks) {
					if (task.status === "running" || task.status === "starting") running++;
					if (task.status === "pending") pending++;
				}
			}
			setRightPaneStatus(TAB, running || pending ? ctx.ui.theme.fg("dim", `agents ${running} 运行 / ${pending} 排队`) : undefined);
		});
		dispose = () => {
			unsubscribe();
			unregister();
			setRightPaneStatus(TAB, undefined);
		};
	});

	pi.on("session_shutdown", () => {
		dispose?.();
		dispose = undefined;
	});

	pi.registerCommand("agents", {
		description: "Open or close the subagent viewer",
		handler: async (_args, ctx) => {
			const host = rightPane();
			if (!host?.isSupported()) {
				ctx.ui.notify("agents 右栏需要兼容的 Pi 全屏模式。", "warning");
				return;
			}
			host.toggle(TAB);
		},
	});
}
