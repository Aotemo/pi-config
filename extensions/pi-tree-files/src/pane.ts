import { homedir } from "node:os";
import { relative, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";
import {
	copyToClipboard, getLanguageFromPath, getMarkdownTheme, highlightCode, type Theme, type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {
	type Component, Input, type KeybindingsManager, replaceControlCharacters, sliceByColumn, type TUI,
	type TuiMouseEvent, type TuiMouseEventResult, truncateToWidth, visibleWidth,
} from "@earendil-works/pi-tui";
import {
	type MarkdownHostMessage, type MarkdownInit, type MarkdownReply, type MarkdownRequest, STYLE_KEYS,
} from "./markdown-protocol.js";
import { discoverRoot, type FileReference, listProjectDirectory, openProjectFile, type ProjectEntry, parseTranscriptFileLink } from "./project-files.js";
import { NonTextFile, TextDocument } from "./text-document.js";

type TreeRow = { entry: ProjectEntry; pathChain: string[]; displayName: string; depth: number };
type Directory = { entries: ProjectEntry[]; loading: boolean; error?: string };
type Page = { key: string; lines: readonly string[]; firstLine: number; rows: number; sliceColumn: number; highlighted: boolean };
type PaneTui = { terminal: Pick<TUI["terminal"], "rows">; requestRender(): void };
type MarkdownPage = Extract<MarkdownReply, { type: "page" }>;
type Button = { label: string; run: () => void; tone?: ThemeColor };
type Preview = {
	path: string;
	label: string;
	language?: string;
	requestedLine?: number;
	markedLine?: number;
	mode: "markdown" | "source";
	isMarkdown: boolean;
	loading: boolean;
	cancelled: boolean;
	size?: number;
	unsupported?: boolean;
	problem?: string;
	notice?: string;
	document?: TextDocument;
	abort: AbortController;
	source?: Page;
	sourceRequest?: AbortController;
	sourceTop: number;
	sourceColumn: number;
	mdWorker?: Worker;
	mdRequest?: MarkdownRequest;
	mdTimeout?: NodeJS.Timeout;
	mdPage?: MarkdownPage;
	mdTop: number;
};

const MARKDOWN_WORKER_HEAP_MB = 160;
const MAX_COMPACT_DEPTH = 8;
const HIGHLIGHT_CONTEXT_LINES = 32;
const MAX_HIGHLIGHT_OFFSET = 4096;
// Reset foreground and text attributes without clearing row background (e.g. selectedBg on marked lines).
const ANSI_STYLE_RESET = "\x1b[22;23;24;39m";
const EXTRA_EXT_LANGUAGES: Record<string, string> = {
	mts: "typescript",
	cts: "typescript",
	jsonc: "json",
	svg: "xml",
	plist: "xml",
	diff: "diff",
	patch: "diff",
	ini: "ini",
};

function languageForPath(path: string): string | undefined {
	const detected = getLanguageFromPath(path);
	if (detected) return detected;
	const ext = path.split(".").pop()?.toLowerCase();
	return ext ? EXTRA_EXT_LANGUAGES[ext] : undefined;
}

function highlightSourceLines(
	lines: readonly string[],
	lang: string | undefined,
): { lines: readonly string[]; highlighted: boolean } {
	if (!lang || !lines.length) return { lines, highlighted: false };
	try {
		const highlighted = highlightCode(lines.join("\n"), lang);
		if (highlighted.length === lines.length) return { lines: highlighted, highlighted: true };
	} catch {
		// Fall back to plain source when the global theme is unavailable.
	}
	return { lines, highlighted: false };
}

function formatHomePath(path: string): string {
	const home = homedir();
	if (!home) return path;
	if (path === home) return "~";
	return path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

function errorMessage(error: unknown): string {
	return replaceControlCharacters(error instanceof Error ? error.message : String(error));
}

function canCancelLoading(preview: Preview): boolean {
	return preview.loading || (preview.mdRequest !== undefined && !preview.mdPage);
}

export interface PaneHost {
	focusEditor(): void;
	notify(message: string, level?: "info" | "warning"): void;
}

export class ProjectFilesPane implements Component {
	readonly capturesViewportInput = true;
	focused = false;
	private root?: string;
	private rootPromise?: Promise<string>;
	private rootError?: string;
	private disposed = false;
	private directories = new Map<string, Directory>();
	private expanded = new Set<string>();
	private tree: TreeRow[] = [];
	private selected = 0;
	private treeTop = 0;
	private treeActive = true;
	private showHidden = false;
	private filterOpen = false;
	private filterQuery = "";
	private readonly filterInput: Input;
	private preview?: Preview;
	private paintTimer?: NodeJS.Timeout;
	private buttons = new Map<number, { from: number; to: number; run: () => void }[]>();
	private bodyTop = 0;
	private bodyRows = 1;
	private width = 36;
	private height = 0;
	private themeEpoch = 0;

	constructor(
		private readonly tui: PaneTui,
		private readonly theme: Pick<Theme, "fg" | "bg">,
		private readonly keys: Pick<KeybindingsManager, "matches">,
		private readonly cwd: string,
		private readonly host: PaneHost,
	) {
		this.filterInput = new Input({
			prompt: " / ",
			placeholder: "筛选名称或路径…",
			placeholderStyle: (text) => this.theme.fg("dim", text),
		});
		this.filterInput.onEscape = () => this.closeFilter(true);
		this.filterInput.onSubmit = () => {
			if (this.tree.length) this.activateTreeRow(this.selected);
		};
	}

	wantsKeys(): boolean {
		return this.treeActive && this.filterOpen;
	}

	/** The host announces the rows available below its tab bar. */
	resize(_width: number, rows: number): void {
		this.height = rows;
	}

	activate(): void {
		void this.ensureTree();
	}

	openLink(href: string): void {
		try {
			const ref = parseTranscriptFileLink(href);
			if (ref) this.openReference(ref);
		} catch (error) {
			this.host.notify(errorMessage(error), "warning");
		}
	}

	openReference(ref: FileReference): void {
		void this.openFile(resolve(this.cwd, ref.path), ref.line);
	}

	private ensureRoot(): Promise<string> {
		this.rootPromise ??= discoverRoot(this.cwd).then((root) => {
			this.root = root;
			return root;
		});
		return this.rootPromise;
	}

	private async ensureTree(): Promise<void> {
		try {
			const root = await this.ensureRoot();
			if (!this.disposed && !this.directories.has(root)) await this.loadDirectory(root);
		} catch (error) {
			this.rootError = errorMessage(error);
			this.repaint();
		}
	}

	private visibleEntries(directory: string, includeHidden = this.showHidden): ProjectEntry[] {
		const entries = this.directories.get(directory)?.entries ?? [];
		return includeHidden ? entries : entries.filter((entry) => !entry.name.startsWith("."));
	}

	private async loadDirectory(path: string, autoCompact = false, compactDepth = 0): Promise<void> {
		const root = this.root;
		if (!root || this.directories.get(path)?.loading) return;
		const directory: Directory = { entries: this.directories.get(path)?.entries ?? [], loading: true };
		this.directories.set(path, directory);
		this.repaint();
		try {
			directory.entries = await listProjectDirectory(root, path);
		} catch (error) {
			directory.error = errorMessage(error);
		} finally {
			directory.loading = false;
			if (!this.disposed) {
				if (autoCompact && !directory.error && this.expanded.has(path) && compactDepth < MAX_COMPACT_DEPTH) {
					const visible = this.visibleEntries(path);
					const only = visible.length === 1 ? visible[0] : undefined;
					if (only?.kind === "directory") {
						this.expanded.add(only.path);
						const child = this.directories.get(only.path);
						if (!child || child.error) void this.loadDirectory(only.path, true, compactDepth + 1);
					}
				}
				this.rebuildTree();
			}
		}
	}

	private rebuildTree(): void {
		const oldPath = this.tree[this.selected]?.entry.path;
		const rows: TreeRow[] = [];
		const root = this.root;
		const tokens = this.filterQuery.toLowerCase().split(/\s+/).filter(Boolean);
		if (root && tokens.length > 0) {
			const includeHidden = this.showHidden || tokens.some((token) => token.startsWith("."));
			const matchesEntry = (entry: ProjectEntry): boolean => {
				const rel = relative(root, entry.path).toLowerCase();
				return tokens.every((token) => rel.includes(token));
			};
			const memo = new Map<string, boolean>();
			const hasMatchingDescendant = (directory: string): boolean => {
				const cached = memo.get(directory);
				if (cached !== undefined) return cached;
				let found = false;
				for (const entry of this.visibleEntries(directory, includeHidden)) {
					if (matchesEntry(entry) || (entry.kind === "directory" && hasMatchingDescendant(entry.path))) {
						found = true;
						break;
					}
				}
				memo.set(directory, found);
				return found;
			};
			const visitFiltered = (directory: string, depth: number) => {
				for (const entry of this.visibleEntries(directory, includeHidden)) {
					const direct = matchesEntry(entry);
					const descendant = entry.kind === "directory" && hasMatchingDescendant(entry.path);
					if (!direct && !descendant) continue;
					rows.push({ entry, pathChain: [entry.path], displayName: entry.name, depth });
					if (descendant) visitFiltered(entry.path, depth + 1);
				}
			};
			visitFiltered(root, 0);
		} else if (root) {
			const visit = (directory: string, depth: number) => {
				for (const entry of this.visibleEntries(directory)) {
					if (entry.kind !== "directory") {
						rows.push({ entry, pathChain: [entry.path], displayName: entry.name, depth });
						continue;
					}
					let current = entry;
					const pathChain = [entry.path];
					const names = [entry.name];
					while (pathChain.length < MAX_COMPACT_DEPTH) {
						const loaded = this.directories.get(current.path);
						if (!loaded || loaded.loading || loaded.error) break;
						const children = this.visibleEntries(current.path);
						const only = children.length === 1 ? children[0] : undefined;
						if (!only || only.kind !== "directory") break;
						current = only;
						pathChain.push(current.path);
						names.push(current.name);
					}
					rows.push({ entry: current, pathChain, displayName: names.join("/"), depth });
					if (this.expanded.has(current.path)) visit(current.path, depth + 1);
				}
			};
			visit(root, 0);
		}
		this.tree = rows;
		const previous = rows.findIndex((row) => row.entry.path === oldPath);
		this.selected = previous >= 0 ? previous : Math.min(this.selected, Math.max(0, rows.length - 1));
		this.treeTop = Math.max(0, Math.min(this.treeTop, Math.max(0, rows.length - this.bodyRows)));
		this.repaint();
	}

	private toggleFilter(): void {
		if (this.filterOpen) this.closeFilter(true);
		else {
			this.filterOpen = true;
			this.filterInput.focused = true;
			this.repaint();
		}
	}

	private closeFilter(clear: boolean): void {
		this.filterOpen = false;
		this.filterInput.focused = false;
		if (clear && (this.filterQuery || this.filterInput.getValue())) {
			this.filterInput.setValue("");
			this.filterQuery = "";
			this.rebuildTree();
			return;
		}
		this.repaint();
	}

	private toggleHidden(): void {
		this.showHidden = !this.showHidden;
		this.rebuildTree();
	}

	private collapseAll(): void {
		if (!this.expanded.size) return;
		this.expanded.clear();
		this.treeTop = 0;
		this.rebuildTree();
	}

	private refreshTree(): void {
		if (!this.root) {
			this.rootPromise = undefined;
			this.rootError = undefined;
			void this.ensureTree();
			return;
		}
		const keep = new Set([this.root, ...this.expanded]);
		for (const cached of [...this.directories.keys()]) {
			if (!keep.has(cached)) this.directories.delete(cached);
		}
		for (const path of keep) void this.loadDirectory(path);
	}

	private activateTreeRow(index: number, direction?: "expand" | "collapse"): void {
		const row = this.tree[index];
		if (!row) return;
		this.selected = index;
		const entry = row.entry;
		if (entry.kind === "directory") {
			const expanded = this.expanded.has(entry.path);
			if (expanded && direction !== "expand") {
				for (const path of row.pathChain) this.expanded.delete(path);
			} else if (!expanded && direction !== "collapse") {
				for (const path of row.pathChain) this.expanded.add(path);
				if (!this.directories.get(entry.path) || this.directories.get(entry.path)?.error) {
					void this.loadDirectory(entry.path, true, row.pathChain.length);
				}
			}
			if (expanded || direction !== "collapse") {
				this.rebuildTree();
				return;
			}
		} else if (direction !== "collapse") {
			void this.openFile(entry.path);
			return;
		}
		if (direction === "collapse" && row.depth > 0) {
			let parent = index - 1;
			while (parent > 0 && (this.tree[parent]?.depth ?? 0) >= row.depth) parent--;
			this.moveTree(parent - this.selected);
		}
	}

	private moveTree(delta: number): void {
		this.selected = Math.max(0, Math.min(this.tree.length - 1, this.selected + delta));
		if (this.selected < this.treeTop) this.treeTop = this.selected;
		if (this.selected >= this.treeTop + this.bodyRows) this.treeTop = this.selected - this.bodyRows + 1;
		this.repaint();
	}

	private backToTree(): void {
		this.treeActive = true;
		void this.ensureTree();
		this.repaint();
	}

	private async openFile(path: string, line?: number): Promise<void> {
		if (this.preview) this.releasePreview(this.preview);
		const isMarkdown = /\.(?:md|markdown|mdown|mkd)$/i.test(path);
		const preview: Preview = {
			path, label: path, language: languageForPath(path), requestedLine: line,
			mode: isMarkdown && !line ? "markdown" : "source", isMarkdown,
			loading: true, cancelled: false, abort: new AbortController(), sourceTop: 1, sourceColumn: 0, mdTop: 0,
		};
		this.preview = preview;
		this.treeActive = false;
		this.repaint();
		try {
			const root = await this.ensureRoot();
			preview.abort.signal.throwIfAborted();
			preview.label = relative(root, path) || path;
			const file = await openProjectFile(root, path);
			if (preview.abort.signal.aborted) {
				await file.handle.close();
				return;
			}
			preview.size = file.size;
			preview.language ??= languageForPath(file.realPath);
			if (!preview.isMarkdown && /\.(?:md|markdown|mdown|mkd)$/i.test(file.realPath)) {
				preview.isMarkdown = true;
				if (!line) preview.mode = "markdown";
			}
			const document = new TextDocument(file);
			preview.document = document;
			await document.scan(preview.abort.signal, () => {
				if (preview.requestedLine && document.availableLines >= preview.requestedLine) {
					preview.markedLine = preview.requestedLine;
					preview.sourceTop = Math.max(1, preview.requestedLine - Math.floor(this.bodyRows / 3));
					preview.requestedLine = undefined;
				}
				this.repaint();
			});
			if (preview.requestedLine) {
				preview.notice = `第 ${preview.requestedLine} 行不存在。`;
				preview.requestedLine = undefined;
			}
		} catch (error) {
			if (!preview.abort.signal.aborted) {
				preview.unsupported = error instanceof NonTextFile;
				if (!preview.unsupported) preview.problem = errorMessage(error);
				preview.requestedLine = undefined;
				this.stopMarkdown(preview);
				if (preview.document) void preview.document.close().catch(() => undefined);
				preview.document = undefined;
			}
		} finally {
			preview.loading = false;
			this.repaint();
		}
	}

	private sourcePage(preview: Preview, width: number): readonly string[] {
		const document = preview.document;
		if (!document || !document.availableLines) return [];
		const top = preview.sourceTop;
		const rows = this.bodyRows;
		const column = preview.sourceColumn;
		const reachesEdge = top + rows - 1 >= document.availableLines;
		const key = `${this.themeEpoch}:${top}:${rows}:${column}:${width}:${reachesEdge ? document.scannedBytes : 0}`;
		if (preview.source?.key !== key && !preview.sourceRequest) {
			const abort = new AbortController();
			preview.sourceRequest = abort;
			const shouldHighlight = preview.language !== undefined && column <= MAX_HIGHLIGHT_OFFSET;
			const contextStart = shouldHighlight ? Math.max(1, top - HIGHLIGHT_CONTEXT_LINES) : top;
			const contextCount = top - contextStart;
			const readColumn = shouldHighlight ? 0 : column;
			const readChars = (shouldHighlight ? column : 0) + width * 2 + 4;
			void document.readWindow(contextStart, contextCount + rows, readColumn, readChars, abort.signal).then((rawLines) => {
				if (abort.signal.aborted) return;
				const normalized = rawLines.map((line) => replaceControlCharacters(line.replace(/\t/g, "    ")));
				const styled = shouldHighlight
					? highlightSourceLines(normalized, preview.language)
					: { lines: normalized, highlighted: false };
				const lines = contextCount > 0 ? styled.lines.slice(contextCount) : styled.lines;
				preview.source = {
					key,
					lines,
					firstLine: top,
					rows,
					sliceColumn: shouldHighlight ? column : 0,
					highlighted: styled.highlighted,
				};
			}).catch((error: unknown) => {
				if (!abort.signal.aborted) {
					if (error instanceof NonTextFile) preview.unsupported = true;
					else preview.problem = errorMessage(error);
				}
			}).finally(() => {
				if (preview.sourceRequest === abort) preview.sourceRequest = undefined;
				this.repaint();
			});
		}
		// Keep the last complete viewport, including its line numbers, until the next read settles.
		const page = preview.source;
		if (!page) return [];
		const numberWidth = String(page.firstLine + page.rows - 1).length;
		return page.lines.slice(0, rows).map((line, index) => {
			const number = page.firstLine + index;
			const marker = number === preview.markedLine ? "▶" : " ";
			const prefix = `${marker}${String(number).padStart(numberWidth)} │ `;
			const contentWidth = Math.max(1, width - visibleWidth(prefix));
			const sliced = sliceByColumn(line, page.sliceColumn, contentWidth, true);
			const content = page.highlighted && sliced.includes("\x1b") ? `${sliced}${ANSI_STYLE_RESET}` : sliced;
			return number === preview.markedLine
				? this.paintRow(true, `${prefix}${content}`)
				: `${this.theme.fg("dim", prefix)}${content}`;
		});
	}

	private stopMarkdown(preview: Preview): void {
		clearTimeout(preview.mdTimeout);
		preview.mdTimeout = undefined;
		preview.mdRequest = undefined;
		const worker = preview.mdWorker;
		preview.mdWorker = undefined;
		if (worker) void worker.terminate().catch(() => undefined);
	}

	private markdownFailed(preview: Preview, reason: string): void {
		this.stopMarkdown(preview);
		preview.mode = "source";
		preview.notice = replaceControlCharacters(reason);
		this.repaint();
	}

	private markdownPage(preview: Preview, width: number): readonly string[] {
		const root = this.root;
		const request: MarkdownRequest = { width, offset: preview.mdTop, rows: this.bodyRows };
		const current = preview.mdPage;
		if (current?.request.width === width && current.request.rows === request.rows && current.request.offset === request.offset) {
			return current.lines;
		}
		if (!preview.document || !root || preview.cancelled || preview.mdRequest) return current?.lines ?? [];
		if (!preview.mdWorker) {
			try {
				const style = getMarkdownTheme();
				const sample = "PI_TREE_FILES_STYLE_SAMPLE";
				const styles = Object.fromEntries(STYLE_KEYS.map((key) => [key, style[key](sample).split(sample)])) as MarkdownInit["styles"];
				const worker = new Worker(new URL("./markdown-worker.js", import.meta.url), {
					execArgv: [],
					workerData: { root, path: preview.path, styles, heapMB: MARKDOWN_WORKER_HEAP_MB } satisfies MarkdownInit,
					resourceLimits: { maxOldGenerationSizeMb: MARKDOWN_WORKER_HEAP_MB, maxYoungGenerationSizeMb: 24 },
				});
				worker.on("message", (reply: MarkdownReply) => {
					if (preview.mdWorker !== worker) return;
					if (reply.type === "highlight") {
						const results = reply.blocks.map(({ key, code, lang }) => {
							try {
								return { key, lines: highlightCode(code, lang) };
							} catch {
								return { key };
							}
						});
						worker.postMessage({ type: "highlighted", results } satisfies MarkdownHostMessage);
						return;
					}
					clearTimeout(preview.mdTimeout);
					const sent = preview.mdRequest;
					preview.mdRequest = undefined;
					if (reply.type === "source-only") {
						this.markdownFailed(preview, reply.reason);
						return;
					}
					preview.mdPage = reply;
					if (preview.mdTop === sent?.offset) preview.mdTop = reply.request.offset;
					this.repaint();
				});
				worker.on("error", () => {
					if (preview.mdWorker === worker) this.markdownFailed(preview, "排版失败，已切换到源码。");
				});
				worker.on("exit", () => {
					if (preview.mdWorker === worker) this.markdownFailed(preview, "排版进程已退出，已切换到源码。");
				});
				preview.mdWorker = worker;
			} catch {
				this.markdownFailed(preview, "无法启动排版，已切换到源码。");
				return [];
			}
		}
		preview.mdRequest = request;
		preview.mdWorker.postMessage({ type: "page", request } satisfies MarkdownHostMessage);
		preview.mdTimeout = setTimeout(() => this.markdownFailed(preview, "排版超时，已切换到源码。"), 15_000);
		return current?.lines ?? [];
	}

	private toggleMarkdown(preview: Preview): void {
		if (!preview.isMarkdown || preview.unsupported || preview.problem) return;
		if (preview.mode === "markdown") {
			this.stopMarkdown(preview);
			preview.mode = "source";
		} else {
			preview.mode = "markdown";
			preview.cancelled = false;
			preview.notice = undefined;
		}
		this.repaint();
	}

	private cancel(preview: Preview): void {
		preview.cancelled = true;
		preview.loading = false;
		preview.requestedLine = undefined;
		preview.abort.abort();
		this.stopMarkdown(preview);
		if (!preview.mdPage) preview.mode = "source";
		preview.notice = "加载已取消";
		this.repaint();
	}

	private scrollPreview(preview: Preview, delta: number): void {
		if (preview.mode === "markdown") {
			const max = preview.mdPage ? Math.max(0, preview.mdPage.total - this.bodyRows) : 0;
			const next = Math.max(0, Math.min(max, preview.mdTop + delta));
			if (next === preview.mdTop) return;
			preview.mdTop = next;
		} else if (preview.document) {
			const max = Math.max(preview.markedLine ?? 1, preview.document.availableLines - this.bodyRows + 1);
			const next = Math.max(1, Math.min(max, preview.sourceTop + delta));
			if (next === preview.sourceTop) return;
			preview.sourceTop = next;
		} else return;
		this.repaint();
	}

	private scrollHorizontally(preview: Preview, direction: number): void {
		const next = Math.max(0, preview.sourceColumn + direction * Math.max(1, Math.floor((this.width - 12) / 2)));
		if (next === preview.sourceColumn) return;
		preview.sourceColumn = next;
		this.repaint();
	}

	/** A row with an optional left title and buttons pinned to the top-right corner. */
	private toolbar(row: number, title: string, buttons: Button[]): string {
		const shown: { text: string; tone: ThemeColor; run: () => void }[] = [];
		let buttonsWidth = 0;
		for (const { label, tone, run } of buttons) {
			const text = `[${label}]`;
			const total = buttonsWidth === 0 ? visibleWidth(text) : buttonsWidth + 1 + visibleWidth(text);
			if (total > this.width) break;
			shown.push({ text, tone: tone ?? "accent", run });
			buttonsWidth = total;
		}
		const titleText = truncateToWidth(title, Math.max(0, this.width - 1 - buttonsWidth));
		const titleWidth = visibleWidth(titleText);
		// Buttons end in the pane's last column, matching the tab bar's close label.
		const start = Math.max(titleWidth + 1, this.width - buttonsWidth);
		const spans: { from: number; to: number; run: () => void }[] = [];
		let line = titleText + " ".repeat(start - titleWidth);
		let column = start;
		for (const [index, { text, tone, run }] of shown.entries()) {
			if (index > 0) {
				line += " ";
				column += 1;
			}
			const cells = visibleWidth(text);
			line += this.theme.fg(tone, text);
			spans.push({ from: column, to: column + cells, run });
			column += cells;
		}
		this.buttons.set(row, spans);
		return line;
	}

	/** Fill a selected row to the pane width so the highlight reads as one band. */
	private paintRow(selected: boolean, text: string): string {
		if (!selected) return text;
		const line = truncateToWidth(text, this.width);
		return this.theme.bg("selectedBg", `${line}${" ".repeat(Math.max(0, this.width - visibleWidth(line)))}`);
	}

	render(width: number): string[] {
		this.width = width;
		this.buttons.clear();
		const height = Math.max(1, this.height || this.tui.terminal.rows);
		const output: string[] = [];
		const preview = this.preview;
		let footer = "";
		let body: readonly string[];
		if (this.treeActive || !preview) {
			const rootLabel = this.theme.fg("muted", ` ${replaceControlCharacters(formatHomePath(this.root ?? this.cwd))}`);
			output.push(this.toolbar(output.length, rootLabel, [
				{ label: "筛选", tone: this.filterOpen || this.filterQuery ? "accent" : "muted", run: () => this.toggleFilter() },
				{ label: ".*", tone: this.showHidden ? "accent" : "dim", run: () => this.toggleHidden() },
				...(this.expanded.size ? [{ label: "折叠", run: () => this.collapseAll() }] : []),
				{ label: "刷新", run: () => this.refreshTree() },
				...(preview ? [{ label: "预览", run: () => { this.treeActive = false; this.repaint(); } }] : []),
			]));
			if (this.filterOpen) {
				this.filterInput.focused = this.focused;
				output.push(this.filterInput.render(Math.max(1, width - 1))[0] ?? "");
			}
			this.bodyTop = output.length;
			this.bodyRows = Math.max(1, height - this.bodyTop - 1);
			this.treeTop = Math.max(0, Math.min(this.treeTop, Math.max(0, this.tree.length - this.bodyRows)));
			const rootDirectory = this.root ? this.directories.get(this.root) : undefined;
			const maxGuides = Math.max(0, Math.floor((width - 8) / 2));
			body = this.tree.slice(this.treeTop, this.treeTop + this.bodyRows).map(({ entry, displayName, depth }, index) => {
				const rowIndex = this.treeTop + index;
				const expandable = entry.kind === "directory";
				const directory = this.directories.get(entry.path);
				const nextDepth = this.tree[rowIndex + 1]?.depth ?? 0;
				const shownExpanded = expandable && (this.filterQuery ? nextDepth > depth : this.expanded.has(entry.path));
				const isDot = displayName.startsWith(".");
				const symbol = expandable ? (shownExpanded ? "▾" : "▸") : entry.kind === "symlink" ? "↪" : "·";
				const symbolTone: ThemeColor = expandable ? (isDot ? "dim" : "accent")
					: entry.kind === "symlink" ? (isDot ? "dim" : "warning") : "dim";
				const nameTone: ThemeColor = isDot ? "muted"
					: expandable ? "accent"
						: entry.kind === "symlink" ? "warning" : "text";
				const guides = depth > 0 ? this.theme.fg("dim", "│ ".repeat(Math.min(depth, maxGuides))) : "";
				const label = `${replaceControlCharacters(displayName)}${expandable ? "/" : ""}`;
				const hint = expandable && directory?.loading ? this.theme.fg("dim", " …")
					: expandable && directory?.error ? this.theme.fg("warning", " !")
						: expandable && shownExpanded && directory && !this.filterQuery && this.visibleEntries(entry.path).length === 0
							? this.theme.fg("dim", " (空)") : "";
				const text = ` ${guides}${this.theme.fg(symbolTone, symbol)} ${this.theme.fg(nameTone, label)}${hint}`;
				return this.paintRow(rowIndex === this.selected, text);
			});
			if (!body.length && !this.rootError) {
				const emptyMessage = !rootDirectory || rootDirectory.loading ? " 读取中…"
					: this.filterQuery ? " 没有匹配项。"
						: !this.showHidden && rootDirectory.entries.length > 0 ? " 仅包含隐藏项，点击 [.*] 显示。"
							: " 没有文件。";
				body = [this.theme.fg("muted", emptyMessage)];
			}
			const active = this.tree[this.selected]?.entry.path;
			footer = this.rootError ?? (active ? this.directories.get(active)?.error : undefined)
				?? rootDirectory?.error
				?? (this.filterQuery
					? `筛选 "${replaceControlCharacters(this.filterQuery)}" · ${this.tree.length} 项 · Esc 清除`
					: this.tree.length ? `${this.selected + 1}/${this.tree.length} · 右键复制名称`
						: rootDirectory?.loading ? "读取中…" : "没有文件");
		} else {
			const actions: Button[] = [
				{ label: "返回", run: () => this.backToTree() },
				{ label: "刷新", run: () => void this.openFile(preview.path, preview.markedLine ?? preview.requestedLine) },
			];
			if (preview.isMarkdown && !preview.unsupported && !preview.problem) {
				actions.push({ label: preview.mode === "markdown" ? "源码" : "排版", run: () => this.toggleMarkdown(preview) });
			}
			if (canCancelLoading(preview)) actions.push({ label: "取消", run: () => this.cancel(preview) });
			output.push(this.toolbar(output.length, "", actions));
			output.push(this.theme.fg("muted", ` ${replaceControlCharacters(preview.label)}`));
			if (preview.mode === "source" && !preview.unsupported && !preview.problem) {
				output.push(this.toolbar(output.length, this.theme.fg("dim", ` 横向 +${preview.sourceColumn}`), [
					{ label: "◀", run: () => this.scrollHorizontally(preview, -1) },
					{ label: "▶", run: () => this.scrollHorizontally(preview, 1) },
				]));
			}
			this.bodyTop = output.length;
			this.bodyRows = Math.max(1, height - this.bodyTop - 1);
			if (preview.unsupported) body = [" 二进制或非 UTF‑8 文件，无法预览。"];
			else if (preview.problem) body = [this.theme.fg("error", ` 无法预览：${preview.problem}`)];
			else if (preview.mode === "markdown") body = this.markdownPage(preview, width);
			else body = this.sourcePage(preview, width);
			const size = preview.size === undefined ? "" : `${preview.size.toLocaleString()} B`;
			const bytes = preview.document?.scannedBytes ?? 0;
			footer = preview.notice
				?? (preview.requestedLine ? `定位第 ${preview.requestedLine} 行… ${bytes.toLocaleString()} B`
					: preview.loading ? `读取中… ${bytes.toLocaleString()} / ${size}`
						: preview.mdRequest && !preview.mdPage ? "正在排版…" : size);
		}
		for (let i = 0; i < this.bodyRows; i++) output.push(body[i] ?? "");
		output.push(this.theme.fg("dim", ` ${footer}`));
		return output.slice(0, height).map((line) => truncateToWidth(line, width));
	}

	private treeRowAt(y: number): number {
		if (!this.treeActive || y < this.bodyTop || y >= this.bodyTop + this.bodyRows) return -1;
		const index = this.treeTop + y - this.bodyTop;
		return index < this.tree.length ? index : -1;
	}

	private copyName(name: string): void {
		void copyToClipboard(name).then(
			() => this.host.notify(`已复制 ${name}`),
			(error: unknown) => this.host.notify(`复制失败：${errorMessage(error)}`, "warning"),
		);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (this.treeActive) {
				const next = Math.max(0, Math.min(Math.max(0, this.tree.length - this.bodyRows), this.treeTop + delta));
				if (next !== this.treeTop) {
					this.treeTop = next;
					this.repaint();
				}
			} else if (this.preview) {
				if (event.alt && this.preview.mode === "source") this.scrollHorizontally(this.preview, Math.sign(delta));
				else this.scrollPreview(this.preview, delta);
			}
			return { handled: true, render: false };
		}
		if (event.button === "right") {
			// Pi decodes horizontal wheel (trackpad) presses as button "right" without a release.
			// Copy on the click that follows a real press, so two-finger scrolling never copies.
			if (event.type !== "click") return { handled: true, render: false };
			const index = this.treeRowAt(event.y);
			const row = index < 0 ? undefined : this.tree[index];
			if (!row) return { handled: true, render: false };
			this.selected = index;
			this.copyName(row.displayName);
			return { handled: true };
		}
		if (event.button !== "left") return event.type === "press" ? { handled: true, render: false } : undefined;
		if (event.type === "press") return { handled: true, focus: true };
		if (event.type !== "click") return undefined;
		const action = this.buttons.get(event.y)?.find(({ from, to }) => event.x >= from && event.x < to);
		if (action) action.run();
		else if (this.treeActive && this.filterOpen && event.y === 1) {
			this.filterInput.handleMouse({ ...event, y: 0 });
			this.repaint();
		} else if (this.treeActive && event.y >= this.bodyTop && event.y < this.bodyTop + this.bodyRows) {
			this.activateTreeRow(this.treeTop + event.y - this.bodyTop);
		}
		return { handled: true };
	}

	handleInput(data: string): void {
		const key = this.keys;
		const delta = key.matches(data, "tui.select.up") ? -1 : key.matches(data, "tui.select.down") ? 1
			: key.matches(data, "tui.select.pageUp") ? -this.bodyRows : key.matches(data, "tui.select.pageDown") ? this.bodyRows : 0;
		const left = key.matches(data, "tui.editor.cursorLeft");
		const right = key.matches(data, "tui.editor.cursorRight");
		const confirm = key.matches(data, "tui.select.confirm");
		const cancel = key.matches(data, "tui.select.cancel");
		if (this.treeActive || !this.preview) {
			if (this.filterOpen) {
				if (delta) this.moveTree(delta);
				else if (confirm) {
					if (this.tree.length) this.activateTreeRow(this.selected);
				} else if (cancel) {
					this.closeFilter(true);
				} else {
					const before = this.filterInput.getValue();
					this.filterInput.handleInput(data);
					const after = this.filterInput.getValue();
					if (after !== before) {
						this.filterQuery = after.trim();
						this.treeTop = 0;
						this.rebuildTree();
					} else {
						this.repaint();
					}
				}
				return;
			}
			if (delta) this.moveTree(delta);
			else if (left || right || confirm) this.activateTreeRow(this.selected, left ? "collapse" : right ? "expand" : undefined);
			else if (cancel) this.host.focusEditor();
			return;
		}
		const preview = this.preview;
		if (delta) this.scrollPreview(preview, delta);
		else if ((left || right) && preview.mode === "source") this.scrollHorizontally(preview, left ? -1 : 1);
		else if (confirm) this.toggleMarkdown(preview);
		else if (cancel && canCancelLoading(preview)) this.cancel(preview);
		else if (cancel) this.backToTree();
	}

	invalidate(): void {
		this.themeEpoch++;
		this.filterInput.invalidate();
		if (this.preview) {
			this.stopMarkdown(this.preview);
			this.preview.mdPage = undefined;
		}
	}

	private repaint(): void {
		if (this.disposed || this.paintTimer) return;
		this.paintTimer = setTimeout(() => {
			this.paintTimer = undefined;
			if (!this.disposed) this.tui.requestRender();
		}, 24);
	}

	private releasePreview(preview: Preview): void {
		preview.abort.abort();
		preview.sourceRequest?.abort();
		this.stopMarkdown(preview);
		if (preview.document) void preview.document.close().catch(() => undefined);
	}

	dispose(): void {
		this.disposed = true;
		clearTimeout(this.paintTimer);
		if (this.preview) this.releasePreview(this.preview);
	}
}
