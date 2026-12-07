/**
 * Pi Diff
 *
 * Collects every edit/write the agent makes in this session and shows them as a
 * diff tab in the right pane. Comments added on a diff line are sent back to pi
 * as one user message so the agent can fix them.
 *
 * Commands:
 *   /pi-diff  open or close the diff tab
 */

import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	isEditToolResult,
	isWriteToolResult,
} from "@earendil-works/pi-coding-agent";
import { registerRightPaneTab, rightPane } from "pi-right-pane";
import { hunksForWrite, MAX_WRITE_BYTES, parseUnifiedPatch } from "./diff.ts";
import { ReviewDrafts } from "./drafts.ts";
import { collectGitDiff } from "./git.ts";
import { ReviewPane, type ReviewSnapshot, type ReviewSource } from "./pane.ts";
import type { Change, GitInfo, ReviewComment, SendResult } from "./types.ts";

const CHANGE_ENTRY = "pi-diff.changes";
const DELIVERY_TIMEOUT_MS = 15_000;
const GIT_CACHE_MS = 1_500;

type WriteSnapshot = { path: string; before: string | null | undefined };
type ChangeRecord = { rootCallId: string; changes: Change[] };

export default function (pi: ExtensionAPI) {
	const changes = new Map<string, Change>();
	const gitChanges = new Map<string, Change>();
	const writeSnapshots = new Map<string, WriteSnapshot>();
	const mutationPaths = new Map<string, string>();
	const nestedRoots = new Map<string, string>();
	const records = new Map<string, Change[]>();

	let version = 0;
	let busy = false;
	let sending = false;
	let shuttingDown = false;
	let drafts: ReviewDrafts | undefined;
	let currentCtx: ExtensionContext | undefined;
	let cachedSnapshot: ReviewSnapshot | undefined;
	let cachedKey = "";
	const listeners = new Set<() => void>();
	let sessionId = "";
	let sessionName: string | null = null;
	let cwd = process.cwd();
	let gitInfo: GitInfo = { available: false, branch: null, root: null };
	let gitHash = "";
	let gitUpdatedAt = 0;
	let gitInflight: Promise<void> | undefined;

	function toolPath(path: string): string {
		// Match the built-in tools' handling of home paths and pasted @paths.
		const input = path.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, "");
		if (input === "~") return homedir();
		if (input.startsWith("~/") || (sep === "\\" && input.startsWith("~\\"))) return resolve(homedir(), input.slice(2));
		if (input.startsWith("file://")) {
			try {
				return fileURLToPath(input);
			} catch {
				// Let the tool report invalid URLs; the review hook should not block it.
			}
		}
		return resolve(cwd, input);
	}

	function displayPath(path: string): string {
		if (!path) return "(unknown)";
		const absolute = toolPath(path);
		const rel = relative(cwd, absolute);
		const displayed = rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : absolute;
		return displayed.split(sep).join("/");
	}

	function bump(): void {
		version++;
		for (const listener of listeners) listener();
	}

	function addChange(change: Change): boolean {
		if (changes.has(change.callId)) return false;
		changes.set(change.callId, change);
		bump();
		return true;
	}

	function recordChange(change: Change, parentCallId: string | undefined): void {
		if (!addChange(change) || (change.tool === "edit" && !parentCallId)) return;
		const root = nestedRoots.get(change.callId) ?? change.callId;
		const bucket = records.get(root);
		if (bucket) bucket.push(change);
		else records.set(root, [change]);
	}

	async function refreshGit(force = false): Promise<void> {
		if (!force && Date.now() - gitUpdatedAt < GIT_CACHE_MS) return;
		if (gitInflight) {
			await gitInflight;
			return;
		}
		const targetCwd = cwd;
		gitInflight = (async () => {
			const result = await collectGitDiff(targetCwd);
			if (targetCwd !== cwd) return;
			gitUpdatedAt = Date.now();
			if (result.hash !== gitHash) {
				gitHash = result.hash;
				gitInfo = result.git;
				gitChanges.clear();
				for (const change of result.changes) gitChanges.set(change.callId, change);
				bump();
			}
		})().finally(() => {
			gitInflight = undefined;
		});
		await gitInflight;
	}

	function hasAnchor(comment: ReviewComment): boolean {
		const change = changes.get(comment.callId) ?? gitChanges.get(comment.callId);
		if (!change || change.path !== comment.path) return false;
		const lines = change.hunks[comment.hunkIndex]?.lines;
		if (!lines || comment.endRow >= lines.length) return false;
		const picked = lines.slice(comment.startRow, comment.endRow + 1);
		const numbers = picked.map((line) => comment.side === "new" ? line.newNo : line.oldNo).filter((no) => no !== null);
		if (numbers[0] !== comment.startLine || numbers.at(-1) !== comment.endLine) return false;
		return picked.map((line) => `${line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}${line.text}`).join("\n") === comment.quote;
	}

	function reviewSnapshot(): ReviewSnapshot {
		const key = `${version}:${busy}:${sessionName ?? ""}`;
		if (cachedSnapshot && cachedKey === key) return cachedSnapshot;
		cachedKey = key;
		cachedSnapshot = {
			version,
			busy,
			sessionName,
			cwd,
			changes: [...changes.values()],
			gitChanges: [...gitChanges.values()],
			git: gitInfo,
			comments: (drafts?.comments ?? []).map((comment) => ({ ...comment, stale: !hasAnchor(comment) })),
		};
		return cachedSnapshot;
	}

	async function snapshot(path: string): Promise<string | null | undefined> {
		try {
			const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return null;
				throw error;
			});
			if (!info) return null;
			if (!info.isFile() || info.size > MAX_WRITE_BYTES) return undefined;
			const text = await readFile(path, "utf8");
			return Buffer.byteLength(text) <= MAX_WRITE_BYTES ? text : undefined;
		} catch {
			return undefined;
		}
	}

	function backfill(ctx: ExtensionContext): void {
		const callInputs = new Map<string, Record<string, unknown>>();
		const recorded = new Map<string, Change[]>();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === CHANGE_ENTRY) {
				const data = entry.data as ChangeRecord | undefined;
				if (typeof data?.rootCallId === "string" && Array.isArray(data.changes)) {
					recorded.set(data.rootCallId, data.changes);
				}
			}
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (message.role === "assistant") {
				for (const block of message.content) {
					if (block.type === "toolCall") {
						callInputs.set(block.id, block.arguments as Record<string, unknown>);
					}
				}
				continue;
			}
			if (message.role !== "toolResult") continue;

			const callId = message.toolCallId;
			for (const change of recorded.get(callId) ?? []) addChange(change);
			recorded.delete(callId);
			if (message.isError || changes.has(callId)) continue;
			const input = callInputs.get(callId) ?? {};
			if (message.toolName === "edit") {
				const patch = (message.details as { patch?: unknown } | undefined)?.patch;
				if (typeof patch !== "string" || !patch) continue;
				const parsed = parseUnifiedPatch(patch);
				addChange({
					callId,
					path: displayPath(String(input.path ?? parsed.path ?? "")),
					tool: "edit",
					hunks: parsed.hunks,
					added: parsed.added,
					removed: parsed.removed,
					truncated: parsed.truncated,
					timestamp: message.timestamp,
				});
			} else if (message.toolName === "write") {
				const content = typeof input.content === "string" ? input.content : null;
				if (content === null) continue;
				addChange({
					...hunksForWrite(undefined, content),
					callId,
					path: displayPath(String(input.path ?? "")),
					tool: "write",
					timestamp: message.timestamp,
				});
			}
		}
	}

	function resetFromBranch(ctx: ExtensionContext): void {
		cwd = ctx.cwd;
		sessionId = ctx.sessionManager.getSessionId();
		sessionName = ctx.sessionManager.getSessionName() ?? null;
		currentCtx = ctx;
		changes.clear();
		gitChanges.clear();
		gitHash = "";
		gitUpdatedAt = 0;
		gitInfo = { available: false, branch: null, root: null };
		writeSnapshots.clear();
		mutationPaths.clear();
		nestedRoots.clear();
		records.clear();
		bump();
		backfill(ctx);
	}

	pi.on("session_start", async (_event, ctx) => {
		busy = false;
		sending = false;
		shuttingDown = false;
		currentCtx = ctx;
		resetFromBranch(ctx);
		const file = ctx.sessionManager.getSessionFile();
		const key = createHash("sha256").update(JSON.stringify([sessionId, file])).digest("hex");
		try {
			drafts = new ReviewDrafts(file ? resolve(getAgentDir(), "pi-diff-drafts", `${key}.json`) : undefined);
		} catch (error) {
			drafts = undefined;
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
		}
		bump();
	});

	pi.on("session_tree", async (_event, ctx) => {
		resetFromBranch(ctx);
	});

	pi.on("session_info_changed", async (event) => {
		sessionName = event.name ?? null;
	});

	pi.on("agent_start", async () => {
		busy = true;
	});

	pi.on("agent_settled", async () => {
		busy = false;
		// Refresh the Git source once the turn ends; cached calls are cheap.
		void refreshGit();
	});

	pi.on("tool_call", async (event) => {
		const { toolCallId, toolName, input, parentToolCallId } = event;
		if (parentToolCallId) nestedRoots.set(toolCallId, nestedRoots.get(parentToolCallId) ?? parentToolCallId);
		if ((toolName !== "edit" && toolName !== "write") || typeof input.path !== "string") return;

		const path = toolPath(input.path);
		const canonical = await realpath(path).catch(() => path);
		const key = sep === "\\" ? canonical.toLowerCase() : canonical;
		let overlap = false;
		for (const [otherId, otherPath] of mutationPaths) {
			if (key !== otherPath) continue;
			overlap = true;
			writeSnapshots.delete(otherId);
		}
		mutationPaths.set(toolCallId, key);
		// Parallel preflights can see the same file before either mutation runs.
		if (toolName === "write" && !overlap) {
			const saved: WriteSnapshot = { path, before: undefined };
			writeSnapshots.set(toolCallId, saved);
			saved.before = await snapshot(path);
		}
	});

	pi.on("tool_execution_end", async ({ toolCallId }) => {
		writeSnapshots.delete(toolCallId);
		mutationPaths.delete(toolCallId);
		nestedRoots.delete(toolCallId);
	});

	pi.on("tool_result", async (event) => {
		if (event.isError) {
			writeSnapshots.delete(event.toolCallId);
			return;
		}
		if (isEditToolResult(event)) {
			const patch = event.details?.patch;
			if (typeof patch !== "string" || !patch) return;
			const parsed = parseUnifiedPatch(patch);
			recordChange({
				callId: event.toolCallId,
				path: displayPath(String(event.input.path ?? parsed.path ?? "")),
				tool: "edit",
				hunks: parsed.hunks,
				added: parsed.added,
				removed: parsed.removed,
				truncated: parsed.truncated,
				timestamp: Date.now(),
			}, event.parentToolCallId);
			return;
		}

		if (isWriteToolResult(event)) {
			const input = event.input as { path?: unknown; content?: unknown };
			if (typeof input.path !== "string" || typeof input.content !== "string") return;
			const saved = writeSnapshots.get(event.toolCallId);
			const before = saved?.path === toolPath(input.path) ? saved.before : undefined;
			recordChange({
				...hunksForWrite(before, input.content),
				callId: event.toolCallId,
				path: displayPath(input.path),
				tool: "write",
				created: before === null,
				timestamp: Date.now(),
			}, event.parentToolCallId);
		}
	});

	pi.on("message_end", async ({ message }) => {
		if (message.role !== "toolResult") return;
		const pending = records.get(message.toolCallId);
		if (!pending) return;
		records.delete(message.toolCallId);
		// Pi appends the tool result after message_end; backfill only uses this record once it sees that result.
		pi.appendEntry<ChangeRecord>(CHANGE_ENTRY, { rootCallId: message.toolCallId, changes: pending });
	});

	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		listeners.clear();
	});

	function formatComments(comments: ReviewComment[]): string {
		const lines: string[] = [
			"I reviewed the session diff. Please address these comments:",
			"Line numbers are from the reviewed changes. Check the quoted code against the current file before editing.",
			"",
		];
		comments.forEach((comment, index) => {
			const location =
				comment.startLine === comment.endLine
					? `${comment.path}:${comment.startLine}`
					: `${comment.path}:${comment.startLine}-${comment.endLine}`;
			const side = comment.side === "old" ? "removed line" : "line";
			lines.push(`${index + 1}. ${location} (${side})`);
			for (const quoteLine of comment.quote.split("\n", 8)) {
				lines.push(`   > ${quoteLine.length > 500 ? `${quoteLine.slice(0, 500)}…` : quoteLine}`);
			}
			for (const textLine of comment.text.trim().split("\n")) {
				lines.push(`   ${textLine}`);
			}
			lines.push("");
		});
		lines.push("Apply the fixes, then briefly summarize what changed.");
		return lines.join("\n");
	}

	async function sendComments(ids: string[], store: ReviewDrafts, ctx: ExtensionContext): Promise<SendResult> {
		if (shuttingDown || sending || !ctx.isIdle()) return { ok: false, error: "Pi is busy; retry when idle" };
		const requested = new Set(ids);
		const selected = store.comments.filter((comment) => requested.has(comment.id));
		if (selected.some((comment) => comment.callId.startsWith("git:"))) {
			await refreshGit(true);
		}
		if (selected.length !== requested.size || selected.some((comment) => !hasAnchor(comment))) {
			return { ok: false, error: "Some comments no longer match the recorded diff. Refresh and check their anchors." };
		}
		// Keep the receipt stable across retries of the same drafts.
		const batch = createHash("sha256").update(JSON.stringify(selected.map(({ id }) => id))).digest("hex").slice(0, 16);
		const text = `${formatComments(selected)}\n\nReview batch: ${batch}`;
		const recorded = () => ctx.sessionManager.getBranch().some((entry) => {
			if (entry.type !== "message" || entry.message.role !== "user") return false;
			const body = entry.message.content;
			return typeof body === "string" ? body === text : body.length === 1 && body[0]?.type === "text" && body[0].text === text;
		});

		sending = true;
		try {
			let confirmed = recorded();
			if (!confirmed) {
				// sendUserMessage returns void. Only a user entry in the session confirms delivery.
				let leaf = ctx.sessionManager.getLeafId();
				pi.sendUserMessage(text, { deliverAs: "followUp" });
				const deadline = Date.now() + DELIVERY_TIMEOUT_MS;
				while (!confirmed && !shuttingDown && Date.now() < deadline) {
					await sleep(100);
					const nextLeaf = ctx.sessionManager.getLeafId();
					if (leaf === nextLeaf) continue;
					leaf = nextLeaf;
					confirmed = recorded();
				}
			}
			if (!confirmed) return { ok: false, error: "Pi did not confirm delivery. Drafts were kept; check the Pi session before retrying." };
			if (store.update({ remove: ids })) bump();
			return { ok: true };
		} finally {
			sending = false;
		}
	}

	const source: ReviewSource = {
		snapshot: reviewSnapshot,
		refreshGit: async (force) => { await refreshGit(force ?? false); },
		addDraft(comment) {
			if (drafts?.update({ add: comment })) bump();
		},
		editDraft(id, text) {
			if (drafts?.update({ edit: { id, text } })) bump();
		},
		removeDrafts(ids) {
			if (drafts?.update({ remove: ids })) bump();
		},
		send(ids) {
			if (!drafts || !currentCtx) return Promise.resolve({ ok: false, error: "No active pi session" });
			return sendComments(ids, drafts, currentCtx);
		},
		isIdle: () => currentCtx?.isIdle() ?? false,
		subscribe(listener) {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
	};

	registerRightPaneTab({
		id: "diff",
		title: "diff",
		order: 20,
		create: (context) => new ReviewPane(context, source),
	});

	pi.registerCommand("pi-diff", {
		description: "Open or close the diff review tab",
		handler: async (_args, ctx) => {
			currentCtx = ctx;
			const host = rightPane();
			if (!host?.isSupported()) {
				ctx.ui.notify("diff 右栏需要兼容的 Pi 全屏模式。", "warning");
				return;
			}
			host.toggle("diff");
		},
	});
}
