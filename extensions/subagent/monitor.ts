import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import type { ChildCheckpoints, SavedBatch, SavedTask } from "./checkpoints.ts";
import {
	type ActionResult, type Artifact, type ChildObserver, type ChildStatus, isActiveTask,
	type SteerChild, type SteerResult, SUBAGENT_VIEW_EVENT, type TaskView, type ViewerEvent,
} from "./viewer-events.ts";

export class ResumePool {
	private readonly active = new Map<AbortController, Promise<void>>();
	private closing = false;

	constructor(private readonly isIdle: () => boolean, private readonly limit: number) {}

	canStart(): ActionResult {
		if (this.closing) return { ok: false, reason: "主会话正在关闭" };
		if (!this.isIdle()) return { ok: false, reason: "请等主任务停止后再继续" };
		if (this.active.size >= this.limit) return { ok: false, reason: "已达到继续任务的并发上限" };
		return { ok: true };
	}

	track(controller: AbortController, work: Promise<void>): void {
		this.active.set(controller, work.finally(() => { this.active.delete(controller); }));
	}

	async close(): Promise<void> {
		this.closing = true;
		for (const controller of this.active.keys()) controller.abort();
		await Promise.allSettled(this.active.values());
	}
}

interface Completion {
	status: ChildStatus;
	error?: string;
	output?: string;
}

interface MonitorOptions {
	checkpoints?: ChildCheckpoints;
	original?: { signal?: AbortSignal };
	pool: ResumePool;
	run(task: SavedTask, observer: ChildObserver, signal: AbortSignal): Promise<Completion>;
	notify(message: string): void;
}

interface Slot {
	staged: string[];
	pendingFiles: Map<string, Artifact>;
	send?: SteerChild;
	controller?: AbortController;
}

export class SubagentMonitor {
	private readonly slots: Slot[];
	private originalActive: boolean;
	private checkpoints?: ChildCheckpoints;
	private warned = false;

	constructor(
		private readonly events: EventBus,
		private readonly record: SavedBatch,
		private readonly options: MonitorOptions,
	) {
		this.checkpoints = options.checkpoints;
		this.originalActive = options.original !== undefined;
		this.slots = record.tasks.map(() => ({ staged: [], pendingFiles: new Map() }));
		if (this.originalActive && !this.save()) this.checkpoints = undefined;
		this.events.emit(SUBAGENT_VIEW_EVENT, {
			type: "start", id: record.id, mode: record.mode, tasks: record.tasks.map((_, index) => this.view(index)),
			controls: {
				steer: (index, text) => this.steer(index, text),
				continue: (index) => this.resume(index),
				stop: (index) => this.stop(index),
			},
		} satisfies ViewerEvent);
	}

	private save(): boolean {
		if (!this.checkpoints) return true;
		this.record.owner = process.pid;
		try {
			this.checkpoints.save(this.record);
			return true;
		} catch (error) {
			if (!this.warned) this.options.notify(`无法保存 subagent 进度：${String(error)}`);
			this.warned = true;
			return false;
		}
	}

	private canResume(task: SavedTask): boolean {
		return this.checkpoints !== undefined && !this.originalActive && task.definition !== undefined &&
			(task.status === "aborted" || task.status === "failed") && (this.record.mode !== "chain" || task.prepared === true);
	}

	private entry(index: number): { task: SavedTask; slot: Slot } {
		const task = this.record.tasks[index];
		const slot = this.slots[index];
		if (!task || !slot) throw new RangeError(`Unknown subagent index ${index}`);
		return { task, slot };
	}

	private view(index: number): TaskView {
		const { task, slot } = this.entry(index);
		const canContinue = this.canResume(task);
		return {
			agent: task.agent, cwd: task.cwd, task: withCorrections(task.task, slot.staged), status: task.status,
			model: task.definition?.model ?? task.defaults.model,
			definitionPath: task.definition?.filePath,
			tools: task.definition?.tools,
			canContinue, canStop: slot.controller !== undefined && !slot.controller.signal.aborted,
			artifacts: [...task.artifacts], lastOutput: task.lastOutput, error: task.error,
		};
	}

	private publish(index: number): void {
		this.events.emit(SUBAGENT_VIEW_EVENT, {
			type: "state", id: this.record.id, index, task: this.view(index),
		} satisfies ViewerEvent);
	}

	private async steer(index: number, text: string): Promise<SteerResult> {
		const task = this.record.tasks[index];
		const slot = this.slots[index];
		if (!task || !slot || slot.controller?.signal.aborted || (this.originalActive && this.options.original?.signal?.aborted)) {
			return { status: "rejected", reason: "Agent 已取消" };
		}
		const correction = text.trim();
		if (!correction || correction.length > 8_000) {
			return { status: "rejected", reason: "纠正内容须为 1–8000 字符" };
		}
		if (task.status === "pending") {
			if (slot.staged.join("").length + correction.length > 8_000) {
				return { status: "rejected", reason: "启动前的纠正内容已达上限" };
			}
			slot.staged.push(correction);
			this.publish(index);
			return { status: "staged" };
		}
		if (slot.send) return slot.send(correction);
		return { status: "rejected", reason: task.status === "starting" ? "Agent 正在连接，请稍后再试" : "Agent 已结束" };
	}

	child(index: number, resume = false): ChildObserver {
		const { task, slot } = this.entry(index);
		return {
			prepare: (input) => {
				task.task = withCorrections(input, slot.staged);
				slot.staged = [];
				task.prepared = true;
				task.status = "starting";
				task.error = undefined;
				this.save();
				this.publish(index);
				return {
					task: task.task, resume,
					sessionFile: this.checkpoints?.sessionFile(this.record.id, index),
				};
			},
			ready: (steer) => {
				slot.send = steer;
				task.status = "running";
				this.save();
				this.publish(index);
			},
			event: (event) => {
				if (event.type === "message_update" && event.assistantMessageEvent.type !== "text_delta" &&
					event.assistantMessageEvent.type !== "text_end") return;
				if (event.type !== "message_update" && event.type !== "message_end" &&
					event.type !== "tool_execution_start" && event.type !== "tool_execution_end") return;
				let artifact: Artifact | undefined;
				if (event.type === "tool_execution_start" && (event.toolName === "write" || event.toolName === "edit")) {
					const args = event.args as { path?: unknown } | undefined;
					if (typeof args?.path === "string") {
						const path = artifactPath(task.cwd, args.path);
						if (path) slot.pendingFiles.set(event.toolCallId, { path, action: event.toolName });
					}
				} else if (event.type === "tool_execution_end") {
					artifact = event.isError ? undefined : slot.pendingFiles.get(event.toolCallId);
					slot.pendingFiles.delete(event.toolCallId);
					if (artifact) {
						const i = task.artifacts.findIndex(({ path }) => path === artifact?.path);
						if (i < 0) task.artifacts.push(artifact);
						else task.artifacts[i] = artifact;
						this.save();
					}
				}
				this.events.emit(SUBAGENT_VIEW_EVENT, {
					type: "event", id: this.record.id, index, event, artifact,
				} satisfies ViewerEvent);
			},
		};
	}

	finish(index: number, result: Completion): void {
		const { task, slot } = this.entry(index);
		slot.send = undefined;
		slot.controller = undefined;
		slot.pendingFiles.clear();
		task.status = result.status;
		task.error = result.error?.slice(0, 2_000);
		if (result.output) task.lastOutput = result.output.slice(0, 12_000);
		if (slot.staged.length) {
			task.task = withCorrections(task.task, slot.staged);
			slot.staged = [];
		}
		if (this.checkpoints) {
			try {
				task.hasContext ||= this.checkpoints.hasTranscript(this.record.id, index);
			} catch (error) {
				task.hasContext = true;
				task.error ??= String(error);
			}
		}
		this.save();
		this.publish(index);
	}

	closeOriginal(): void {
		this.originalActive = false;
		for (const [index, task] of this.record.tasks.entries()) {
			const slot = this.slots[index];
			if (slot && isActiveTask(task.status)) {
				task.status = this.options.original?.signal?.aborted ? "aborted" : "skipped";
				task.task = withCorrections(task.task, slot.staged);
				slot.staged = [];
			}
			this.publish(index);
		}
		this.save();
	}

	private resume(index: number): ActionResult {
		const task = this.record.tasks[index];
		const slot = this.slots[index];
		const store = this.checkpoints;
		if (!task || !slot || !store || !this.canResume(task)) return { ok: false, reason: "此任务不能继续" };
		const check = this.options.pool.canStart();
		if (!check.ok) return check;
		let resume: boolean;
		try {
			const latest = store.read(this.record.id);
			if (latest && store.isOwnedByOtherPi(latest)) return { ok: false, reason: "另一个 Pi 已在运行此批次" };
			resume = store.hasTranscript(this.record.id, index);
			if (!resume && task.hasContext) return { ok: false, reason: "子会话文件已丢失，未重新执行任务" };
		} catch (error) {
			return { ok: false, reason: String(error) };
		}

		const controller = new AbortController();
		slot.controller = controller;
		task.status = "starting";
		task.error = undefined;
		this.save();
		this.publish(index);
		const work = this.options.run(task, this.child(index, resume), controller.signal)
			.then((result) => this.finish(index, result), (error: unknown) => {
				this.finish(index, { status: controller.signal.aborted ? "aborted" : "failed", error: String(error) });
			});
		this.options.pool.track(controller, work);
		return { ok: true };
	}

	private stop(index: number): ActionResult {
		const controller = this.slots[index]?.controller;
		if (!controller || controller.signal.aborted) return { ok: false, reason: "此任务不在继续运行中" };
		controller.abort();
		this.publish(index);
		return { ok: true };
	}
}

function withCorrections(task: string, corrections: readonly string[]): string {
	return corrections.length ? `${task}\n\nUser corrections (before start):\n${corrections.join("\n\n")}` : task;
}

function artifactPath(cwd: string, arg: string): string | undefined {
	if (!arg || arg.includes("\0")) return undefined;
	const value = arg.replace(/^@/, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
	try {
		if (value.startsWith("file://")) return fileURLToPath(value);
		if (value === "~" || value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
			return resolve(homedir(), value.slice(2));
		}
		return resolve(cwd, value);
	} catch {
		return undefined;
	}
}
