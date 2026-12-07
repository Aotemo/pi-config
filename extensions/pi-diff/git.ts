/**
 * Git working tree diff collector: reads tracked changes (staged + unstaged vs HEAD)
 * and untracked non-ignored files so edits made outside pi's edit/write tools
 * (e.g. agy native tools, bash, external editors) are reviewable in pi-diff.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { hunksForWrite, MAX_WRITE_BYTES, parseUnifiedPatch } from "./diff.ts";
import type { Change, GitInfo } from "./types.ts";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const MAX_UNTRACKED_FILES = 100;
const BINARY_PROBE_BYTES = 8192;

export interface GitDiffResult {
	git: GitInfo;
	changes: Change[];
	hash: string;
}

async function runGit(cwd: string, args: string[]): Promise<string | null> {
	try {
		const { stdout } = await execFileAsync("git", ["-c", "core.quotePath=false", ...args], {
			cwd,
			timeout: GIT_TIMEOUT_MS,
			maxBuffer: GIT_MAX_BUFFER,
			encoding: "utf8",
		});
		return stdout;
	} catch {
		return null;
	}
}

function displayRelative(cwd: string, root: string, gitPath: string): string {
	const absolute = resolve(root, gitPath);
	const rel = relative(cwd, absolute);
	const displayed = rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : absolute;
	return displayed.split(sep).join("/");
}

function stripGitPrefix(raw: string): string {
	const cleaned = raw.replace(/\t.*$/, "").trim();
	if (cleaned === "/dev/null") return cleaned;
	return cleaned.replace(/^[ab]\//, "");
}

function splitDiffSections(raw: string): string[] {
	if (!raw.trim()) return [];
	const sections: string[] = [];
	const lines = raw.split("\n");
	let current: string[] = [];
	for (const line of lines) {
		if (line.startsWith("diff --git ")) {
			if (current.length) sections.push(current.join("\n"));
			current = [line];
		} else if (current.length) {
			current.push(line);
		}
	}
	if (current.length) sections.push(current.join("\n"));
	return sections;
}

function parseGitSection(section: string, cwd: string, root: string, timestamp: number): Change | null {
	const lines = section.split("\n");
	let oldPath: string | null = null;
	let newPath: string | null = null;
	let created = false;
	let deleted = false;
	let binary = false;

	for (const line of lines) {
		if (line.startsWith("@@ ")) break;
		if (line.startsWith("new file mode ")) created = true;
		else if (line.startsWith("deleted file mode ")) deleted = true;
		else if (line.startsWith("--- ")) oldPath = stripGitPrefix(line.slice(4));
		else if (line.startsWith("+++ ")) newPath = stripGitPrefix(line.slice(4));
		else if (line.startsWith("Binary files ") || line === "GIT binary patch") binary = true;
	}

	if (oldPath === "/dev/null") created = true;
	if (newPath === "/dev/null") deleted = true;

	let gitPath = newPath && newPath !== "/dev/null" ? newPath : oldPath && oldPath !== "/dev/null" ? oldPath : null;
	if (!gitPath) {
		const header = /^diff --git a\/(.+) b\/(.+)$/.exec(lines[0] ?? "");
		if (header) gitPath = (deleted ? header[1] : header[2]) ?? null;
	}
	if (!gitPath) return null;

	const path = displayRelative(cwd, root, gitPath);
	const parsed = parseUnifiedPatch(section);
	return {
		callId: `git:${path}`,
		path,
		tool: "git",
		created: created || undefined,
		deleted: deleted || undefined,
		hunks: parsed.hunks,
		added: parsed.added,
		removed: parsed.removed,
		truncated: parsed.truncated,
		unavailable: binary && parsed.hunks.length === 0 ? "binary" : undefined,
		timestamp,
	};
}

function isBinaryBuffer(buf: Buffer): boolean {
	const len = Math.min(buf.length, BINARY_PROBE_BYTES);
	for (let i = 0; i < len; i++) {
		if (buf[i] === 0) return true;
	}
	return false;
}

async function untrackedChange(cwd: string, root: string, gitPath: string, timestamp: number): Promise<Change | null> {
	const absolute = resolve(root, gitPath);
	const path = displayRelative(cwd, root, gitPath);
	try {
		const info = await stat(absolute);
		if (!info.isFile()) return null;
		if (info.size > MAX_WRITE_BYTES) {
			return {
				callId: `git:${path}`,
				path,
				tool: "git",
				created: true,
				hunks: [],
				added: 0,
				removed: 0,
				truncated: false,
				unavailable: "limit",
				timestamp,
			};
		}
		const buf = await readFile(absolute);
		if (isBinaryBuffer(buf)) {
			return {
				callId: `git:${path}`,
				path,
				tool: "git",
				created: true,
				hunks: [],
				added: 0,
				removed: 0,
				truncated: false,
				unavailable: "binary",
				timestamp,
			};
		}
		const summary = hunksForWrite(null, buf.toString("utf8"));
		return {
			...summary,
			callId: `git:${path}`,
			path,
			tool: "git",
			created: true,
			timestamp,
		};
	} catch {
		return null;
	}
}

export async function collectGitDiff(cwd: string): Promise<GitDiffResult> {
	const rootRaw = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
	if (!rootRaw) {
		return {
			git: { available: false, branch: null, root: null },
			changes: [],
			hash: "unavailable",
		};
	}
	const root = rootRaw.trim();

	const branchRaw =
		(await runGit(root, ["symbolic-ref", "--short", "HEAD"])) ??
		(await runGit(root, ["rev-parse", "--short", "HEAD"]));
	const branch = branchRaw ? branchRaw.trim() : "(no commits)";

	const hasHead = (await runGit(root, ["rev-parse", "--verify", "HEAD"])) !== null;
	const diffArgs = hasHead
		? ["diff", "--no-ext-diff", "--no-color", "--unified=3", "HEAD"]
		: ["diff", "--no-ext-diff", "--no-color", "--unified=3", "--cached"];
	const diffRaw = (await runGit(root, diffArgs)) ?? "";

	const now = Date.now();
	const changes: Change[] = [];
	const seen = new Set<string>();

	for (const section of splitDiffSections(diffRaw)) {
		const change = parseGitSection(section, cwd, root, now);
		if (!change || seen.has(change.path)) continue;
		seen.add(change.path);
		changes.push(change);
	}

	const untrackedRaw = await runGit(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
	if (untrackedRaw) {
		const paths = untrackedRaw.split("\0").filter(Boolean).slice(0, MAX_UNTRACKED_FILES);
		const untracked = await Promise.all(paths.map((gitPath) => untrackedChange(cwd, root, gitPath, now)));
		for (const change of untracked) {
			if (!change || seen.has(change.path)) continue;
			seen.add(change.path);
			changes.push(change);
		}
	}

	changes.sort((a, b) => a.path.localeCompare(b.path));

	const hasher = createHash("sha256");
	hasher.update(root);
	hasher.update("\0");
	hasher.update(branch);
	hasher.update("\0");
	for (const change of changes) {
		hasher.update(JSON.stringify({
			path: change.path,
			created: change.created,
			deleted: change.deleted,
			unavailable: change.unavailable,
			truncated: change.truncated,
			added: change.added,
			removed: change.removed,
			hunks: change.hunks,
		}));
		hasher.update("\0");
	}

	return {
		git: { available: true, branch, root },
		changes,
		hash: hasher.digest("hex"),
	};
}
