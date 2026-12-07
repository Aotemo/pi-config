/**
 * Diff helpers: parse unified patches produced by the edit tool and build
 * unified hunks for full-file writes.
 */

import { createPatch, OMIT_HEADERS } from "diff";

export type LineKind = "ctx" | "add" | "del";

export interface DiffLine {
	kind: LineKind;
	oldNo: number | null;
	newNo: number | null;
	text: string;
	noNewline?: boolean;
}

export interface Hunk {
	header: string;
	lines: DiffLine[];
}

export interface DiffSummary {
	hunks: Hunk[];
	added: number;
	removed: number;
	truncated: boolean;
	unavailable?: "baseline" | "limit" | "binary";
}

interface ParsedPatch extends DiffSummary {
	path: string | null;
}

export const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_LINES_PER_CHANGE = 3000;
const MAX_DIFF_MS = 150;

function stripPrefix(path: string): string {
	const cleaned = path.replace(/\t.*$/, "").trim();
	if (cleaned === "/dev/null") return cleaned;
	return cleaned.replace(/^[ab]\//, "");
}

/** Parse a standard unified patch (as produced by the edit tool). */
export function parseUnifiedPatch(patch: string): ParsedPatch {
	const result: ParsedPatch = {
		path: null,
		hunks: [],
		added: 0,
		removed: 0,
		truncated: false,
	};

	let hunk: Hunk | null = null;
	let oldNo = 0;
	let newNo = 0;
	let remainingOld = 0;
	let remainingNew = 0;
	let lineCount = 0;
	let lastLine: DiffLine | undefined;

	for (const raw of patch.split("\n")) {
		if (raw === "\\ No newline at end of file") {
			if (lastLine) lastLine.noNewline = true;
			continue;
		}
		lastLine = undefined;
		const inHunk = hunk !== null && (remainingOld > 0 || remainingNew > 0);

		if (!inHunk) {
			if (raw.startsWith("+++ ")) {
				const path = stripPrefix(raw.slice(4));
				if (path && path !== "/dev/null") result.path = path;
				continue;
			}
			if (raw.startsWith("--- ")) continue;
		}

		const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
		if (hunkHeader && !inHunk) {
			oldNo = Number(hunkHeader[1]);
			remainingOld = hunkHeader[2] === undefined ? 1 : Number(hunkHeader[2]);
			newNo = Number(hunkHeader[3]);
			remainingNew = hunkHeader[4] === undefined ? 1 : Number(hunkHeader[4]);
			if (lineCount < MAX_LINES_PER_CHANGE) {
				hunk = { header: raw, lines: [] };
				result.hunks.push(hunk);
			} else {
				hunk = { header: raw, lines: [] };
				result.truncated = true;
			}
			continue;
		}
		if (!inHunk || !hunk) continue;

		const marker = raw[0];
		if (marker !== "+" && marker !== "-" && marker !== " ") continue;

		if (marker === "+") {
			result.added++;
			if (remainingNew > 0) remainingNew--;
		} else if (marker === "-") {
			result.removed++;
			if (remainingOld > 0) remainingOld--;
		} else {
			if (remainingOld > 0) remainingOld--;
			if (remainingNew > 0) remainingNew--;
		}

		if (lineCount >= MAX_LINES_PER_CHANGE) {
			result.truncated = true;
			continue;
		}
		lineCount++;

		lastLine = {
			kind: marker === "+" ? "add" : marker === "-" ? "del" : "ctx",
			oldNo: marker === "+" ? null : oldNo++,
			newNo: marker === "-" ? null : newNo++,
			text: raw.slice(1),
		};
		hunk.lines.push(lastLine);
	}

	return result;
}

/** A missing file is `null`; `undefined` means there is no reliable baseline. */
export function hunksForWrite(before: string | null | undefined, after: string): DiffSummary {
	const unavailable: DiffSummary = { hunks: [], added: 0, removed: 0, truncated: false, unavailable: "limit" };
	if (Buffer.byteLength(after) > MAX_WRITE_BYTES) return unavailable;

	if (before === undefined) {
		const splitLimit = MAX_LINES_PER_CHANGE + 2;
		const preview = after.split(/\r?\n/, splitLimit);
		if (preview.length < splitLimit && preview.at(-1) === "") preview.pop();
		const lines: DiffLine[] = preview.slice(0, MAX_LINES_PER_CHANGE).map((text, index) => ({
			kind: "ctx",
			oldNo: null,
			newNo: index + 1,
			text,
			noNewline: index === preview.length - 1 && !after.endsWith("\n"),
		}));
		return {
			...unavailable,
			unavailable: "baseline",
			hunks: lines.length ? [{ header: "Written content (original unavailable)", lines }] : [],
			truncated: preview.length > MAX_LINES_PER_CHANGE,
		};
	}

	const patch = createPatch("", before ?? "", after, undefined, undefined, {
		context: 3,
		headerOptions: OMIT_HEADERS,
		timeout: MAX_DIFF_MS,
	});
	if (patch === undefined) return unavailable;
	const { hunks, added, removed, truncated } = parseUnifiedPatch(patch);
	return { hunks, added, removed, truncated };
}
