import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";

export const SUBAGENT_VIEW_EVENT = "pi-subagent:activity";

export type SubagentMode = "single" | "parallel" | "chain";
export type ChildStatus = "pending" | "running" | "completed" | "failed" | "aborted";
export type ViewStatus = ChildStatus | "starting" | "skipped";

export function isActiveTask(status: ViewStatus): boolean {
	return status === "pending" || status === "starting" || status === "running";
}

export interface ChildTask {
	agent: string;
	task: string;
	cwd: string;
}

export interface Artifact {
	path: string;
	action: "write" | "edit";
}

export interface TaskView extends ChildTask {
	status: ViewStatus;
	/** Model this run uses, from the agent definition or the dispatching session. */
	model?: string;
	/** The agent definition file, shown in the pane header. */
	definitionPath?: string;
	tools?: string[];
	canContinue: boolean;
	canStop: boolean;
	artifacts: Artifact[];
	lastOutput?: string;
	error?: string;
}

export type SteerResult = { status: "staged" | "queued" } | { status: "rejected"; reason: string };
export type SteerChild = (text: string) => Promise<SteerResult>;
export type ActionResult = { ok: true } | { ok: false; reason: string };

export interface BatchControls {
	steer(index: number, text: string): Promise<SteerResult>;
	continue(index: number): ActionResult;
	stop(index: number): ActionResult;
}

type ChildEvent = Extract<JsonAgentSessionEvent, {
	type: "message_update" | "message_end" | "tool_execution_start" | "tool_execution_end";
}>;

export type ViewerEvent = (
	| { type: "start"; mode: SubagentMode; tasks: TaskView[]; controls: BatchControls }
	| { type: "state"; index: number; task: TaskView }
	| { type: "event"; index: number; event: ChildEvent; artifact?: Artifact }
) & { id: string };

export interface ChildObserver {
	prepare(task: string): { task: string; sessionFile?: string; resume: boolean };
	ready(steer: SteerChild): void;
	event(event: JsonAgentSessionEvent): void;
}
