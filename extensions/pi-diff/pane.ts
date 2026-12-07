/**
 * Diff review inside the right pane: file list, unified diff, comment ranges
 * and drafts, all keyboard and mouse driven. The data comes from the session
 * tracker in index.ts, which also delivers the comments to pi.
 */

import { randomUUID } from "node:crypto";
import { getSelectListTheme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	type Color,
	Editor,
	mixColors,
	replaceControlCharacters,
	rgbColor,
	sliceByColumn,
	truncateToWidth,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { diffWordsWithSpace } from "diff";
import type { RightPaneContext, RightPaneView } from "pi-right-pane";
import type { DiffLine } from "./diff.js";
import type { Change, GitInfo, ReviewComment, SendResult } from "./types.js";

export interface ReviewSnapshot {
	version: number;
	busy: boolean;
	sessionName: string | null;
	cwd: string;
	changes: Change[];
	gitChanges: Change[];
	git: GitInfo;
	comments: Array<ReviewComment & { stale: boolean }>;
}

export interface ReviewSource {
	snapshot(): ReviewSnapshot;
	refreshGit(force?: boolean): Promise<void>;
	addDraft(comment: ReviewComment): void;
	editDraft(id: string, text: string): void;
	removeDrafts(ids: string[]): void;
	send(ids: string[]): Promise<SendResult>;
	isIdle(): boolean;
	subscribe(listener: () => void): () => void;
}

type Screen = "files" | "diff" | "comments";
type SourceName = "session" | "git";

type Group = {
	path: string;
	changes: Change[];
	added: number;
	removed: number;
	incomplete: boolean;
	comments: number;
};

type Row =
	| { kind: "hunk"; changeIndex: number; hunkIndex: number; header: string }
	| { kind: "line"; changeIndex: number; hunkIndex: number; rowIndex: number; line: DiffLine };

type Composer = {
	editor: Editor;
	editId?: string;
	callId: string;
	path: string;
	hunkIndex: number;
	startRow: number;
	endRow: number;
	startLine: number;
	endLine: number;
	side: "new" | "old";
	quote: string;
};

type Button = { label: string; run: () => void };
type Span = { from: number; to: number; run: () => void };
type DiffSegment = { text: string; changed: boolean };

const MAX_WRAP_LINES = 8;
const MAX_INLINE_DIFF_CHARS = 1600;
const MAX_INLINE_DIFF_BLOCK = 24;
const MIN_INLINE_SIMILARITY = 0.4;

function errorText(error: unknown): string {
	return replaceControlCharacters(error instanceof Error ? error.message : String(error));
}

function normalizeDiffText(text: string): string {
	return replaceControlCharacters(text.replace(/\t/g, "    "));
}

function wrapText(text: string, width: number): string[] {
	const limit = Math.max(1, width);
	const lines: string[] = [];
	let rest = text;
	while (rest.length > 0 && lines.length < MAX_WRAP_LINES) {
		const line = sliceByColumn(rest, 0, limit) || Array.from(rest)[0] || rest.slice(0, 1);
		lines.push(line);
		rest = rest.slice(line.length);
	}
	if (rest.length > 0 && lines.length === MAX_WRAP_LINES) {
		const last = lines[MAX_WRAP_LINES - 1] ?? "";
		lines[MAX_WRAP_LINES - 1] = `${sliceByColumn(last, 0, Math.max(1, limit - 1))}…`;
	}
	return lines.length ? lines : [""];
}

function wrapParagraphs(text: string, width: number): string[] {
	const lines: string[] = [];
	const paragraphs = text.split(/\r?\n/);
	for (let p = 0; p < paragraphs.length; p++) {
		const paragraph = replaceControlCharacters(paragraphs[p] ?? "");
		const wrapped = wrapText(paragraph, width);
		for (const line of wrapped) {
			if (lines.length >= MAX_WRAP_LINES) {
				const last = lines[MAX_WRAP_LINES - 1] ?? "";
				if (!last.endsWith("…")) {
					lines[MAX_WRAP_LINES - 1] = `${sliceByColumn(last, 0, Math.max(1, width - 1))}…`;
				}
				return lines;
			}
			lines.push(line);
		}
	}
	return lines.length ? lines : [""];
}

function wrapSegments(segments: DiffSegment[], width: number): DiffSegment[][] {
	const limit = Math.max(1, width);
	const lines: DiffSegment[][] = [];
	let current: DiffSegment[] = [];
	let used = 0;
	let truncated = false;

	outer: for (const seg of segments) {
		let rest = seg.text;
		while (rest.length > 0) {
			const room = limit - used;
			if (room <= 0) {
				lines.push(current);
				if (lines.length >= MAX_WRAP_LINES) {
					truncated = true;
					break outer;
				}
				current = [];
				used = 0;
				continue;
			}
			let piece = sliceByColumn(rest, 0, room);
			if (!piece) {
				if (used > 0) {
					lines.push(current);
					if (lines.length >= MAX_WRAP_LINES) {
						truncated = true;
						break outer;
					}
					current = [];
					used = 0;
					continue;
				}
				piece = Array.from(rest)[0] ?? rest.slice(0, 1);
			}
			current.push({ text: piece, changed: seg.changed });
			used += visibleWidth(piece);
			rest = rest.slice(piece.length);
		}
	}

	if (!truncated && (current.length > 0 || lines.length === 0)) {
		lines.push(current.length ? current : [{ text: "", changed: false }]);
	} else if (truncated && lines.length === MAX_WRAP_LINES) {
		const last = lines[MAX_WRAP_LINES - 1] ?? [];
		const keep = Math.max(0, limit - 1);
		const clipped: DiffSegment[] = [];
		let col = 0;
		for (const seg of last) {
			const rem = keep - col;
			if (rem <= 0) break;
			const part = sliceByColumn(seg.text, 0, rem);
			if (!part) break;
			clipped.push({ text: part, changed: seg.changed });
			col += visibleWidth(part);
		}
		clipped.push({ text: "…", changed: false });
		lines[MAX_WRAP_LINES - 1] = clipped;
	}

	return lines;
}

function pushSegment(target: DiffSegment[], text: string, changed: boolean): void {
	if (!text) return;
	const prev = target[target.length - 1];
	if (prev && prev.changed === changed) prev.text += text;
	else target.push({ text, changed });
}

function diffLinePair(oldText: string, newText: string): {
	similarity: number;
	oldSegments: DiffSegment[];
	newSegments: DiffSegment[];
} | undefined {
	if (oldText.length + newText.length > MAX_INLINE_DIFF_CHARS) return undefined;
	if (!oldText.trim() || !newText.trim()) return undefined;
	let indent = 0;
	while (indent < oldText.length && indent < newText.length && oldText[indent] === " " && newText[indent] === " ") {
		indent++;
	}
	const oldBody = oldText.slice(indent);
	const newBody = newText.slice(indent);
	const maxLen = Math.max(oldBody.length, newBody.length);
	if (maxLen === 0) return undefined;

	const parts = diffWordsWithSpace(oldBody, newBody);
	let unchanged = 0;
	const oldSegments: DiffSegment[] = [];
	const newSegments: DiffSegment[] = [];
	if (indent > 0) {
		const prefix = oldText.slice(0, indent);
		pushSegment(oldSegments, prefix, false);
		pushSegment(newSegments, prefix, false);
	}
	for (const part of parts) {
		if (part.removed) {
			pushSegment(oldSegments, part.value, true);
		} else if (part.added) {
			pushSegment(newSegments, part.value, true);
		} else {
			unchanged += part.value.length;
			pushSegment(oldSegments, part.value, false);
			pushSegment(newSegments, part.value, false);
		}
	}
	const similarity = unchanged / maxLen;
	if (similarity < MIN_INLINE_SIMILARITY) return undefined;
	return { similarity, oldSegments, newSegments };
}

function computeInlineDiffs(rows: Row[]): Map<number, DiffSegment[]> {
	const result = new Map<number, DiffSegment[]>();
	let index = 0;
	while (index < rows.length) {
		const first = rows[index];
		if (!first || first.kind !== "line" || first.line.kind !== "del") {
			index++;
			continue;
		}
		const { changeIndex, hunkIndex } = first;
		const dels: Array<{ index: number; text: string }> = [];
		while (index < rows.length) {
			const row = rows[index];
			if (!row || row.kind !== "line" || row.changeIndex !== changeIndex || row.hunkIndex !== hunkIndex || row.line.kind !== "del") break;
			dels.push({ index, text: normalizeDiffText(row.line.text) });
			index++;
		}
		const adds: Array<{ index: number; text: string }> = [];
		while (index < rows.length) {
			const row = rows[index];
			if (!row || row.kind !== "line" || row.changeIndex !== changeIndex || row.hunkIndex !== hunkIndex || row.line.kind !== "add") break;
			adds.push({ index, text: normalizeDiffText(row.line.text) });
			index++;
		}
		if (!adds.length || dels.length > MAX_INLINE_DIFF_BLOCK || adds.length > MAX_INLINE_DIFF_BLOCK) continue;

		if (dels.length === adds.length) {
			for (let i = 0; i < dels.length; i++) {
				const del = dels[i];
				const add = adds[i];
				if (!del || !add) continue;
				const pair = diffLinePair(del.text, add.text);
				if (!pair) continue;
				if (pair.oldSegments.some((seg) => seg.changed)) result.set(del.index, pair.oldSegments);
				if (pair.newSegments.some((seg) => seg.changed)) result.set(add.index, pair.newSegments);
			}
			continue;
		}

		let nextAdd = 0;
		for (const del of dels) {
			let bestIndex = -1;
			let bestPair: ReturnType<typeof diffLinePair>;
			for (let j = nextAdd; j < adds.length; j++) {
				const add = adds[j];
				if (!add) continue;
				const pair = diffLinePair(del.text, add.text);
				if (pair && (!bestPair || pair.similarity > bestPair.similarity)) {
					bestPair = pair;
					bestIndex = j;
				}
			}
			if (bestPair && bestIndex >= 0) {
				const matchedAdd = adds[bestIndex];
				if (bestPair.oldSegments.some((seg) => seg.changed)) result.set(del.index, bestPair.oldSegments);
				if (matchedAdd && bestPair.newSegments.some((seg) => seg.changed)) result.set(matchedAdd.index, bestPair.newSegments);
				nextAdd = bestIndex + 1;
			}
		}
	}
	return result;
}

export class ReviewPane implements RightPaneView {
	private screen: Screen = "files";
	private sourceName: SourceName = "session";
	private snapshot?: ReviewSnapshot;
	private version = -1;
	private groups: Group[] = [];
	private fileIndex = 0;
	private rows: Row[] = [];
	private inlineDiffs = new Map<number, DiffSegment[]>();
	private cursor = 0;
	private anchor = -1;
	private scroll = 0;
	private commentIndex = 0;
	private composer?: Composer;
	private notice?: string;
	private sending = false;
	private width = 40;
	private rowsAvailable = 10;
	private bodyTop = 0;
	private bodyRows = 1;
	private starts: number[] = [];
	private heights: number[] = [];
	private bodyLines: string[] = [];
	private buttons = new Map<number, Span[]>();
	private paintTimer?: NodeJS.Timeout;
	private readonly unsubscribe: () => void;
	private disposed = false;

	constructor(
		private readonly context: RightPaneContext,
		private readonly source: ReviewSource,
	) {
		this.unsubscribe = source.subscribe(() => this.repaint());
	}

	resize(width: number, rows: number): void {
		this.width = width;
		this.rowsAvailable = rows;
	}

	activate(): void {
		void this.source.refreshGit().then(() => this.repaint(), () => undefined);
		this.repaint();
	}

	invalidate(): void {
		this.composer?.editor.invalidate();
	}

	dispose(): void {
		this.disposed = true;
		clearTimeout(this.paintTimer);
		this.unsubscribe();
	}

	// --- data ---------------------------------------------------------------

	private refresh(): void {
		const next = this.source.snapshot();
		if (next.version === this.version) return;
		const first = this.version < 0;
		this.version = next.version;
		this.snapshot = next;
		this.rebuild(first);
	}

	private rebuild(first: boolean): void {
		const comments = this.snapshot?.comments ?? [];
		const wantGit = this.sourceName === "git";
		const byPath = new Map<string, Group>();
		for (const change of this.sourceName === "git" ? this.snapshot?.gitChanges ?? [] : this.snapshot?.changes ?? []) {
			const group = byPath.get(change.path) ?? {
				path: change.path,
				changes: [],
				added: 0,
				removed: 0,
				incomplete: false,
				comments: comments.filter((comment) => !comment.stale && comment.path === change.path &&
					comment.callId.startsWith("git:") === wantGit).length,
			};
			group.changes.push(change);
			group.added += change.added;
			group.removed += change.removed;
			group.incomplete ||= Boolean(change.unavailable);
			byPath.set(change.path, group);
		}
		this.groups = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
		if (first && this.sourceName === "session" && !this.groups.length && (this.snapshot?.gitChanges.length ?? 0) > 0) {
			this.sourceName = "git";
			this.rebuild(true);
			return;
		}
		this.fileIndex = Math.max(0, Math.min(this.fileIndex, this.groups.length - 1));
		this.commentIndex = Math.max(0, Math.min(this.commentIndex, Math.max(0, comments.length - 1)));
		if (this.screen === "diff") this.loadRows();
	}

	private group(): Group | undefined {
		return this.groups[this.fileIndex];
	}

	private loadRows(): void {
		const group = this.group();
		const rows: Row[] = [];
		group?.changes.forEach((change, changeIndex) => {
			change.hunks.forEach((hunk, hunkIndex) => {
				rows.push({ kind: "hunk", changeIndex, hunkIndex, header: hunk.header });
				hunk.lines.forEach((line, rowIndex) => rows.push({ kind: "line", changeIndex, hunkIndex, rowIndex, line }));
			});
		});
		const previous = this.rows[this.cursor];
		this.rows = rows;
		this.inlineDiffs = computeInlineDiffs(rows);
		if (previous?.kind === "line") {
			const match = rows.findIndex((row) => row.kind === "line" &&
				row.changeIndex === previous.changeIndex && row.hunkIndex === previous.hunkIndex &&
				row.rowIndex === previous.rowIndex);
			if (match >= 0) {
				this.cursor = match;
				return;
			}
		}
		this.cursor = this.nextLine(0, 1) ?? 0;
		this.scroll = 0;
	}

	private nextLine(from: number, direction: 1 | -1): number | undefined {
		for (let index = from; index >= 0 && index < this.rows.length; index += direction) {
			if (this.rows[index]?.kind === "line") return index;
		}
		return undefined;
	}

	private commentsAt(row: Extract<Row, { kind: "line" }>): Array<ReviewComment & { stale: boolean }> {
		const change = this.group()?.changes[row.changeIndex];
		if (!change) return [];
		return (this.snapshot?.comments ?? []).filter((comment) =>
			comment.callId === change.callId && comment.hunkIndex === row.hunkIndex &&
			row.rowIndex >= comment.startRow && row.rowIndex <= comment.endRow);
	}

	private gutterState(
		row: Extract<Row, { kind: "line" }>,
		isCursor: boolean,
		endingHere: boolean,
	): { mark: string; color: ThemeColor; continueBar: boolean } {
		const all = this.commentsAt(row);
		const active = all.filter((comment) => !comment.stale);
		const relevant = active.length ? active : all;
		const commentColor: ThemeColor = active.length ? "accent" : "warning";
		const hasMultiLine = relevant.some((comment) => comment.startRow < comment.endRow);
		const continuesDown = endingHere || relevant.some((comment) => comment.endRow > row.rowIndex);
		if (isCursor) {
			return { mark: "▶", color: "accent", continueBar: continuesDown };
		}
		if (!relevant.length) {
			return { mark: " ", color: "dim", continueBar: false };
		}
		if (!hasMultiLine) {
			return { mark: "●", color: commentColor, continueBar: continuesDown };
		}
		const startsHere = relevant.every((comment) => comment.startRow === row.rowIndex);
		return {
			mark: startsHere ? "╭" : "│",
			color: commentColor,
			continueBar: continuesDown,
		};
	}

	private commentCount(): number {
		return (this.snapshot?.comments ?? []).filter((comment) => !comment.stale).length;
	}

	// --- navigation ---------------------------------------------------------

	private setSource(name: SourceName): void {
		if (this.sourceName === name) return;
		this.sourceName = name;
		this.screen = "files";
		this.fileIndex = 0;
		this.anchor = -1;
		this.closeComposer();
		this.rebuild(true);
		this.repaint();
	}

	private openFile(index: number): void {
		if (!this.groups[index]) return;
		this.fileIndex = index;
		this.cursor = 0;
		this.rows = [];
		this.loadRows();
		this.anchor = -1;
		this.scroll = 0;
		this.screen = "diff";
		this.repaint();
	}

	private move(delta: number): void {
		if (this.screen === "files") {
			const next = Math.max(0, Math.min(this.groups.length - 1, this.fileIndex + delta));
			if (next !== this.fileIndex) {
				this.fileIndex = next;
				this.repaint();
			}
			return;
		}
		if (this.screen === "comments") {
			const total = this.snapshot?.comments.length ?? 0;
			const next = Math.max(0, Math.min(total - 1, this.commentIndex + delta));
			if (next !== this.commentIndex) {
				this.commentIndex = next;
				this.repaint();
			}
			return;
		}
		const from = Math.max(0, Math.min(this.rows.length - 1, this.cursor + delta));
		const target = this.nextLine(from, delta < 0 ? -1 : 1);
		if (target === undefined || target === this.cursor) return;
		this.cursor = target;
		this.ensureVisible();
		this.repaint();
	}

	/** Keep `scroll` (a logical row) such that the cursor is rendered. */
	private ensureVisible(): void {
		if (this.cursor < this.scroll) this.scroll = this.cursor;
		else if (this.cursor >= this.scroll + Math.max(1, this.bodyRows - 1)) {
			this.scroll = Math.max(0, this.cursor - Math.max(1, this.bodyRows - 1));
		}
	}

	private jumpTo(comment: ReviewComment & { stale: boolean }): void {
		if (comment.stale) {
			this.notice = "这条评论的原始 diff 已不在当前分支上。";
			this.repaint();
			return;
		}
		const name: SourceName = comment.callId.startsWith("git:") ? "git" : "session";
		if (this.sourceName !== name) {
			this.sourceName = name;
			this.rebuild(true);
		}
		const index = this.groups.findIndex((group) => group.path === comment.path);
		const changeIndex = this.groups[index]?.changes.findIndex((change) => change.callId === comment.callId) ?? -1;
		if (index < 0 || changeIndex < 0) {
			this.notice = "找不到这条评论对应的改动。";
			this.repaint();
			return;
		}
		this.fileIndex = index;
		this.rows = [];
		this.loadRows();
		const row = this.rows.findIndex((entry) => entry.kind === "line" &&
			entry.changeIndex === changeIndex && entry.hunkIndex === comment.hunkIndex && entry.rowIndex === comment.startRow);
		if (row < 0) {
			this.notice = "这条评论的行号已不在 diff 中。";
			this.repaint();
			return;
		}
		this.cursor = row;
		this.anchor = -1;
		this.screen = "diff";
		this.scroll = Math.max(0, row - 1);
		this.notice = `已定位到 ${comment.path}:${comment.startLine}`;
		this.repaint();
	}

	// --- comment composer ---------------------------------------------------

	private describeRange(row: Extract<Row, { kind: "line" }>, startRow: number, endRow: number): { side: "new" | "old"; startLine: number; endLine: number; quote: string } | undefined {
		const change = this.group()?.changes[row.changeIndex];
		const hunk = change?.hunks[row.hunkIndex];
		if (!hunk) return undefined;
		const picked = hunk.lines.slice(startRow, endRow + 1);
		if (!picked.length) return undefined;
		const newNumbers = picked.map((line) => line.newNo).filter((no): no is number => no !== null);
		const oldNumbers = picked.map((line) => line.oldNo).filter((no): no is number => no !== null);
		const useNew = newNumbers.length > 0;
		const values = useNew ? newNumbers : oldNumbers;
		return {
			side: useNew ? "new" : "old",
			startLine: values[0] ?? 0,
			endLine: values[values.length - 1] ?? 0,
			quote: picked.map((line) => `${line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}${line.text}`).join("\n"),
		};
	}

	private createEditor(initialText?: string): Editor {
		const editor = new Editor(this.context.tui, {
			borderColor: (text) => this.context.theme.fg("border", text),
			selectList: getSelectListTheme(),
		}, { paddingX: 1 });
		if (initialText !== undefined) editor.setText(initialText);
		editor.focused = true;
		editor.onSubmit = (text) => this.saveComposer(text);
		return editor;
	}

	private confirmLine(): void {
		const row = this.rows[this.cursor];
		const group = this.group();
		if (!row || row.kind !== "line" || !group) return;
		if (this.anchor < 0) {
			this.anchor = this.cursor;
			this.notice = `已标记第 ${row.line.newNo ?? row.line.oldNo ?? "?"} 行，移动到终点后按 Enter 添加评论。`;
			this.repaint();
			return;
		}
		const anchorRow = this.rows[this.anchor];
		if (!anchorRow || anchorRow.kind !== "line" || anchorRow.changeIndex !== row.changeIndex || anchorRow.hunkIndex !== row.hunkIndex) {
			this.anchor = this.cursor;
			this.notice = "评论范围不能跨 hunk；已重新标记起点。";
			this.repaint();
			return;
		}
		const startRow = Math.min(anchorRow.rowIndex, row.rowIndex);
		const endRow = Math.max(anchorRow.rowIndex, row.rowIndex);
		const info = this.describeRange(row, startRow, endRow);
		const change = group.changes[row.changeIndex];
		if (!info || !change) return;
		this.composer = {
			editor: this.createEditor(),
			callId: change.callId,
			path: group.path,
			hunkIndex: row.hunkIndex,
			startRow,
			endRow,
			...info,
		};
		this.notice = undefined;
		this.repaint();
	}

	private editComment(comment: ReviewComment & { stale: boolean }): void {
		if (comment.stale) {
			this.notice = "已失效的评论无法编辑，可直接删除。";
			this.repaint();
			return;
		}
		this.anchor = -1;
		this.composer = {
			editor: this.createEditor(comment.text),
			editId: comment.id,
			callId: comment.callId,
			path: comment.path,
			hunkIndex: comment.hunkIndex,
			startRow: comment.startRow,
			endRow: comment.endRow,
			startLine: comment.startLine,
			endLine: comment.endLine,
			side: comment.side,
			quote: comment.quote,
		};
		this.notice = undefined;
		this.repaint();
	}

	private editSelectedComment(): void {
		const comment = this.snapshot?.comments[this.commentIndex];
		if (!comment) return;
		this.editComment(comment);
	}

	private saveComposer(text: string): void {
		const composer = this.composer;
		if (!composer) return;
		const body = text.trim();
		if (!body) {
			this.notice = "评论内容为空。";
			this.repaint();
			return;
		}
		const range = `${composer.path}:${composer.startLine}${composer.endLine === composer.startLine ? "" : `-${composer.endLine}`}`;
		try {
			if (composer.editId) {
				this.source.editDraft(composer.editId, body);
				this.notice = `已更新评论 ${range}`;
			} else {
				const comment: ReviewComment = {
					id: randomUUID(),
					path: composer.path,
					callId: composer.callId,
					hunkIndex: composer.hunkIndex,
					startRow: composer.startRow,
					endRow: composer.endRow,
					side: composer.side,
					startLine: composer.startLine,
					endLine: composer.endLine,
					quote: composer.quote,
					text: body,
				};
				this.source.addDraft(comment);
				this.notice = `已添加评论 ${range}`;
			}
			this.closeComposer();
		} catch (error) {
			this.notice = errorText(error);
		}
		this.repaint();
	}

	private closeComposer(): void {
		if (!this.composer) return;
		this.composer.editor.focused = false;
		this.composer = undefined;
		this.anchor = -1;
	}

	// --- actions ------------------------------------------------------------

	private send(): void {
		const ids = (this.snapshot?.comments ?? []).filter((comment) => !comment.stale).map((comment) => comment.id);
		if (!ids.length) {
			this.notice = "没有可发送的评论。";
			this.repaint();
			return;
		}
		if (!this.source.isIdle()) {
			this.notice = "Pi 正在运行，空闲后再发送。";
			this.repaint();
			return;
		}
		this.sending = true;
		this.notice = "正在发送…";
		this.repaint();
		void this.source.send(ids).then((result) => {
			this.sending = false;
			this.notice = result.ok ? `已发送 ${ids.length} 条评论给 pi。` : result.error;
			this.repaint();
		}, (error: unknown) => {
			this.sending = false;
			this.notice = errorText(error);
			this.repaint();
		});
	}

	private removeComment(comment: ReviewComment): void {
		try {
			if (this.composer?.editId === comment.id) this.closeComposer();
			this.source.removeDrafts([comment.id]);
			this.notice = `已删除 ${comment.path}:${comment.startLine}${comment.endLine === comment.startLine ? "" : `-${comment.endLine}`}`;
		} catch (error) {
			this.notice = errorText(error);
		}
		this.repaint();
	}

	private removeSelectedComment(): void {
		const comment = this.snapshot?.comments[this.commentIndex];
		if (!comment) return;
		this.removeComment(comment);
	}

	private clearComments(): void {
		const ids = (this.snapshot?.comments ?? []).map((comment) => comment.id);
		if (!ids.length) return;
		try {
			this.closeComposer();
			this.source.removeDrafts(ids);
			this.notice = "已清空评论。";
		} catch (error) {
			this.notice = errorText(error);
		}
		this.repaint();
	}

	private back(): void {
		if (this.composer) {
			const editing = Boolean(this.composer.editId);
			this.closeComposer();
			this.notice = editing ? "已取消编辑。" : "已取消评论。";
			this.repaint();
			return;
		}
		if (this.screen === "diff") {
			if (this.anchor >= 0) {
				this.anchor = -1;
				this.notice = undefined;
			} else {
				this.screen = "files";
			}
			this.repaint();
			return;
		}
		if (this.screen === "comments") {
			this.screen = "files";
			this.repaint();
			return;
		}
		this.context.focusEditor();
	}

	// --- rendering ----------------------------------------------------------

	private repaint(): void {
		if (this.disposed || this.paintTimer) return;
		this.paintTimer = setTimeout(() => {
			this.paintTimer = undefined;
			if (!this.disposed) this.context.requestRender();
		}, 24);
	}

	private toolbar(row: number, title: string, items: Button[]): string {
		const spans: Span[] = [];
		let line = title;
		let column = visibleWidth(title);
		for (const { label, run } of items) {
			const text = `[${label}]`;
			const cells = visibleWidth(text);
			if (column + cells + (column ? 1 : 0) > this.width) break;
			if (column) {
				line += " ";
				column += 1;
			}
			line += this.context.theme.fg("accent", text);
			spans.push({ from: column, to: column + cells, run });
			column += cells;
		}
		this.buttons.set(row, spans);
		return line;
	}

	render(width: number): string[] {
		this.width = width;
		this.buttons.clear();
		this.refresh();
		const total = Math.max(3, this.rowsAvailable);
		const theme = this.context.theme;
		const output: string[] = [];
		const composerLines = this.composer ? this.composerLines(width, total) : [];
		output.push(this.toolbar(output.length, "", this.toolbarFor()));
		output.push(theme.fg("muted", ` ${this.titleText()}`));
		this.bodyTop = output.length;
		this.bodyRows = Math.max(1, total - this.bodyTop - composerLines.length - 1);
		this.renderBody();
		for (let index = 0; index < this.bodyRows; index++) output.push(this.bodyLines[index] ?? "");
		output.push(...composerLines);
		output.push(theme.fg("dim", ` ${this.footerText()}`));
		return output.slice(0, total).map((line) => truncateToWidth(line, width));
	}

	private titleText(): string {
		const git = this.snapshot?.git;
		const label = this.sourceName === "git"
			? `Git${git?.available ? ` · ${git.branch ?? "HEAD"}` : " · 不可用"}`
			: "会话变更";
		const group = this.group();
		if (this.screen === "diff" && group) return `${label} · ${group.path} +${group.added} -${group.removed}`;
		if (this.screen === "comments") return `${label} · 评论 ${this.commentCount()}`;
		const added = this.groups.reduce((sum, item) => sum + item.added, 0);
		const removed = this.groups.reduce((sum, item) => sum + item.removed, 0);
		return `${label} · ${this.groups.length} 文件 +${added} -${removed}`;
	}

	private footerText(): string {
		if (this.notice) return this.notice;
		if (this.composer) return "Enter 保存 · Esc 取消 · Ctrl+J 换行";
		if (this.screen === "files") return this.groups.length ? "Enter 打开 · ↑↓ 选择 · Esc 回到输入框" : "没有改动";
		if (this.screen === "comments") return "Enter 定位 · ↑↓ 选择 · Esc 返回";
		return this.anchor >= 0 ? "Enter 添加评论 · Esc 取消范围" : "Enter 标记评论 · Esc 返回文件";
	}

	private toolbarFor(): Button[] {
		const items: Button[] = [];
		if (this.screen === "diff") items.push({ label: "返回", run: () => this.back() });
		if (this.screen === "comments") {
			items.push({ label: "返回", run: () => this.back() });
			items.push({ label: this.sending ? "发送中" : "发送", run: () => this.send() });
			items.push({ label: "编辑", run: () => this.editSelectedComment() });
			items.push({ label: "删除", run: () => this.removeSelectedComment() });
			items.push({ label: "清空", run: () => this.clearComments() });
		} else {
			items.push({ label: `评论 ${this.commentCount()}`, run: () => { this.closeComposer(); this.screen = "comments"; this.commentIndex = 0; this.repaint(); } });
			items.push({
				label: this.sourceName === "git" ? "会话" : "Git",
				run: () => this.setSource(this.sourceName === "git" ? "session" : "git"),
			});
		}
		items.push({ label: "刷新", run: () => {
			void this.source.refreshGit(true).then(() => this.repaint(), () => this.repaint());
		} });
		return items;
	}

	private renderBody(): void {
		this.starts = [];
		this.heights = [];
		if (this.screen === "files") this.renderFiles();
		else if (this.screen === "comments") this.renderComments();
		else this.renderDiff();
	}

	private renderFiles(): void {
		const theme = this.context.theme;
		const lines: string[] = [];
		const first = Math.max(0, Math.min(this.fileIndex, Math.max(0, this.groups.length - this.bodyRows)));
		for (let index = first; index < this.groups.length && lines.length < this.bodyRows; index++) {
			const group = this.groups[index];
			if (!group) continue;
			this.starts[index] = lines.length;
			this.heights[index] = 1;
			const name = group.path.split("/").pop() ?? group.path;
			const dir = group.path.slice(0, group.path.length - name.length);
			const badges = `${theme.fg("success", `+${group.added}`)} ${theme.fg("error", `-${group.removed}`)}` +
				(group.comments ? ` ${theme.fg("accent", `●${group.comments}`)}` : "") +
				(group.incomplete ? ` ${theme.fg("warning", "?")}` : "");
			const available = Math.max(8, this.width - 4 - visibleWidth(badges));
			const label = truncateToWidth(`${theme.fg("dim", dir)}${name}`, available);
			const gap = " ".repeat(Math.max(1, available - visibleWidth(label) + 1));
			const text = truncateToWidth(` ${label}${gap}${badges}`, this.width);
			lines.push(index === this.fileIndex ? theme.bg("selectedBg", text) : text);
		}
		if (!this.groups.length) {
			lines.push(theme.fg("muted", this.sourceName === "git" ? " Git 工作区没有改动。" : " 本会话还没有改动。"));
		}
		this.bodyLines = lines;
	}

	private renderComments(): void {
		const theme = this.context.theme;
		const comments = this.snapshot?.comments ?? [];
		const lines: string[] = [];
		if (!comments.length) {
			this.bodyLines = [theme.fg("muted", " 还没有评论。")];
			return;
		}
		const textWidth = Math.max(4, this.width - 3);
		const heights = comments.map((comment) => 1 + wrapText(comment.text.replace(/\n/g, " "), textWidth).length);
		let first = 0;
		while (first < this.commentIndex) {
			const used = heights.slice(first, this.commentIndex + 1).reduce((sum, value) => sum + value, 0);
			if (used <= this.bodyRows) break;
			first++;
		}
		for (let index = first; index < comments.length && lines.length < this.bodyRows; index++) {
			const comment = comments[index];
			if (!comment) continue;
			this.starts[index] = lines.length;
			const location = `${comment.path}:${comment.startLine}${comment.endLine === comment.startLine ? "" : `-${comment.endLine}`}`;
			const stale = comment.stale ? theme.fg("warning", " · 已失效") : "";
			lines.push(this.paint(index === this.commentIndex, ` ${theme.fg("muted", location)}${stale}`));
			for (const text of wrapText(comment.text.replace(/\n/g, " "), textWidth)) {
				lines.push(this.paint(index === this.commentIndex, `   ${text}`));
			}
			this.heights[index] = lines.length - (this.starts[index] ?? 0);
		}
		this.bodyLines = lines;
	}

	private diffColors(): { addBg: Color; addWordBg: Color; delBg: Color; delWordBg: Color } {
		const theme = this.context.theme;
		const isLight = theme.appearance === "light";
		const baseBg = isLight
			? rgbColor(248, 248, 250)
			: mixColors(theme.colors.selectedBg, rgbColor(0, 0, 0), 0.35, "srgb");
		const lineRatio = isLight ? 0.14 : 0.16;
		const wordRatio = isLight ? 0.34 : 0.36;
		return {
			addBg: mixColors(baseBg, theme.colors.toolDiffAdded, lineRatio, "srgb"),
			addWordBg: mixColors(baseBg, theme.colors.toolDiffAdded, wordRatio, "srgb"),
			delBg: mixColors(baseBg, theme.colors.toolDiffRemoved, lineRatio, "srgb"),
			delWordBg: mixColors(baseBg, theme.colors.toolDiffRemoved, wordRatio, "srgb"),
		};
	}

	private renderCommentCard(
		comment: ReviewComment & { stale: boolean },
		commentNumber: number,
		isLast: boolean,
	): { lines: string[]; topSpans: Span[] } {
		const theme = this.context.theme;
		const borderColor: ThemeColor = comment.stale ? "warning" : "borderAccent";
		const titleColor: ThemeColor = comment.stale ? "warning" : "accent";
		const bodyColor: ThemeColor = comment.stale ? "warning" : "text";
		const useConnector = this.width >= 20;
		const cardLeft = useConnector ? 4 : 0;
		const cardWidth = Math.max(8, this.width - cardLeft - (useConnector ? 1 : 0));
		const innerWidth = Math.max(4, cardWidth - 4);
		const topPrefix = useConnector ? theme.fg(borderColor, isLast ? "└─▶ " : "├─▶ ") : "";
		const sidePrefix = useConnector ? (isLast ? "    " : `${theme.fg(borderColor, "│")}   `) : "";

		const lineLabel = comment.startLine === comment.endLine
			? `L${comment.startLine}`
			: `L${comment.startLine}-${comment.endLine}`;
		const rawTitle = `评论 #${commentNumber} · ${lineLabel}${comment.stale ? " · 已失效" : ""}`;

		const actions: Button[] = [];
		if (!comment.stale) actions.push({ label: "编辑", run: () => this.editComment(comment) });
		actions.push({ label: "删除", run: () => this.removeComment(comment) });
		const actionsWidth = actions.reduce((sum, item, idx) => sum + visibleWidth(`[${item.label}]`) + (idx ? 1 : 0), 0);
		const maxTitleWithActions = cardWidth - 9 - actionsWidth;

		const cardLines: string[] = [];
		const topSpans: Span[] = [];
		if (maxTitleWithActions >= 6) {
			const title = truncateToWidth(rawTitle, maxTitleWithActions);
			const titleWidth = visibleWidth(title);
			const fill = Math.max(1, cardWidth - 8 - titleWidth - actionsWidth);
			let column = cardLeft + 3 + titleWidth + 1 + fill + 1;
			const renderedActions: string[] = [];
			for (const { label, run } of actions) {
				const text = `[${label}]`;
				const cells = visibleWidth(text);
				renderedActions.push(theme.fg("accent", text));
				topSpans.push({ from: column, to: column + cells, run });
				column += cells + 1;
			}
			cardLines.push(
				`${topPrefix}${theme.fg(borderColor, "╭─ ")}${theme.style(title, { fg: titleColor, bold: true })}` +
				`${theme.fg(borderColor, ` ${"─".repeat(fill)} `)}${renderedActions.join(" ")}${theme.fg(borderColor, " ─╮")}`,
			);
		} else {
			const title = truncateToWidth(rawTitle, Math.max(1, cardWidth - 6));
			const fill = Math.max(1, cardWidth - 5 - visibleWidth(title));
			cardLines.push(
				`${topPrefix}${theme.fg(borderColor, "╭─ ")}${theme.style(title, { fg: titleColor, bold: true })}${theme.fg(borderColor, ` ${"─".repeat(fill)}╮`)}`,
			);
		}

		for (const chunk of wrapParagraphs(comment.text, innerWidth)) {
			const pad = " ".repeat(Math.max(0, innerWidth - visibleWidth(chunk)));
			cardLines.push(
				`${sidePrefix}${theme.fg(borderColor, "│")} ${theme.fg(bodyColor, chunk)}${pad} ${theme.fg(borderColor, "│")}`,
			);
		}
		cardLines.push(`${sidePrefix}${theme.fg(borderColor, `╰${"─".repeat(Math.max(0, cardWidth - 2))}╯`)}`);
		return { lines: cardLines, topSpans };
	}

	private renderDiff(): void {
		const theme = this.context.theme;
		const group = this.group();
		const lines: string[] = [];
		if (!group) {
			this.bodyLines = [theme.fg("muted", " 没有可显示的改动。")];
			return;
		}
		if (!this.rows.length) {
			const unavailable = group.changes[0]?.unavailable;
			const message = unavailable === "binary" ? "二进制文件已改动。"
				: unavailable === "limit" ? "diff 不可用：超过大小或计算限制。"
					: "没有可显示的改动。";
			this.bodyLines = [theme.fg("muted", ` ${message}`)];
			return;
		}
		const digits = this.lineDigits();
		const prefixWidth = digits + 4;
		const contentWidth = Math.max(1, this.width - prefixWidth);
		const palette = this.diffColors();
		const allComments = this.snapshot?.comments ?? [];
		const commentIndexById = new Map(allComments.map((comment, idx) => [comment.id, idx + 1]));
		const selection = this.anchor >= 0
			? { from: Math.min(this.anchor, this.cursor), to: Math.max(this.anchor, this.cursor) }
			: undefined;
		const start = Math.max(0, Math.min(this.scroll, Math.max(0, this.rows.length - 1)));
		let screenRow = 0;
		for (let index = start; index < this.rows.length && screenRow < this.bodyRows; index++) {
			const row = this.rows[index];
			if (!row) continue;
			this.starts[index] = screenRow;
			const rowLines: string[] = [];
			const cardSpans = new Map<number, Span[]>();
			if (row.kind === "hunk") {
				const change = group.changes[row.changeIndex];
				if (row.hunkIndex === 0) {
					if (group.changes.length > 1) {
						rowLines.push(theme.fg("dim", ` 改动 ${row.changeIndex + 1}/${group.changes.length} · ${change?.tool ?? ""}`));
					}
					if (change?.unavailable === "baseline") rowLines.push(theme.fg("muted", " 原始内容不可用；行数不含这次写入。"));
					if (change?.unavailable === "limit") rowLines.push(theme.fg("muted", " diff 不可用：超过大小或计算限制。"));
					if (change?.unavailable === "binary") rowLines.push(theme.fg("muted", " 二进制文件已改动。"));
				}
				const header = replaceControlCharacters(row.header);
				rowLines.push(theme.fg("dim", `── ${truncateToWidth(header, Math.max(4, this.width - 4))} `));
			} else {
				const number = row.line.newNo ?? row.line.oldNo;
				const sign = row.line.kind === "add" ? "+" : row.line.kind === "del" ? "-" : " ";
				const endingComments = this.commentsAt(row).filter((comment) => comment.endRow === row.rowIndex);
				const gutter = this.gutterState(row, index === this.cursor, endingComments.length > 0);
				const selected = Boolean(selection && index >= selection.from && index <= selection.to);
				const textColor: ThemeColor = row.line.kind === "add"
					? "toolDiffAdded"
					: row.line.kind === "del"
						? "toolDiffRemoved"
						: "text";
				const rowBg: Color | undefined = selected
					? theme.colors.selectedBg
					: row.line.kind === "add"
						? palette.addBg
						: row.line.kind === "del"
							? palette.delBg
							: undefined;
				const wordBg: Color | undefined = selected
					? undefined
					: row.line.kind === "add"
						? palette.addWordBg
						: row.line.kind === "del"
							? palette.delWordBg
							: undefined;
				const segments = this.inlineDiffs.get(index) ?? [{ text: normalizeDiffText(row.line.text), changed: false }];
				const wrapped = wrapSegments(segments, contentWidth);
				const numText = `${String(number ?? "").padStart(digits)} `;
				const signText = `${sign} `;
				const contSpaces = " ".repeat(prefixWidth - 1);
				for (const [offset, lineSegments] of wrapped.entries()) {
					let rendered = offset === 0
						? theme.style(gutter.mark, { fg: gutter.color, bg: rowBg }) +
							theme.style(numText, { fg: "dim", bg: rowBg }) +
							theme.style(signText, { fg: row.line.kind === "ctx" ? "dim" : textColor, bg: rowBg })
						: theme.style(gutter.continueBar ? "│" : " ", { fg: gutter.continueBar ? gutter.color : "dim", bg: rowBg }) +
							theme.style(contSpaces, { bg: rowBg });
					let used = prefixWidth;
					for (const seg of lineSegments) {
						rendered += seg.changed && wordBg
							? theme.style(seg.text, { fg: "text", bg: wordBg, bold: true })
							: theme.style(seg.text, { fg: textColor, bg: rowBg });
						used += visibleWidth(seg.text);
					}
					if (rowBg && used < this.width) {
						rendered += theme.style(" ".repeat(this.width - used), { bg: rowBg });
					}
					rowLines.push(rendered);
				}
				if (row.line.noNewline) {
					const lead = gutter.continueBar ? `${theme.fg(gutter.color, "│")}${contSpaces}` : " ".repeat(prefixWidth);
					rowLines.push(`${lead}${theme.fg("dim", "\\ No newline at end of file")}`);
				}
				// Echo saved comments under the last line of their range as rounded cards,
				// so each review note stands apart from code and Markdown content.
				endingComments.forEach((comment, commentOffset) => {
					const numberLabel = commentIndexById.get(comment.id) ?? (commentOffset + 1);
					const card = this.renderCommentCard(comment, numberLabel, commentOffset === endingComments.length - 1);
					if (card.topSpans.length) cardSpans.set(rowLines.length, card.topSpans);
					rowLines.push(...card.lines);
				});
			}
			this.heights[index] = rowLines.length;
			for (const [offset, line] of rowLines.entries()) {
				if (screenRow >= this.bodyRows) break;
				const spans = cardSpans.get(offset);
				if (spans) this.buttons.set(this.bodyTop + screenRow, spans);
				lines.push(truncateToWidth(line, this.width));
				screenRow++;
			}
		}
		const last = group.changes[group.changes.length - 1];
		if (last?.truncated) lines.push(theme.fg("warning", " diff 已截断"));
		this.bodyLines = lines;
	}

	private lineDigits(): number {
		let max = 0;
		for (const row of this.rows) {
			if (row.kind !== "line") continue;
			max = Math.max(max, row.line.newNo ?? 0, row.line.oldNo ?? 0);
		}
		return Math.max(2, String(max).length);
	}

	private composerLines(width: number, total: number): string[] {
		const composer = this.composer;
		if (!composer) return [];
		const theme = this.context.theme;
		const location = `${composer.editId ? "编辑 " : ""}${composer.path}:${composer.startLine}${composer.endLine === composer.startLine ? "" : `-${composer.endLine}`}`;
		const room = Math.max(3, total - 5);
		const editorLines = composer.editor.render(width).slice(0, room);
		return [theme.fg("muted", ` ${truncateToWidth(location, Math.max(4, width - 2))}`), ...editorLines];
	}

	private paint(selected: boolean, text: string): string {
		const line = truncateToWidth(text, this.width);
		return selected ? this.context.theme.bg("selectedBg", line) : line;
	}

	// --- input --------------------------------------------------------------

	wantsKeys(): boolean {
		return this.composer !== undefined;
	}

	handleInput(data: string): void {
		const keys = this.context.keys;
		if (this.composer) {
			if (keys.matches(data, "tui.select.cancel")) {
				const editing = Boolean(this.composer.editId);
				this.closeComposer();
				this.notice = editing ? "已取消编辑。" : "已取消评论。";
				this.repaint();
				return;
			}
			this.composer.editor.handleInput(data);
			this.repaint();
			return;
		}
		const step = keys.matches(data, "tui.select.up") ? -1
			: keys.matches(data, "tui.select.down") ? 1
				: keys.matches(data, "tui.select.pageUp") ? -this.bodyRows
					: keys.matches(data, "tui.select.pageDown") ? this.bodyRows : 0;
		if (step) {
			this.notice = undefined;
			this.move(step);
			return;
		}
		if (keys.matches(data, "tui.select.confirm")) {
			if (this.screen === "files") this.openFile(this.fileIndex);
			else if (this.screen === "comments") {
				const comment = this.snapshot?.comments[this.commentIndex];
				if (comment) this.jumpTo(comment);
			} else this.confirmLine();
			return;
		}
		if (keys.matches(data, "tui.select.cancel")) {
			this.back();
			return;
		}
		if (this.screen === "diff" && keys.matches(data, "tui.editor.cursorLeft")) {
			this.openFile(Math.max(0, this.fileIndex - 1));
			return;
		}
		if (this.screen === "diff" && keys.matches(data, "tui.editor.cursorRight")) {
			this.openFile(Math.min(this.groups.length - 1, this.fileIndex + 1));
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") {
			if (this.screen !== "diff") return { handled: true, render: false };
			const delta = Math.sign(event.wheelDelta ?? 0);
			const target = Math.max(0, Math.min(Math.max(0, this.rows.length - 1), this.scroll + delta * 3));
			if (target !== this.scroll) {
				this.scroll = target;
				this.repaint();
			}
			return { handled: true, render: false };
		}
		if (event.button !== "left") return event.type === "press" ? { handled: true, render: false } : undefined;
		if (event.type === "press") return { handled: true, focus: true };
		if (event.type !== "click") return undefined;
		const action = this.buttons.get(event.y)?.find(({ from, to }) => event.x >= from && event.x < to);
		if (action) {
			action.run();
			return { handled: true };
		}
		const screenRow = event.y - this.bodyTop;
		if (screenRow < 0 || screenRow >= this.bodyRows) return undefined;
		if (this.screen === "files") {
			const index = this.visibleFileAt(screenRow);
			if (index !== undefined) this.openFile(index);
			return { handled: true };
		}
		if (this.screen === "comments") {
			const index = this.visibleCommentAt(screenRow);
			if (index !== undefined) {
				this.commentIndex = index;
				const comment = this.snapshot?.comments[index];
				if (comment) this.jumpTo(comment);
			}
			return { handled: true };
		}
		const target = this.logicalRowAt(screenRow);
		if (target === undefined || this.rows[target]?.kind !== "line") return { handled: true };
		if (event.shift && this.anchor < 0) this.anchor = this.cursor;
		this.cursor = target;
		if (event.shift) this.confirmLine();
		this.repaint();
		return { handled: true };
	}

	private visibleFileAt(screenRow: number): number | undefined {
		const first = Math.max(0, Math.min(this.fileIndex, Math.max(0, this.groups.length - this.bodyRows)));
		return first + screenRow < this.groups.length ? first + screenRow : undefined;
	}

	private visibleCommentAt(screenRow: number): number | undefined {
		for (let index = 0; index < this.starts.length; index++) {
			const start = this.starts[index] ?? 0;
			const height = this.heights[index] ?? 1;
			if (screenRow >= start && screenRow < start + height) return index;
		}
		return undefined;
	}

	private logicalRowAt(screenRow: number): number | undefined {
		for (let index = 0; index < this.starts.length; index++) {
			const start = this.starts[index] ?? 0;
			const height = this.heights[index] ?? 1;
			if (screenRow >= start && screenRow < start + height) return index;
		}
		return undefined;
	}
}
