import { isAbsolute, relative, sep } from "node:path";
import type { ExtensionUIContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	replaceControlCharacters, stripTerminalSequences, truncateToWidth, type TuiMouseEvent,
	type TuiMouseEventResult, visibleWidth, wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { RightPaneContext, RightPaneView } from "../pi-right-pane/dist/src/registry.js";
import { discoverRoot, openProjectFile } from "../pi-tree-files/src/project-files.ts";
import type { ViewStatus } from "../subagent/viewer-events.ts";
import type { Activity, Artifact, BatchState, TaskState, ViewerState } from "./state.ts";

const PREVIEW_BYTES = 48 * 1024;
const SECTIONS = ["task", "output", "files"] as const;
type Section = (typeof SECTIONS)[number];
type Hit = { row: number; start: number; end: number; run(): void };
type Action = { label: string; active?: boolean; run?: () => void };
type Preview = { artifact: Artifact; text?: string; error?: string };

const STATUS: Record<ViewStatus, [label: string, color: ThemeColor]> = {
	pending: ["排队", "muted"],
	starting: ["启动", "warning"],
	running: ["运行", "accent"],
	completed: ["完成", "success"],
	failed: ["失败", "error"],
	aborted: ["取消", "warning"],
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
	private preview?: Preview;
	private offset?: number;
	private maxOffset = 0;
	private pageRows = 1;
	private agentListEnd = 1;
	private correction?: AbortController;
	private disposed = false;
	private root?: Promise<string>;
	private activityRows = new WeakMap<Activity, { width: number; text: string; kind: Activity["kind"]; lines: string[] }>();
	private wrapped?: { width: number; text: string; lines: string[] };

	constructor(
		private readonly context: RightPaneContext,
		private readonly state: ViewerState,
		private readonly input: ExtensionUIContext["input"],
	) {}

	resize(_width: number, rows: number): void {
		this.height = rows;
	}

	invalidate(): void {
		this.activityRows = new WeakMap();
		this.wrapped = undefined;
	}

	dispose(): void {
		this.disposed = true;
		this.correction?.abort();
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
		const task = batch?.tasks[this.agentIndex];
		if (!batch || !task) return [theme.fg("muted", "暂无 subagent。启动任务后会出现在这里。")];

		const index = batches.indexOf(batch);
		const done = batch.tasks.filter(({ status }) => status !== "pending" && status !== "starting" && status !== "running").length;
		const previous = batches[index - 1];
		const next = batches[index + 1];
		const history = this.actions(0, [
			{ label: "[‹]", run: previous ? () => { this.batchId = previous.id; } : undefined },
			{ label: "[›]", run: next ? () => { this.batchId = next.id; } : undefined },
		]);
		const lines = [history + theme.fg("muted", `  #${batch.number} ${batch.mode} · ${done}/${batch.tasks.length}`)];
		const count = Math.min(batch.tasks.length, 8, Math.max(1, Math.floor((this.height - 4) / 2)));
		const first = Math.max(0, this.agentIndex - count + 1);
		batch.tasks.slice(first, first + count).forEach((job, offset) => {
			const i = first + offset;
			const [status, color] = STATUS[job.status];
			const title = oneLine(job.agent);
			const label = ` ${i === this.agentIndex ? "›" : " "} ${i + 1}. ${theme.fg(color, status)} ${title} ` +
				theme.fg("dim", oneLine(job.task.slice(0, 250)));
			const row = truncateToWidth(label, width, "…", true);
			this.hits.push({ row: lines.length, start: 0, end: width, run: () => this.selectAgent(i) });
			lines.push(i === this.agentIndex ? theme.bg("selectedBg", row) : row);
		});
		this.agentListEnd = lines.length;
		const canCorrect = batch.steer !== undefined && (task.status === "running" || task.status === "pending");
		lines.push(this.actions(lines.length, [
			{ label: "[任务]", active: this.section === "task", run: () => this.selectSection("task") },
			{ label: "[输出]", active: this.section === "output", run: () => this.selectSection("output") },
			{ label: `[文件 ${task.files.size}]`, active: this.section === "files", run: () => this.selectSection("files") },
			{ label: "[纠正]", run: canCorrect ? () => { void this.correct(batch, this.agentIndex); } : undefined },
		]));

		const preview = this.preview;
		if (preview) {
			const back = this.actions(lines.length, [{ label: "[返回]", run: () => this.selectSection("files") }]);
			lines.push(back + " " + theme.fg("muted", this.fileLabel(preview.artifact.path)));
		}

		this.pageRows = Math.max(0, this.height - lines.length - 1);
		if (this.section === "files" && !preview) {
			const files = [...task.files.values()];
			const start = Math.max(0, this.fileIndex - this.pageRows + 1);
			for (const [offset, artifact] of files.slice(start, start + this.pageRows).entries()) {
				const i = start + offset;
				const line = truncateToWidth(` ${artifact.action}  ${this.fileLabel(artifact.path)}`, width, "…", true);
				this.hits.push({ row: lines.length, start: 0, end: width, run: () => {
					this.fileIndex = i;
					void this.openArtifact(artifact);
				} });
				lines.push(i === this.fileIndex ? theme.bg("selectedBg", line) : line);
			}
			if (!files.length && this.pageRows) lines.push(theme.fg("dim", "暂无成功写入或修改的文件。"));
		} else {
			const body = preview
				? this.wrap(preview.error ?? preview.text ?? "正在读取…", width)
				: this.section === "task"
					? this.wrap(`目录：${task.cwd}\n\n${task.task}`, width)
					: this.outputRows(task, width);
			this.maxOffset = Math.max(0, body.length - this.pageRows);
			const firstRow = Math.min(this.offset ?? (this.section === "output" ? this.maxOffset : 0), this.maxOffset);
			lines.push(...body.slice(firstRow, firstRow + this.pageRows));
		}

		const hint = this.section === "output"
			? this.offset === undefined ? "实时跟随 · 翻页查看历史" : "已暂停跟随 · 到底部恢复"
			: preview ? "工作区当前内容 · 滚轮翻页" : "方向键或鼠标浏览";
		lines.push(theme.fg("dim", hint));
		return lines.slice(0, this.height).map((line) => truncateToWidth(line, width));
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
		if (this.section === "files" && !this.preview) {
			const files = this.shown?.tasks[this.agentIndex]?.files.size ?? 0;
			this.fileIndex = Math.max(0, Math.min(files - 1, this.fileIndex + delta));
			return;
		}
		const next = Math.max(0, Math.min(this.maxOffset, (this.offset ?? this.maxOffset) + delta));
		this.offset = this.section === "output" && next === this.maxOffset ? undefined : next;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel" && event.y >= 0 && this.shown) {
			if (event.y >= 1 && event.y < this.agentListEnd) this.selectAgent(this.agentIndex + Math.sign(event.wheelDelta ?? 0));
			else this.scroll(event.wheelDelta ?? 0);
			return { handled: true };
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
		if (keys.matches(data, "tui.select.cancel")) {
			if (this.preview) this.selectSection("files");
			else this.context.focusEditor();
		} else if (!batch || !task) {
			return;
		} else if (keys.matches(data, "tui.select.up") || keys.matches(data, "tui.select.down")) {
			const delta = keys.matches(data, "tui.select.up") ? -1 : 1;
			if (this.section === "files") this.scroll(delta);
			else this.selectAgent(this.agentIndex + delta);
		} else if (keys.matches(data, "tui.select.pageUp") || keys.matches(data, "tui.select.pageDown")) {
			this.scroll(Math.max(1, this.pageRows - 1) * (keys.matches(data, "tui.select.pageUp") ? -1 : 1));
		} else if (keys.matches(data, "tui.editor.cursorLeft") || keys.matches(data, "tui.editor.cursorRight")) {
			if (this.preview) this.selectSection("files");
			else {
				const delta = keys.matches(data, "tui.editor.cursorLeft") ? -1 : 1;
				const index = (SECTIONS.indexOf(this.section) + delta + SECTIONS.length) % SECTIONS.length;
				const next = SECTIONS[index];
				if (next) this.selectSection(next);
			}
		} else if (keys.matches(data, "tui.select.confirm")) {
			if (this.section === "files" && !this.preview) {
				const file = [...task.files.values()][this.fileIndex];
				if (file) void this.openArtifact(file);
			} else if (this.section !== "files" && batch.steer && (task.status === "pending" || task.status === "running")) {
				void this.correct(batch, this.agentIndex);
			}
		} else return;
		this.context.requestRender();
	}

	private async correct(batch: BatchState, index: number): Promise<void> {
		const task = batch.tasks[index];
		if (!task || this.correction || !batch.steer) return;
		const controller = new AbortController();
		this.correction = controller;
		const label = `#${index + 1} ${oneLine(task.agent)}`;
		try {
			const value = await this.input(`纠正 ${label}`, "仅发送给该 agent", { signal: controller.signal });
			if (!value?.trim() || this.disposed) return;
			// The batch and slot are captured before opening the prompt; later selection changes never retarget it.
			const reply = await batch.steer?.(index, value);
			if (this.disposed) return;
			if (!reply || reply.status === "rejected") {
				this.context.notify(`${label}：${reply?.reason ? oneLine(reply.reason) : "Agent 已结束"}`, "warning");
			} else {
				this.context.notify(`${label}：${reply.status === "staged" ? "已加入启动指令" : "纠正已排队，将在后续轮次接收"}`);
			}
		} catch (error) {
			if (!this.disposed) this.context.notify(oneLine(String(error)), "warning");
		} finally {
			this.correction = undefined;
		}
	}

	private async openArtifact(artifact: Artifact): Promise<void> {
		const preview: Preview = { artifact };
		this.preview = preview;
		this.offset = 0;
		this.context.requestRender();
		try {
			this.root ??= discoverRoot(this.context.cwd);
			const root = await this.root;
			if (this.preview !== preview) return;
			const { handle, size } = await openProjectFile(root, artifact.path);
			try {
				const buffer = Buffer.alloc(Math.min(size, PREVIEW_BYTES));
				let end = 0;
				while (end < buffer.length && this.preview === preview) {
					const { bytesRead } = await handle.read(buffer, end, buffer.length - end, end);
					if (!bytesRead) break;
					end += bytesRead;
				}
				if (this.preview !== preview) return;
				const bytes = buffer.subarray(0, end);
				if (bytes.includes(0) || bytes.subarray(0, 5).toString() === "%PDF-") throw new Error("不是 UTF-8 文本文件");
				const clipped = end === PREVIEW_BYTES && size > end;
				const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: clipped });
				preview.text = (text || "（空文件）") + (clipped ? "\n\n[仅预览前 48 KiB]" : "");
			} finally {
				await handle.close();
			}
		} catch (error) {
			preview.error = `无法预览：${oneLine(error instanceof Error ? error.message : String(error))}`;
		}
		if (this.preview === preview) this.context.requestRender();
	}
}
