import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ChildTask, SubagentMode, ViewerEvent, ViewStatus } from "../subagent/viewer-events.ts";

const MAX_FINISHED_BATCHES = 8;
const MAX_ACTIVITY_ITEMS = 120;
const MAX_TEXT_CHARS = 12_000;

export interface Activity {
	kind: "assistant" | "user" | "running" | "success" | "error";
	text: string;
}

export interface Artifact {
	path: string;
	action: "write" | "edit";
}

interface RunningTool {
	activity: Activity;
	label: string;
	artifact?: Artifact;
}

export interface TaskState extends ChildTask {
	status: ViewStatus;
	activity: Activity[];
	streaming: Map<number, string>;
	files: Map<string, Artifact>;
	runningTools: Map<string, RunningTool>;
}

type ViewerStart = Extract<ViewerEvent, { type: "start" }>;

export interface BatchState {
	id: string;
	number: number;
	mode: SubagentMode;
	tasks: TaskState[];
	steer?: ViewerStart["steer"];
}

function pushActivity(task: TaskState, kind: Activity["kind"], text: string): Activity {
	const item = {
		kind,
		text: text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) + "\n[已截断]" : text,
	};
	task.activity.push(item);
	if (task.activity.length > MAX_ACTIVITY_ITEMS) task.activity.shift();
	return item;
}

function artifactPath(cwd: string, arg: string): string | undefined {
	if (!arg || arg.includes("\0")) return undefined;
	// Match the built-in write/edit tools' path normalization for local files.
	const value = arg.replace(/^@/, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
	try {
		if (value.startsWith("file://")) return fileURLToPath(value);
		if (value === "~" || /^~\//.test(value) || (process.platform === "win32" && value.startsWith("~\\"))) {
			return resolve(homedir(), value.slice(2));
		}
		return resolve(cwd, value);
	} catch {
		return undefined;
	}
}

export class ViewerState {
	readonly batches = new Map<string, BatchState>();
	private sequence = 0;

	apply(update: ViewerEvent): boolean {
		const { id } = update;
		if (update.type === "start") {
			this.batches.set(id, {
				id,
				number: ++this.sequence,
				mode: update.mode,
				steer: update.steer,
				tasks: update.tasks.map((task) => ({
					...task,
					status: "pending",
					activity: [],
					streaming: new Map(),
					files: new Map(),
					runningTools: new Map(),
				})),
			});
			return true;
		}

		const batch = this.batches.get(id);
		if (!batch) return false;
		if (update.type === "end") {
			batch.steer = undefined;
			const finished = [...this.batches.values()].filter((entry) => !entry.steer);
			for (const entry of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_BATCHES))) {
				this.batches.delete(entry.id);
			}
			return true;
		}
		const task = batch.tasks[update.index];
		if (!task) return false;
		if (update.type === "state") {
			task.status = update.status;
			task.task = update.task ?? task.task;
			if (task.status !== "pending" && task.status !== "starting" && task.status !== "running") {
				for (const [, text] of [...task.streaming.entries()].sort(([a], [b]) => a - b)) {
					pushActivity(task, "assistant", text);
				}
				task.streaming.clear();
				for (const { activity } of task.runningTools.values()) {
					activity.kind = "error";
					activity.text += "（未完成）";
				}
				task.runningTools.clear();
			}
			if (update.error) pushActivity(task, "error", update.error);
			return true;
		}

		const event = update.event;
		switch (event.type) {
			case "message_update": {
				const delta = event.assistantMessageEvent;
				if (delta.type !== "text_delta" && delta.type !== "text_end") return false;
				const text = delta.type === "text_end"
					? delta.content
					: (task.streaming.get(delta.contentIndex) ?? "") + delta.delta;
				task.streaming.set(delta.contentIndex, text.slice(-MAX_TEXT_CHARS));
				return true;
			}
			case "message_end": {
				const message = event.message;
				if (message.role !== "assistant" && message.role !== "user") return false;
				const text = typeof message.content === "string"
					? message.content
					: message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n\n");
				if (message.role === "assistant") task.streaming.clear();
				if (text.trim() && !(message.role === "user" && text === `Task: ${task.task}`)) {
					pushActivity(task, message.role, text);
				}
				return true;
			}
			case "tool_execution_start": {
				const args: unknown = event.args;
				const input = args && typeof args === "object" ? args as Record<string, unknown> : {};
				const file = typeof input.path === "string" ? input.path : undefined;
				const arg = file ?? (typeof input.command === "string" ? input.command : "");
				const label = `${event.toolName}${arg ? ` · ${arg.slice(0, 250)}` : ""}`;
				const action = event.toolName;
				const path = file && (action === "write" || action === "edit") ? artifactPath(task.cwd, file) : undefined;
				const activity = pushActivity(task, "running", label);
				task.runningTools.set(event.toolCallId, {
					label,
					activity,
					artifact: path && (action === "write" || action === "edit") ? { path, action } : undefined,
				});
				return true;
			}
			case "tool_execution_end": {
				const tool = task.runningTools.get(event.toolCallId);
				if (!tool) return false;
				task.runningTools.delete(event.toolCallId);
				tool.activity.kind = event.isError ? "error" : "success";
				if (event.isError) {
					const result = event.result as AgentToolResult<unknown> | undefined;
					const error = result?.content?.find((part) => part.type === "text")?.text.slice(0, 350);
					if (error) tool.activity.text = `${tool.label}\n${error}`;
				} else if (tool.artifact) {
					task.files.set(tool.artifact.path, tool.artifact);
				}
				return true;
			}
		}
	}
}
