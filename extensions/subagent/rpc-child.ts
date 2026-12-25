import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { JsonAgentSessionEvent, RpcCommand, RpcExtensionUIRequest, RpcExtensionUIResponse, RpcResponse } from "@earendil-works/pi-coding-agent";
import type { SteerChild, SteerResult } from "./viewer-events.ts";

const START_TIMEOUT_MS = 60_000;
const EXIT_TIMEOUT_MS = 5_000;
const STEER_TIMEOUT_MS = 10_000;

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	// A Bun-compiled executable has a virtual entry path and must be invoked directly.
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtualScript && existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const isGenericRuntime = /^(node|bun)(\.exe)?$/i.test(basename(process.execPath));
	return { command: isGenericRuntime ? "pi" : process.execPath, args };
}

interface ChildOptions {
	/** Model, thinking level, tool and system prompt flags, without the session or mode flags. */
	args: string[];
	cwd: string;
	prompt: string;
	/** Continue this session file. Without it the child runs an ephemeral session. */
	sessionFile?: string;
	signal?: AbortSignal;
	onEvent(event: JsonAgentSessionEvent): void;
	onReady?(steer: SteerChild): void;
}

interface ChildOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	stderr: string;
	aborted: boolean;
	error?: string;
}

export async function runRpcChild(options: ChildOptions): Promise<ChildOutcome> {
	const { args, cwd, signal, sessionFile } = options;
	if (signal?.aborted) return { code: null, signal: null, stderr: "", aborted: true };
	const session = sessionFile ? ["--session", sessionFile] : ["--no-session"];
	const invocation = getPiInvocation(["--mode", "rpc", ...session, ...args]);
	let child: ChildProcessWithoutNullStreams;
	try {
		child = spawn(invocation.command, invocation.args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
	} catch (error) {
		return { code: null, signal: null, stderr: "", aborted: false, error: `Failed to spawn subagent: ${error}` };
	}

	return new Promise((resolve) => {
		let stderr = "";
		let buffer = "";
		let error: string | undefined;
		let aborted = false;
		let accepted = false;
		let agentSettled = false;
		let closing = false;
		let startTimer: ReturnType<typeof setTimeout> | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let steerId = 0;
		let pending: { id: string; resolve: (result: SteerResult) => void; timer: ReturnType<typeof setTimeout> } | undefined;

		const finishSteer = (result: SteerResult) => {
			if (!pending) return;
			clearTimeout(pending.timer);
			pending.resolve(result);
			pending = undefined;
		};
		const stop = () => {
			if (closing) return;
			closing = true;
			clearTimeout(startTimer);
			finishSteer({ status: "rejected", reason: "Agent 已结束或正在退出" });
			child.stdin.end();
			killTimer = setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			}, EXIT_TIMEOUT_MS);
		};
		const abort = () => {
			if (aborted || agentSettled || child.exitCode !== null || child.signalCode !== null) return;
			aborted = true;
			stop();
			child.kill("SIGTERM");
		};
		const send = (record: RpcCommand | RpcExtensionUIResponse) => {
			child.stdin.write(JSON.stringify(record) + "\n");
		};
		const steer: SteerChild = (text) => new Promise((reply) => {
			if (!accepted || closing || child.exitCode !== null || child.signalCode !== null) {
				reply({ status: "rejected", reason: "Agent 已结束或正在退出" });
				return;
			}
			if (pending) {
				reply({ status: "rejected", reason: "上一条纠正还在等待确认" });
				return;
			}
			const id = `steer-${++steerId}`;
			pending = {
				id,
				resolve: reply,
				timer: setTimeout(() => {
					finishSteer({ status: "rejected", reason: "未收到确认，请先在输出中查看是否送达" });
				}, STEER_TIMEOUT_MS),
			};
			// A fixed prefix makes the user's text context, not a slash command.
			send({ type: "steer", id, message: `Correction from the user:\n${text}` });
		});

		const processLine = (line: string) => {
			if (!line.trim()) return;
			let record: JsonAgentSessionEvent | RpcResponse | RpcExtensionUIRequest;
			try {
				record = JSON.parse(line);
			} catch {
				return;
			}
			if (!record || typeof record.type !== "string") return;

			if (record.type === "response") {
				if (record.id === "task" && record.command === "prompt" && !closing) {
					if (record.success && record.data?.disposition === "started") {
						clearTimeout(startTimer);
						accepted = true;
						options.onReady?.(steer);
					} else {
						error = record.success ? "Subagent prompt did not start a run" : record.error;
						stop();
					}
				} else if (pending && record.id === pending.id && record.command === "steer") {
					finishSteer(record.success && record.data?.disposition === "queued"
						? { status: "queued" }
						: { status: "rejected", reason: record.success ? "纠正被子进程的输入扩展拦截" : record.error });
				}
				return;
			}
			if (record.type === "extension_ui_request") {
				// Children have no interactive UI. Never approve their dialogs or leave them hanging.
				if (!closing && (record.method === "select" || record.method === "confirm" ||
					record.method === "input" || record.method === "editor")) {
					send({ type: "extension_ui_response", id: record.id, cancelled: true });
				}
				return;
			}
			if (record.type === "agent_settled") {
				agentSettled = true;
				aborted ||= record.aborted;
				stop();
			}
			options.onEvent(record);
		};

		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			// UTF-8 decoding preserves split characters; only LF delimits RPC records.
			const lines = chunk.split("\n");
			lines[0] = buffer + lines[0];
			buffer = lines.pop() ?? "";
			for (const line of lines) processLine(line);
		});
		child.stdout.on("end", () => processLine(buffer));
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.stdin.on("error", (cause) => {
			if (closing) return;
			error = `Subagent RPC stdin: ${cause.message}`;
			stop();
		});
		child.on("error", (cause) => {
			error ??= `Subagent process: ${cause.message}`;
		});
		child.on("close", (code, terminationSignal) => {
			closing = true;
			clearTimeout(startTimer);
			clearTimeout(killTimer);
			signal?.removeEventListener("abort", abort);
			finishSteer({ status: "rejected", reason: "Agent 已退出，未确认送达" });
			if (code === 0 && !agentSettled && !aborted) error ??= "Subagent exited before agent_settled";
			resolve({ code, signal: terminationSignal, stderr, aborted, error });
		});

		if (signal?.aborted) abort();
		else {
			signal?.addEventListener("abort", abort, { once: true });
			startTimer = setTimeout(() => {
				error = "Timed out waiting for the subagent to accept its prompt";
				stop();
			}, START_TIMEOUT_MS);
			send({ type: "prompt", id: "task", message: options.prompt });
		}
	});
}
