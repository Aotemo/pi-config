import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { sep } from "node:path";
import {
	replaceControlCharacters, stripTerminalSequences, truncateToWidth, type TuiMouseEvent, type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { RightPaneContext } from "../pi-right-pane/dist/src/registry.js";
import { MarkdownPreview } from "../pi-tree-files/src/markdown-preview.ts";
import {
	type ButtonSpan, highlightSourceLines, horizontalScrollStep, isMarkdownPath, languageForPath,
	type PreviewButton, previewToolbar, renderSourcePage,
} from "../pi-tree-files/src/preview-rendering.ts";
import { NonTextFile } from "../pi-tree-files/src/text-document.ts";

const PREVIEW_KIB = 48;
const PREVIEW_BYTES = PREVIEW_KIB * 1024;
type ArtifactSnapshot = { text: string; size: number; clipped: boolean };

/**
 * Read a bounded text preview of a file an agent reported writing.
 *
 * The path may lie outside the project, so this does not apply a project-root
 * rule. It does refuse symlinks, non-regular files, .git internals, and binary
 * content, and it reads at most PREVIEW_BYTES.
 */
async function readArtifactPreview(path: string, signal: AbortSignal): Promise<ArtifactSnapshot> {
	signal.throwIfAborted();
	if (path.split(sep === "\\" ? /[/\\]/ : "/").some((part) => part.toLowerCase() === ".git")) {
		throw new Error("不预览 .git 内部文件");
	}
	const link = await lstat(path);
	signal.throwIfAborted();
	if (link.isSymbolicLink()) throw new Error("不跟随符号链接");
	if (!link.isFile()) throw new Error("不是普通文件");

	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
		| (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0);
	const handle = await open(path, flags);
	try {
		// Re-check the opened handle: the path may have been swapped since lstat.
		const info = await handle.stat();
		if (!info.isFile()) throw new Error("不是普通文件");
		const buffer = Buffer.alloc(Math.min(info.size, PREVIEW_BYTES));
		let end = 0;
		while (end < buffer.length) {
			signal.throwIfAborted();
			const { bytesRead } = await handle.read(buffer, end, buffer.length - end, end);
			if (!bytesRead) break;
			end += bytesRead;
		}
		signal.throwIfAborted();
		const bytes = buffer.subarray(0, end);
		if (bytes.includes(0) || bytes.subarray(0, 5).toString() === "%PDF-") throw new NonTextFile();
		const clipped = end === PREVIEW_BYTES && info.size > end;
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: clipped });
		} catch (error) {
			if (error instanceof TypeError) throw new NonTextFile();
			throw error;
		}
		return { text: stripTerminalSequences(text), size: info.size, clipped };
	} finally {
		await handle.close();
	}
}

export class ArtifactPreview {
	private readonly isMarkdown: boolean;
	private readonly language?: string;
	private formatted: boolean;
	private reader?: AbortController;
	private snapshot?: ArtifactSnapshot;
	private markdown?: MarkdownPreview;
	private source?: ReturnType<typeof highlightSourceLines>;
	private problem?: string;
	private notice?: string;
	private unsupported = false;
	private readonly buttons = new Map<number, ButtonSpan[]>();
	private sourceTop = 1;
	private column = 0;
	private width = 0;
	private rows = 0;

	constructor(
		private readonly context: Pick<RightPaneContext, "theme" | "keys" | "requestRender">,
		private readonly path: string,
		private readonly label: string,
		private readonly onBack: () => void,
	) {
		this.isMarkdown = isMarkdownPath(path);
		this.language = languageForPath(path);
		this.formatted = this.isMarkdown;
		void this.reload();
	}

	invalidate(): void {
		this.source = undefined;
		this.markdown?.invalidate();
	}

	dispose(): void {
		this.reader?.abort();
		this.markdown?.stop();
	}

	render(width: number, height: number): string[] {
		this.width = width;
		this.buttons.clear();
		this.rows = 0;
		if (height <= 0) return [];
		const { theme } = this.context;
		const snapshot = this.snapshot;
		const actions: PreviewButton[] = [
			{ label: "返回", run: this.onBack },
			{ label: "刷新", run: () => { void this.reload(); } },
		];
		if (snapshot && this.isMarkdown) {
			actions.push({ label: this.formatted ? "源码" : "排版", run: () => this.toggleMarkdown() });
		}
		const output = [this.toolbar(0, "", actions), theme.fg("muted", ` ${this.label}`)];
		if (snapshot && !this.formatted && height >= 5) {
			output.push(this.toolbar(output.length, theme.fg("dim", ` 横向 +${this.column}`), [
				{ label: "◀", run: () => this.scrollHorizontally(-1) },
				{ label: "▶", run: () => this.scrollHorizontally(1) },
			]));
		}
		this.rows = Math.max(0, height - output.length - 1);
		let body: readonly string[] = [];
		if (this.rows > 0) {
			if (this.unsupported) body = [" 二进制或非 UTF‑8 文件，无法预览。"];
			else if (this.problem) body = [theme.fg("error", ` 无法预览：${this.problem}`)];
			else if (snapshot?.text === "") body = [theme.fg("dim", " （空文件）")];
			else if (snapshot) body = this.formatted ? this.markdownPage(snapshot.text) : this.sourcePage(snapshot.text);
		}
		for (let i = 0; i < this.rows; i++) output.push(body[i] ?? "");
		const status = this.notice ?? (this.reader ? "读取中…"
			: this.markdown?.loading ? "正在排版…" : snapshot ? `${snapshot.size.toLocaleString()} B` : "");
		const footer = snapshot?.clipped ? `仅预览前 ${PREVIEW_KIB} KiB · ${status}` : status;
		output.push(theme.fg("dim", ` ${footer}`));
		return output.slice(0, height).map((line) => truncateToWidth(line, width));
	}

	handleInput(data: string): boolean {
		const { keys } = this.context;
		const page = Math.max(1, this.rows);
		if (keys.matches(data, "tui.select.cancel")) this.onBack();
		else if (keys.matches(data, "tui.select.confirm")) this.toggleMarkdown();
		else if (keys.matches(data, "tui.select.up")) this.scroll(-1);
		else if (keys.matches(data, "tui.select.down")) this.scroll(1);
		else if (keys.matches(data, "tui.select.pageUp")) this.scroll(-page);
		else if (keys.matches(data, "tui.select.pageDown")) this.scroll(page);
		else if (keys.matches(data, "tui.editor.cursorLeft")) this.scrollHorizontally(-1);
		else if (keys.matches(data, "tui.editor.cursorRight")) this.scrollHorizontally(1);
		else return false;
		return true;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (event.alt && !this.formatted) this.scrollHorizontally(Math.sign(delta));
			else this.scroll(delta);
			return { handled: true, render: false };
		}
		if (event.button !== "left") return undefined;
		const hit = this.buttons.get(event.y)?.find(({ from, to }) => event.x >= from && event.x < to);
		if (!hit) return undefined;
		if (event.type === "press") return { handled: true, focus: true };
		if (event.type !== "click") return undefined;
		hit.run();
		return { handled: true };
	}

	private async reload(): Promise<void> {
		this.reader?.abort();
		this.markdown?.stop();
		this.markdown = this.snapshot = this.source = undefined;
		this.problem = this.notice = undefined;
		this.unsupported = false;
		this.formatted = this.isMarkdown;
		this.sourceTop = 1;
		this.column = 0;
		const reader = new AbortController();
		this.reader = reader;
		this.context.requestRender();
		try {
			const snapshot = await readArtifactPreview(this.path, reader.signal);
			if (!reader.signal.aborted) this.snapshot = snapshot;
		} catch (error) {
			if (!reader.signal.aborted) {
				if (error instanceof NonTextFile) this.unsupported = true;
				else this.problem = replaceControlCharacters(stripTerminalSequences(error instanceof Error ? error.message : String(error)));
			}
		} finally {
			if (!reader.signal.aborted) {
				this.reader = undefined;
				this.context.requestRender();
			}
		}
	}

	private toolbar(row: number, title: string, buttons: PreviewButton[]): string {
		const { line, spans } = previewToolbar(title, buttons, this.width, this.context.theme);
		this.buttons.set(row, spans);
		return line;
	}

	private sourcePage(text: string): string[] {
		this.source ??= highlightSourceLines(text.split("\n")
			.map((line) => replaceControlCharacters(line.replace(/\r$/, "").replaceAll("\t", "    "))), this.language);
		this.sourceTop = Math.min(this.sourceTop, Math.max(1, this.source.lines.length - this.rows + 1));
		return renderSourcePage({
			...this.source,
			lines: this.source.lines.slice(this.sourceTop - 1, this.sourceTop - 1 + this.rows),
			firstLine: this.sourceTop,
			rows: this.rows,
			sliceColumn: this.column,
		}, this.width, this.rows, this.context.theme);
	}

	private markdownPage(text: string): readonly string[] {
		this.markdown ??= new MarkdownPreview({ text }, () => this.context.requestRender(), (reason) => {
			this.formatted = false;
			this.notice = replaceControlCharacters(reason);
		});
		return this.markdown.render(this.width, this.rows);
	}

	private toggleMarkdown(): void {
		if (!this.snapshot || !this.isMarkdown) return;
		this.formatted = !this.formatted;
		if (!this.formatted) this.markdown?.stop();
		this.notice = undefined;
		this.context.requestRender();
	}

	private scroll(delta: number): void {
		if (this.formatted) {
			if (!this.markdown?.scroll(delta, this.rows)) return;
		} else {
			if (!this.source) return;
			const next = Math.max(1, Math.min(Math.max(1, this.source.lines.length - this.rows + 1), this.sourceTop + delta));
			if (next === this.sourceTop) return;
			this.sourceTop = next;
		}
		this.context.requestRender();
	}

	private scrollHorizontally(delta: number): void {
		if (this.formatted || !this.snapshot) return;
		const next = Math.max(0, this.column + delta * horizontalScrollStep(this.width));
		if (next === this.column) return;
		this.column = next;
		this.context.requestRender();
	}
}
