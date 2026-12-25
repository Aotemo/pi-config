import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { registerRightPaneTab, rightPane, setRightPaneStatus } from "../pi-right-pane/dist/src/registry.js";
import { discoverAgents } from "../subagent/agents.ts";
import { updateAgentDefinition } from "./agent-config.ts";
import { SUBAGENT_VIEW_EVENT, type ViewerEvent } from "../subagent/viewer-events.ts";
import { SubagentPane } from "./pane.ts";
import { ViewerState } from "./state.ts";

const TAB = "agents";

export default function subagentViewer(pi: ExtensionAPI): void {
	if (process.env.PI_SUBAGENT_VIEWER_DISABLED === "1" || process.env.PI_RIGHT_PANE_DISABLED === "1") return;
	let dispose: (() => void) | undefined;
	let current: ViewerState | undefined;

	pi.on("session_start", (_event, ctx) => {
		dispose?.();
		dispose = undefined;
		if (ctx.mode !== "tui") return;
		const state = new ViewerState();
		current = state;
		const ui: ExtensionUIContext = ctx.ui;
		const unregister = registerRightPaneTab({
			id: TAB,
			title: TAB,
			order: 30,
			create: (context) => new SubagentPane(context, state, ui, {
				models: () => ctx.modelRegistry.getAvailable()
					.map((model) => `${model.provider}/${model.id}`)
					.sort((a, b) => a.localeCompare(b)),
				agents: () => discoverAgents(ctx.cwd, "both").agents.map((agent) => ({
					name: agent.name,
					filePath: agent.filePath,
					model: agent.model,
					tools: agent.tools,
					source: agent.source,
				})),
			}, () => rightPane()?.activate(TAB)),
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
				for (const task of batch.tasks) {
					if (task.status === "running" || task.status === "starting") running++;
					if (task.status === "pending") pending++;
				}
			}
			setRightPaneStatus(TAB, running || pending
				? ctx.ui.theme.fg("dim", `agents ${running} 运行 / ${pending} 排队`)
				: undefined);
		});
		dispose = () => {
			unsubscribe();
			unregister();
			setRightPaneStatus(TAB, undefined);
			if (current === state) current = undefined;
		};
	});

	pi.on("session_shutdown", () => {
		dispose?.();
		dispose = undefined;
	});

	pi.registerCommand("agents", {
		description: "Open the subagent viewer, or run /agents <continue|stop|model> ...",
		handler: async (args, ctx) => {
			const input = args.trim();
			if (!input) {
				const host = rightPane();
				if (!host?.isSupported()) {
					ctx.ui.notify("agents 右栏需要兼容的 Pi 全屏模式。", "warning");
					return;
				}
				host.toggle(TAB);
				return;
			}
			const [action = "", ...rest] = input.split(/\s+/);
			const text = rest.join(" ").trim();
			if (action === "model") {
				const [agent, value] = text.split(/\s+/);
				if (!agent) {
					ctx.ui.notify("用法：/agents model <agent> <provider/model|->", "warning");
					return;
				}
				const definition = discoverAgents(ctx.cwd, "both").agents.find((entry) => entry.name === agent);
				if (!definition) {
					ctx.ui.notify(`找不到 agent "${agent}"`, "warning");
					return;
				}
				try {
					await updateAgentDefinition(definition.filePath, definition.name, { model: value && value !== "-" ? value : null });
					ctx.ui.notify(`已写入 ${definition.filePath}：模型 ${value && value !== "-" ? value : "继承"}；下次启动生效`);
				} catch (error) {
					ctx.ui.notify(String(error), "warning");
				}
				return;
			}
			if (action !== "continue" && action !== "stop") {
				ctx.ui.notify("用法：/agents [continue <序号>|stop <序号>|model <agent> <provider/model|->]", "warning");
				return;
			}
			const batch = current ? [...current.batches.values()].at(-1) : undefined;
			const index = Number(text) - 1;
			const task = batch?.tasks[index];
			if (!batch?.controls || !task) {
				ctx.ui.notify("找不到该任务序号；先打开 /agents 查看列表。", "warning");
				return;
			}
			const result = action === "continue" ? batch.controls.continue(index) : batch.controls.stop(index);
			ctx.ui.notify(result.ok
				? `#${index + 1} ${action === "continue" ? "已开始继续" : "正在停止"}`
				: `#${index + 1}：${result.reason}`, result.ok ? "info" : "warning");
		},
	});
}
