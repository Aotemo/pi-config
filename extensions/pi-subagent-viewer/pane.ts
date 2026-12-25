import { isAbsolute, relative, sep } from "node:path";
import type { ExtensionUIContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	replaceControlCharacters, stripTerminalSequences, truncateToWidth, type TuiMouseEvent,
	type TuiMouseEventResult, visibleWidth, wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { RightPaneContext, RightPaneView } from "../pi-right-pane/dist/src/registry.js";
import { type Artifact, isActiveTask, type ViewStatus } from "../subagent/viewer-events.ts";
import { updateAgentDefinition } from "./agent-config.ts";
import { ArtifactPreview } from "./file-preview.ts";
import type { Activity, BatchState, TaskState, ViewerState } from "./state.ts";

const SECTIONS = ["task", "output", "files"] as const;
type Section = (typeof SECTIONS)[number];
type Hit = { row: number; start: number; end: number; run(): void };
type Action = { label: string; active?: boolean; run?: () => void };

export interface AgentSummary {
	name: string;
	filePath: string;
	model?: string;
	tools?: string[];
	source: "user" | "project";
}

export interface AgentSource {
	models(): string[];
	agents(): AgentSummary[];
}

const STATUS: Record<ViewStatus, [label: string, color: ThemeColor]> = {
	pending: ["排队", "muted"],
	starting: ["启动", "warning"],
	running: ["运行", "accent"],
	completed: ["完成", "success"],
	failed: ["失败", "error"],
	aborted: ["中断", "warning"],
	skipped: ["跳过", "muted"],
};

function oneLine(text: string): string {
	return replaceControlCharacters(stripTerminalSequences(text)).trim();
}

function textRows(text: string, width: number): string[] {
	return stripTerminalSequences(text.replaceAll("\r\n", "\n")).split("\n")
		.flatMap((line) => wrapTextWithAnsi(replaceControlCharacters(line.replaceAll("\t", "    ")), width));
}

export class SubagentPane implements RightPaneView {
	private height = 0;
	private hits: Hit[] = [];
	private shown?: BatchState;
	private batchId?: string;
	private agentIndex = 0;
	private section: Section = "output";
	private fileIndex = 0;
	private preview?: ArtifactPreview;
	private previewTop = 0;
	private offset?: number;
	private maxOffset = 0;
	private pageRows = 1;
	private agentListEnd = 1;
	private dialog?: AbortController;
	private disposed = false;
	private activityRows = new WeakMap<Activity, { width: number; text: string; kind: Activity["kind"]; lines: string[] }>();
	private wrapped?: { width: number; text: string; lines: string[] };

	constructor(
		private readonly context: RightPaneContext,
		private readonly state: ViewerState,
		private readonly ui: ExtensionUIContext,
		private readonly source: AgentSource,
		/** A dialog takes keyboard focus; hand it back to the pane when it closes. */
		private readonly refocus: () => void,
	) {}

	resize(_width: number, rows: number): void {
		this.height = rows;
	}

	invalidate(): void {
		this.activityRows = new WeakMap();
		this.wrapped = undefined;
		this.preview?.invalidate();
	}

	dispose(): void {
		this.disposed = true;
		this.dialog?.abort();
		this.preview?.dispose();
		this.preview = undefined;
	}

	render(width: number): string[] {
		this.hits = [];
		const theme = this.context.theme;
		const batches = [...this.state.batches.values()];
		const batch = (this.batchId && this.state.batches.get(this.batchId)) || batches.at(-1);
		if (batch !== this.shown) {
			this.shown = batch;
			this.agentIndex = 0;
			this.fileIndex = 0;
			this.selectSection("output");
		}
		const index = batch ? batches.indexOf(batch) : -1;
		const previous = index > 0 ? batches[index - 1] : undefined;
		const next = index >= 0 ? batches[index + 1] : undefined;
		const history = this.actions(0, [
			{ label: "[‹]", run: batch && previous ? () => { this.batchId = previous.id; } : undefined },
			{ label: "[›]", run: batch && next ? () => { this.batchId = next.id; } : undefined },
			{ label: "[配置]", run: () => { void this.configureAgent(); } },
		]);
		const task = batch?.tasks[this.agentIndex];
		if (!batch || !task) {
			return [
				history + theme.fg("muted", "  未启动 subagent"),
				"",
				theme.fg("dim", "点 [配置] 先设置各 agent 的默认模型或工具集，再启动 subagent。"),
			].map((line) => truncateToWidth(line, width));
		}
		const done = batch.tasks.filter(({ status }) => !isActiveTask(status)).length;
		const lines = [history + theme.fg("muted", `  #${batch.number} ${batch.mode} · ${done}/${batch.tasks.length}`)];
		const reserved = this.preview ? 8 : 5;
		const count = Math.min(batch.tasks.length, 8, Math.max(1, Math.floor((this.height - reserved) / 2)));
		const first = Math.max(0, this.agentIndex - count + 1);
		batch.tasks.slice(first, first + count).forEach((job, offset) => {
			const i = first + offset;
			const [status, color] = STATUS[job.status];
			const rowIndex = lines.length;
			// Per-task actions; nothing here retargets with the selection.
			const actions = this.rowActions(batch, i);
			let actionWidth = actions.reduce((sum, action) => sum + visibleWidth(action.label), 0)
				+ Math.max(0, actions.length - 1);
			while (actions.length && actionWidth + 10 > width) {
				actions.pop();
				actionWidth = actions.reduce((sum, action) => sum + visibleWidth(action.label), 0)
					+ Math.max(0, actions.length - 1);
			}
			const leftWidth = Math.max(8, width - (actionWidth ? actionWidth + 1 : 0));
			const label = ` ${i === this.agentIndex ? "›" : " "} ${i + 1}. ${theme.fg(color, status)} ${oneLine(job.agent)} ` +
				theme.fg("dim", oneLine(job.task.slice(0, 250)));
			let row = truncateToWidth(label, leftWidth, "…", true);
			this.hits.push({ row: rowIndex, start: 0, end: leftWidth, run: () => this.selectAgent(i) });
			let x = leftWidth;
			for (const action of actions) {
				row += " ";
				x += 1;
				this.hits.push({ row: rowIndex, start: x, end: x + visibleWidth(action.label), run: action.run });
				row += theme.fg("muted", action.label);
				x += visibleWidth(action.label);
			}
			lines.push(i === this.agentIndex ? theme.bg("selectedBg", row) : row);
		});
		this.agentListEnd = lines.length;
		lines.push(theme.fg("dim", ` 模型：${task.model ?? "继承主会话"} · 定义：${task.definitionPath ? this.fileLabel(task.definitionPath) : "无"}`));
		lines.push(this.actions(lines.length, [
			{ label: "[任务]", active: this.section === "task", run: () => this.selectSection("task") },
			{ label: "[输出]", active: this.section === "output", run: () => this.selectSection("output") },
			{ label: `[文件 ${task.files.size}]`, active: this.section === "files", run: () => this.selectSection("files") },
		]));

		if (this.preview) {
			this.previewTop = lines.length;
			lines.push(...this.preview.render(width, this.height - this.previewTop));
			return lines.slice(0, this.height).map((line) => truncateToWidth(line, width));
		}

		this.pageRows = Math.max(0, this.height - lines.length - 1);
		if (this.section === "files") {
			const files = [...task.files.values()];
			const start = Math.max(0, this.fileIndex - this.pageRows + 1);
			for (const [offset, artifact] of files.slice(start, start + this.pageRows).entries()) {
				const i = start + offset;
				const line = truncateToWidth(` ${artifact.action}  ${this.fileLabel(artifact.path)}`, width, "…", true);
				this.hits.push({ row: lines.length, start: 0, end: width, run: () => {
					this.fileIndex = i;
					this.openArtifact(artifact);
				} });
				lines.push(i === this.fileIndex ? theme.bg("selectedBg", line) : line);
			}
			if (!files.length && this.pageRows) lines.push(theme.fg("dim", "暂无成功写入或修改的文件。"));
		} else {
			const body = this.section === "task"
				? this.wrap(`目录：${task.cwd}\n\n${task.task}`, width)
				: this.outputRows(task, width);
			this.maxOffset = Math.max(0, body.length - this.pageRows);
			const firstRow = Math.min(this.offset ?? (this.section === "output" ? this.maxOffset : 0), this.maxOffset);
			lines.push(...body.slice(firstRow, firstRow + this.pageRows));
		}

		const hint = this.section === "output"
			? this.offset === undefined ? "实时跟随 · 翻页查看历史" : "已暂停跟随 · 到底部恢复"
			: "方向键或鼠标浏览";
		lines.push(theme.fg("dim", `${hint} · 行内按钮只作用于该任务 · c/m/x 作用于选中项`));
		return lines.slice(0, this.height).map((line) => truncateToWidth(line, width));
	}

	/** Per-task buttons, in priority order; the last ones are dropped when the pane is narrow. */
	private rowActions(batch: BatchState, index: number): Array<Action & { run: () => void }> {
		const task = batch.tasks[index];
		const controls = batch.controls;
		if (!task || !controls) return [];
		const actions: Array<Action & { run: () => void }> = [];
		if (task.canContinue) {
			actions.push({ label: "[继续]", run: () => this.runAction(() => controls.continue(index)) });
		}
		if (task.canStop) {
			actions.push({ label: "[停止]", run: () => this.runAction(() => controls.stop(index)) });
		}
		if (task.status === "running" || task.status === "pending") {
			actions.push({ label: "[纠正]", run: () => { void this.correct(batch, index); } });
		}
		return actions;
	}

	private actions(row: number, items: Action[]): string {
		let line = "";
		for (const { label, active, run } of items) {
			if (line) line += " ";
			const start = visibleWidth(line);
			if (run) this.hits.push({ row, start, end: start + visibleWidth(label), run });
			line += this.context.theme.fg(active ? "accent" : run ? "muted" : "dim", label);
		}
		return line;
	}

	private outputRows(task: TaskState, width: number): string[] {
		const theme = this.context.theme;
		const lines: string[] = [];
		for (const item of task.activity) {
			let cached = this.activityRows.get(item);
			if (!cached || cached.width !== width || cached.text !== item.text || cached.kind !== item.kind) {
				const color = { assistant: "text", user: "accent", running: "warning", success: "muted", error: "error" } as const;
				const prefix = { assistant: "", user: "你：", running: "… ", success: "› ", error: "! " } as const;
				const rows = textRows(prefix[item.kind] + item.text, width).map((line) => theme.fg(color[item.kind], line));
				cached = { width, text: item.text, kind: item.kind, lines: rows };
				this.activityRows.set(item, cached);
			}
			lines.push(...cached.lines);
			if (item.kind === "assistant") lines.push("");
		}
		if (task.streaming.size > 0) {
			const live = [...task.streaming.entries()].sort(([a], [b]) => a - b).map(([, text]) => text).join("\n");
			lines.push(...this.wrap(live, width));
		}
		if (!lines.length && task.lastOutput) lines.push(...this.wrap(task.lastOutput, width));
		return lines.length ? lines : [theme.fg("dim", "等待输出…")];
	}

	private wrap(text: string, width: number): string[] {
		if (this.wrapped?.text !== text || this.wrapped.width !== width) {
			this.wrapped = { width, text, lines: textRows(text, width) };
		}
		return this.wrapped.lines;
	}

	private fileLabel(path: string): string {
		const fromCwd = relative(this.context.cwd, path);
		const inside = fromCwd !== ".." && !fromCwd.startsWith(`..${sep}`) && !isAbsolute(fromCwd);
		return oneLine(inside ? fromCwd : path);
	}

	private selectSection(section: Section): void {
		this.section = section;
		this.preview?.dispose();
		this.preview = undefined;
		this.offset = section === "output" ? undefined : 0;
		this.maxOffset = 0;
	}

	private selectAgent(index: number): void {
		if (!this.shown) return;
		const next = Math.max(0, Math.min(this.shown.tasks.length - 1, index));
		if (next === this.agentIndex) return;
		this.agentIndex = next;
		this.fileIndex = 0;
		this.selectSection("output");
	}

	private scroll(delta: number): void {
		if (this.section === "files") {
			const files = this.shown?.tasks[this.agentIndex]?.files.size ?? 0;
			this.fileIndex = Math.max(0, Math.min(files - 1, this.fileIndex + delta));
			return;
		}
		const next = Math.max(0, Math.min(this.maxOffset, (this.offset ?? this.maxOffset) + delta));
		this.offset = this.section === "output" && next === this.maxOffset ? undefined : next;
	}

	private runAction(action: () => { ok: true } | { ok: false; reason: string } | undefined): void {
		const result = action();
		if (!result) return;
		this.context.notify(result.ok ? "已提交" : result.reason, result.ok ? "info" : "warning");
		this.context.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel" && event.y >= 0 && this.shown) {
			if (event.y >= 1 && event.y < this.agentListEnd) this.selectAgent(this.agentIndex + Math.sign(event.wheelDelta ?? 0));
			else if (this.preview) return this.preview.handleMouse(event);
			else this.scroll(event.wheelDelta ?? 0);
			return { handled: true };
		}
		if (this.preview && event.y >= this.previewTop) {
			return this.preview.handleMouse({ ...event, y: event.y - this.previewTop, height: event.height - this.previewTop });
		}
		if (event.button !== "left") return undefined;
		const hit = this.hits.find(({ row, start, end }) => event.y === row && event.x >= start && event.x < end);
		if (!hit) return undefined;
		if (event.type === "press") return { handled: true, focus: true };
		if (event.type !== "click") return undefined;
		hit.run();
		return { handled: true };
	}

	handleInput(data: string): void {
		const { keys } = this.context;
		const batch = this.shown;
		const task = batch?.tasks[this.agentIndex];
		if (this.preview?.handleInput(data)) return;
		if (keys.matches(data, "tui.select.cancel")) {
			this.context.focusEditor();
		} else if (!batch || !task) {
			return;
		} else if (keys.matches(data, "tui.select.up") || keys.matches(data, "tui.select.down")) {
			const delta = keys.matches(data, "tui.select.up") ? -1 : 1;
			if (this.section === "files") this.scroll(delta);
			else this.selectAgent(this.agentIndex + delta);
		} else if (keys.matches(data, "tui.select.pageUp") || keys.matches(data, "tui.select.pageDown")) {
			this.scroll(Math.max(1, this.pageRows - 1) * (keys.matches(data, "tui.select.pageUp") ? -1 : 1));
		} else if (keys.matches(data, "tui.editor.cursorLeft") || keys.matches(data, "tui.editor.cursorRight")) {
			const delta = keys.matches(data, "tui.editor.cursorLeft") ? -1 : 1;
			const index = (SECTIONS.indexOf(this.section) + delta + SECTIONS.length) % SECTIONS.length;
			const section = SECTIONS[index];
			if (section) this.selectSection(section);
		} else if (data === "c" && task.canContinue) {
			this.runAction(() => batch.controls?.continue(this.agentIndex));
		} else if (data === "m") {
			void this.configureAgent();
		} else if (data === "x" && task.canStop) {
			this.runAction(() => batch.controls?.stop(this.agentIndex));
		} else if (keys.matches(data, "tui.select.confirm")) {
			if (this.section === "files") {
				const file = [...task.files.values()][this.fileIndex];
				if (file) this.openArtifact(file);
			} else if (batch.controls &&
				(task.status === "pending" || task.status === "running")) {
				void this.correct(batch, this.agentIndex);
			}
		} else return;
		this.context.requestRender();
	}

	private async correct(batch: BatchState, index: number): Promise<void> {
		if (this.dialog || !batch.controls) return;
		const task = batch.tasks[index];
		if (!task) return;
		const controller = new AbortController();
		this.dialog = controller;
		const label = `#${index + 1} ${oneLine(task.agent)}`;
		try {
			const value = await this.ui.input(`纠正 ${label}`, "仅发送给该 agent", { signal: controller.signal });
			if (!value?.trim() || this.disposed) return;
			// The batch and slot are captured before opening the prompt; later selection changes never retarget it.
			const reply = await batch.controls.steer(index, value);
			if (this.disposed) return;
			if (reply.status === "rejected") this.context.notify(`${label}：${oneLine(reply.reason)}`, "warning");
			else this.context.notify(`${label}：${reply.status === "staged" ? "已加入启动指令" : "纠正已排队，将在后续轮次接收"}`);
		} catch (error) {
			if (!this.disposed) this.context.notify(oneLine(String(error)), "warning");
		} finally {
			this.dialog = undefined;
			if (!this.disposed) this.refocus();
		}
	}

	/** Edit an agent definition from the pane header, with or without a running batch. */
	private async configureAgent(): Promise<void> {
		if (this.dialog) return;
		const agents = this.source.agents();
		if (!agents.length) {
			this.context.notify("没有找到 agent 定义", "warning");
			return;
		}
		const controller = new AbortController();
		this.dialog = controller;
		const options = { signal: controller.signal };
		try {
			const picked = await this.ui.select(
				"配置 subagent 定义",
				[
					...agents.map((entry) => `${entry.name}（${entry.source === "user" ? "用户" : "项目"}，模型：${entry.model ?? "继承"}）`),
					"取消",
				],
				options,
			);
			const agent = agents.find((entry) => picked?.startsWith(`${entry.name}（`));
			if (!agent || this.disposed) return;
			const tools = agent.tools?.join(", ") ?? "";
			const field = await this.ui.select(
				`${agent.name} 的定义（${this.fileLabel(agent.filePath)}）`,
				[`模型：${agent.model ?? "继承"}`, `工具：${tools || "默认"}`, "取消"],
				options,
			);
			if (!field || field === "取消" || this.disposed) return;
			if (field.startsWith("模型")) {
				const inherit = "继承主会话";
				const models = this.source.models();
				const choice = await this.ui.select(
					`${agent.name} 的默认模型（写入定义文件，${models.length} 个可用）`,
					[inherit, ...models.slice(0, 60), "取消"],
					options,
				);
				if (!choice || choice === "取消" || this.disposed) return;
				await updateAgentDefinition(agent.filePath, agent.name, { model: choice === inherit ? null : choice });
				this.context.notify(`已写入 ${agent.name} 的定义：模型 ${choice === inherit ? "继承" : choice}；下次启动生效`);
			} else {
				const value = await this.ui.input(
					`${agent.name} 的 tools（逗号分隔，留空用默认）`,
					tools || "read, bash, edit, write",
					options,
				);
				if (value === undefined || this.disposed) return;
				const list = value.split(",").map((name) => name.trim()).filter(Boolean);
				await updateAgentDefinition(agent.filePath, agent.name, { tools: list.length ? list : null });
				this.context.notify(`已写入 ${agent.name} 的定义：tools ${list.join(", ") || "默认"}；下次启动生效`);
			}
		} catch (error) {
			if (!this.disposed) this.context.notify(oneLine(String(error)), "warning");
		} finally {
			this.dialog = undefined;
			if (!this.disposed) {
				this.refocus();
				this.context.requestRender();
			}
		}
	}

	private openArtifact(artifact: Artifact): void {
		this.preview?.dispose();
		this.preview = new ArtifactPreview(this.context, artifact.path, this.fileLabel(artifact.path), () => {
			this.selectSection("files");
			this.context.requestRender();
		});
	}
}
