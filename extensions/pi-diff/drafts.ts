import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DraftUpdate, ReviewComment } from "./types.ts";

export const MAX_DRAFT_BYTES = 512 * 1024;

export function isReviewComment(value: unknown): value is ReviewComment {
	if (!value || typeof value !== "object") return false;
	const c = value as Partial<ReviewComment>;
	return (
		typeof c.id === "string" && c.id.length > 0 && c.id.length <= 64 &&
		typeof c.path === "string" && c.path.length > 0 &&
		typeof c.callId === "string" && c.callId.length > 0 &&
		typeof c.hunkIndex === "number" && Number.isSafeInteger(c.hunkIndex) && c.hunkIndex >= 0 &&
		typeof c.startRow === "number" && Number.isSafeInteger(c.startRow) && c.startRow >= 0 &&
		typeof c.endRow === "number" && Number.isSafeInteger(c.endRow) && c.endRow >= c.startRow &&
		(c.side === "old" || c.side === "new") &&
		typeof c.startLine === "number" && Number.isSafeInteger(c.startLine) && c.startLine > 0 &&
		typeof c.endLine === "number" && Number.isSafeInteger(c.endLine) && c.endLine >= c.startLine &&
		typeof c.quote === "string" && typeof c.text === "string" && c.text.trim().length > 0
	);
}

/** Drafts are session-scoped, not tied to the browser server's ephemeral port. */
export class ReviewDrafts {
	private saved: ReviewComment[] = [];

	constructor(private readonly file: string | undefined) {
		if (!file) return;
		let raw: string;
		try {
			raw = readFileSync(file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		const value: unknown = JSON.parse(raw);
		if (!Array.isArray(value) || !value.every(isReviewComment)) {
			throw new Error(`Invalid review drafts: ${file}`);
		}
		this.saved = value;
	}

	get comments(): readonly ReviewComment[] {
		return this.saved;
	}

	update(update: DraftUpdate): boolean {
		let next: ReviewComment[];
		if ("add" in update) {
			const comment = update.add;
			const existing = this.saved.find((saved) => saved.id === comment.id);
			if (existing) {
				if (JSON.stringify(existing) === JSON.stringify(comment)) return false;
				throw new Error("A previous version of this draft was already saved. Refresh and check the drafts before retrying.");
			}
			next = [...this.saved, comment];
		} else if ("edit" in update) {
			const text = update.edit.text.trim();
			if (!text) throw new Error("Review comment text cannot be empty");
			const existing = this.saved.find((saved) => saved.id === update.edit.id);
			if (!existing || existing.text === text) return false;
			next = this.saved.map((comment) => (comment.id === existing.id ? { ...comment, text } : comment));
		} else {
			const ids = new Set(update.remove);
			next = this.saved.filter((comment) => !ids.has(comment.id));
			if (next.length === this.saved.length) return false;
		}

		const body = JSON.stringify(next);
		if (Buffer.byteLength(body) > MAX_DRAFT_BYTES) throw new Error("Review drafts exceed 512 KiB");
		if (this.file) {
			mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
			const temp = `${this.file}.${randomUUID()}.tmp`;
			try {
				writeFileSync(temp, body, { mode: 0o600, flag: "wx" });
				renameSync(temp, this.file);
			} finally {
				rmSync(temp, { force: true });
			}
		}
		this.saved = next;
		return true;
	}
}
