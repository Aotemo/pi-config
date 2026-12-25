import {
	type Artifact, type BatchControls, isActiveTask, type SubagentMode, type TaskView, type ViewerEvent,
} from "../subagent/viewer-events.ts";

const MAX_FINISHED_BATCHES = 8;
const MAX_ACTIVITY_ITEMS = 120;
const MAX_TEXT_CHARS = 12_000;

export interface Activity {
	kind: "assistant" | "user" | "running" | "success" | "error";
	text: string;
}

interface RunningTool {
	activity: Activity;
	label: string;
	artifact?: Artifact;
}

export interface TaskState extends TaskView {
	activity: Activity[];
	streaming: Map<number, string>;
	files: Map<string, Artifact>;
	runningTools: Map<string, RunningTool>;
}

export interface BatchState {
	id: string;
	number: number;
	mode: SubagentMode;
	controls?: BatchControls;
	tasks: TaskState[];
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

function toState(task: TaskView): TaskState {
	return {
		...task,
		activity: [],
		streaming: new Map(),
		files: new Map(task.artifacts.map((artifact) => [artifact.path, artifact])),
		runningTools: new Map(),
	};
}

function merge(task: TaskState, view: TaskView): void {
	const wasActive = isActiveTask(task.status);
	Object.assign(task, view);
	task.files = new Map(view.artifacts.map((artifact) => [artifact.path, artifact]));
	if (wasActive && !isActiveTask(view.status)) {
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
}

export class ViewerState {
	readonly batches = new Map<string, BatchState>();
	private sequence = 0;

	apply(update: ViewerEvent): boolean {
		if (update.type === "start") {
			this.batches.set(update.id, {
				id: update.id,
				number: ++this.sequence,
				mode: update.mode,
				controls: update.controls,
				tasks: update.tasks.map(toState),
			});
			this.prune();
			return true;
		}

		const batch = this.batches.get(update.id);
		if (!batch) return false;
		const task = batch.tasks[update.index];
		if (!task) return false;

		if (update.type === "state") {
			merge(task, update.task);
			this.prune();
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
				if (text.trim()) pushActivity(task, message.role, text);
				return true;
			}
			case "tool_execution_start": {
				const args: unknown = event.args;
				const input = args && typeof args === "object" ? args as Record<string, unknown> : {};
				const detail = typeof input.path === "string" ? input.path
					: typeof input.command === "string" ? input.command : "";
				const label = `${event.toolName}${detail ? ` · ${detail.slice(0, 250)}` : ""}`;
				task.runningTools.set(event.toolCallId, { label, activity: pushActivity(task, "running", label) });
				return true;
			}
			case "tool_execution_end": {
				const tool = task.runningTools.get(event.toolCallId);
				if (!tool) return false;
				task.runningTools.delete(event.toolCallId);
				tool.activity.kind = event.isError ? "error" : "success";
				if (event.isError) {
					const result = event.result as { content?: { type: string; text?: string }[] } | undefined;
					const error = result?.content?.find((part) => part.type === "text")?.text?.slice(0, 350);
					if (error) tool.activity.text = `${tool.label}\n${error}`;
				}
				if (update.artifact) {
					task.files.set(update.artifact.path, update.artifact);
					if (!task.artifacts.some(({ path }) => path === update.artifact?.path)) {
						task.artifacts.push(update.artifact);
					}
				}
				return true;
			}
		}
	}

	/** Keep every batch with a running task plus the most recent finished ones. */
	private prune(): void {
		const finished = [...this.batches.values()].filter((batch) => !batch.tasks.some(({ status }) => isActiveTask(status)));
		for (const batch of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_BATCHES))) {
			this.batches.delete(batch.id);
		}
	}
}
