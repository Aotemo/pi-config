import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./agents.ts";
import { type Artifact, type ChildTask, isActiveTask, type SubagentMode, type ViewStatus } from "./viewer-events.ts";

export interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

export interface SavedTask extends ChildTask {
	definition?: AgentConfig;
	defaults: DispatchDefaults;
	status: ViewStatus;
	prepared?: boolean;
	/** A child transcript exists, so a continue run can resume the conversation. */
	hasContext?: boolean;
	artifacts: Artifact[];
	lastOutput?: string;
	error?: string;
}

export interface SavedBatch {
	id: string;
	mode: SubagentMode;
	owner: number;
	tasks: SavedTask[];
}

const BATCH_ID = /^\d{13}-[a-f0-9-]{36}$/;
const RECENT_BATCHES = 8;
const STATUS = new Set<ViewStatus>(["pending", "starting", "running", "completed", "failed", "aborted", "skipped"]);

function key(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function atomicWrite(file: string, content: string): void {
	const tmp = `${file}.${randomUUID()}.tmp`;
	writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
	try {
		renameSync(tmp, file);
	} catch (error) {
		unlinkSync(tmp);
		throw error;
	}
}

export function createBatchId(): string {
	return `${Date.now()}-${randomUUID()}`;
}

export class ChildCheckpoints {
	private readonly directory: string;

	constructor(parentSessionFile: string) {
		// Same saved main session only; forks and other sessions don't claim these children.
		this.directory = join(getAgentDir(), "subagent-viewer", "sessions", key(parentSessionFile));
	}

	sessionFile(id: string, index: number): string {
		return join(this.directory, id, `${index + 1}.jsonl`);
	}

	save(record: SavedBatch): void {
		const directory = join(this.directory, record.id);
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		atomicWrite(join(directory, "batch.json"), JSON.stringify(record));
	}

	read(id: string): SavedBatch | undefined {
		if (!BATCH_ID.test(id)) return undefined;
		try {
			const entry = JSON.parse(readFileSync(join(this.directory, id, "batch.json"), "utf8")) as SavedBatch | null;
			if (!entry || entry.id !== id || !Number.isSafeInteger(entry.owner) ||
				!["single", "parallel", "chain"].includes(entry.mode) || !Array.isArray(entry.tasks) ||
				!entry.tasks.every((task) => task && typeof task.agent === "string" &&
					typeof task.task === "string" && typeof task.cwd === "string" &&
					STATUS.has(task.status) && Array.isArray(task.artifacts) && task.defaults !== undefined)) {
				return undefined;
			}
			return entry;
		} catch (error) {
			if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	}

	recent(): SavedBatch[] {
		let ids: string[];
		try {
			ids = readdirSync(this.directory).filter((id) => BATCH_ID.test(id)).sort().reverse();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		const records: SavedBatch[] = [];
		for (const id of ids) {
			const record = this.read(id);
			if (!record || this.isOwnedByOtherPi(record)) continue;
			records.push(record);
			if (records.length === RECENT_BATCHES) break;
		}
		return records.reverse();
	}

	isOwnedByOtherPi(record: SavedBatch): boolean {
		if (record.owner <= 0 || record.owner === process.pid || !record.tasks.some(({ status }) => isActiveTask(status))) {
			return false;
		}
		try {
			process.kill(record.owner, 0);
			return true;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code !== "ESRCH";
		}
	}

	hasTranscript(id: string, index: number): boolean {
		// Pi opens a new --session file lazily, at the first user message.
		// Do not accept a directory or a symlink as a child transcript.
		try {
			const info = lstatSync(this.sessionFile(id, index));
			if (!info.isFile() || !info.size) throw new Error("子会话文件不是可恢复的普通文件");
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
	}
}
