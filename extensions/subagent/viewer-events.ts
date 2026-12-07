import type { EventBus, JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";

export const SUBAGENT_VIEW_EVENT = "pi-subagent:activity";

export type SubagentMode = "single" | "parallel" | "chain";
export type ChildStatus = "pending" | "running" | "completed" | "failed" | "aborted";
export type ViewStatus = ChildStatus | "starting" | "skipped";

export interface ChildTask {
	agent: string;
	task: string;
	cwd: string;
}

export type SteerResult = { status: "staged" | "queued" } | { status: "rejected"; reason: string };
export type SteerChild = (text: string) => Promise<SteerResult>;

type ChildEvent = Extract<JsonAgentSessionEvent, {
	type: "message_update" | "message_end" | "tool_execution_start" | "tool_execution_end";
}>;

export type ViewerEvent = (
	| { type: "start"; mode: SubagentMode; tasks: ChildTask[]; steer(index: number, text: string): Promise<SteerResult> }
	| { type: "state"; index: number; status: ViewStatus; task?: string; error?: string }
	| { type: "event"; index: number; event: ChildEvent }
	| { type: "end" }
) & { id: string };

export interface ChildObserver {
	prepare(task: string): string;
	ready(steer: SteerChild): void;
	event(event: JsonAgentSessionEvent): void;
}

interface Slot extends ChildTask {
	status: ViewStatus;
	staged: string[];
	send?: SteerChild;
}

export class SubagentMonitor {
	private readonly slots: Slot[];

	constructor(
		private readonly events: EventBus,
		private readonly id: string,
		mode: SubagentMode,
		tasks: ChildTask[],
		private readonly signal?: AbortSignal,
	) {
		this.slots = tasks.map((task) => ({ ...task, status: "pending", staged: [] }));
		this.emit({ id, type: "start", mode, tasks, steer: (index, text) => this.steer(index, text) });
	}

	private emit(event: ViewerEvent): void {
		this.events.emit(SUBAGENT_VIEW_EVENT, event);
	}

	private async steer(index: number, text: string): Promise<SteerResult> {
		const slot = this.slots[index];
		if (!slot || this.signal?.aborted) return { status: "rejected", reason: "Agent 已取消" };
		const correction = text.trim();
		if (!correction || correction.length > 8_000) {
			return { status: "rejected", reason: "纠正内容须为 1–8000 字符" };
		}
		if (slot.status === "pending") {
			if (slot.staged.join("").length + correction.length > 8_000) {
				return { status: "rejected", reason: "启动前的纠正内容已达上限" };
			}
			slot.staged.push(correction);
			this.emit({ id: this.id, type: "state", index, status: "pending", task: withCorrections(slot.task, slot.staged) });
			return { status: "staged" };
		}
		if (slot.send) return slot.send(correction);
		return { status: "rejected", reason: slot.status === "starting" ? "Agent 正在连接，请稍后再试" : "Agent 已结束" };
	}

	child(index: number): ChildObserver {
		const slot = this.slots[index];
		if (!slot) throw new Error(`Unknown subagent index: ${index}`);
		return {
			prepare: (task) => {
				const prepared = withCorrections(task, slot.staged);
				slot.staged = [];
				slot.status = "starting";
				this.emit({ id: this.id, type: "state", index, status: "starting", task: prepared });
				return prepared;
			},
			ready: (steer) => {
				slot.send = steer;
				slot.status = "running";
				this.emit({ id: this.id, type: "state", index, status: "running" });
			},
			event: (event) => {
				if (event.type === "message_update" && event.assistantMessageEvent.type !== "text_delta" &&
					event.assistantMessageEvent.type !== "text_end") return;
				if (event.type === "message_update" || event.type === "message_end" ||
					event.type === "tool_execution_start" || event.type === "tool_execution_end") {
					this.emit({ id: this.id, type: "event", index, event });
				}
			},
		};
	}

	finish(index: number, status: ViewStatus, error?: string): void {
		const slot = this.slots[index];
		if (!slot) throw new Error(`Unknown subagent index: ${index}`);
		slot.send = undefined;
		slot.staged = [];
		slot.status = status;
		this.emit({ id: this.id, type: "state", index, status, error });
	}

	close(): void {
		for (const [index, { status }] of this.slots.entries()) {
			if (status === "pending" || status === "starting" || status === "running") {
				this.finish(index, this.signal?.aborted ? "aborted" : status === "pending" ? "skipped" : "failed");
			}
		}
		this.emit({ id: this.id, type: "end" });
	}
}

function withCorrections(task: string, corrections: readonly string[]): string {
	return corrections.length ? `${task}\n\nUser corrections (before start):\n${corrections.join("\n\n")}` : task;
}
