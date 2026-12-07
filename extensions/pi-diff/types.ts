import type { DiffSummary } from "./diff.ts";

export interface Change extends DiffSummary {
	/** Tool call id (dedupe key) or `git:<path>` for working tree diffs. */
	callId: string;
	/** Path as reported by the tool (usually relative to cwd). */
	path: string;
	tool: "edit" | "write" | "git";
	/** True when the file did not exist before the write. */
	created?: boolean;
	/** True when the file was deleted in git. */
	deleted?: boolean;
	timestamp: number;
}

export interface GitInfo {
	available: boolean;
	branch: string | null;
	root: string | null;
}

export interface ReviewComment {
	id: string;
	path: string;
	/** Tool call id of the change this comment is anchored to. */
	callId: string;
	hunkIndex: number;
	startRow: number;
	endRow: number;
	/** New-file line number for add/context lines, old-file line for deleted lines. */
	side: "new" | "old";
	startLine: number;
	endLine: number;
	quote: string;
	text: string;
}

export type DraftUpdate =
	| { add: ReviewComment }
	| { edit: { id: string; text: string } }
	| { remove: string[] };
export type SendResult = { ok: true } | { ok: false; error: string };
