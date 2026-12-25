import { Worker } from "node:worker_threads";
import { getMarkdownTheme, highlightCode } from "@earendil-works/pi-coding-agent";
import {
	type MarkdownHostMessage, type MarkdownInit, type MarkdownInput, type MarkdownReply, type MarkdownRequest, STYLE_KEYS,
} from "./markdown-protocol.ts";

const MARKDOWN_WORKER_HEAP_MB = 160;
const WORKER_URL = new URL(import.meta.url.endsWith(".ts") ? "./markdown-worker.ts" : "./markdown-worker.js", import.meta.url);
type MarkdownPage = Extract<MarkdownReply, { type: "page" }>;

/** A paged Markdown viewport shared by project files and bounded artifact snapshots. */
export class MarkdownPreview {
	private worker?: Worker;
	private pending?: MarkdownRequest;
	private timeout?: NodeJS.Timeout;
	private page?: MarkdownPage;
	private top = 0;

	constructor(
		private readonly input: MarkdownInput,
		private readonly repaint: () => void,
		private readonly onFallback: (reason: string) => void,
	) {}

	get hasPage(): boolean {
		return this.page !== undefined;
	}

	get loading(): boolean {
		return this.pending !== undefined && !this.hasPage;
	}

	scroll(delta: number, rows: number): boolean {
		const max = Math.max(0, (this.page?.total ?? 0) - rows);
		const next = Math.max(0, Math.min(max, this.top + delta));
		if (next === this.top) return false;
		this.top = next;
		return true;
	}

	render(width: number, rows: number, load = true): readonly string[] {
		if (rows <= 0) return [];
		const current = this.page;
		const request: MarkdownRequest = { width, offset: this.top, rows };
		if (current?.request.width === width && current.request.rows === rows && current.request.offset === request.offset) {
			return current.lines;
		}
		if (load && !this.pending) {
			try {
				const worker = this.worker ??= this.startWorker();
				this.pending = request;
				worker.postMessage({ type: "page", request } satisfies MarkdownHostMessage);
				this.timeout = setTimeout(() => this.fallback("排版超时，已切换到源码。"), 15_000);
			} catch {
				this.fallback("无法启动排版，已切换到源码。");
			}
		}
		// Retain the previous page until the requested page arrives.
		return current?.lines ?? [];
	}

	stop(): void {
		clearTimeout(this.timeout);
		this.timeout = undefined;
		this.pending = undefined;
		const worker = this.worker;
		this.worker = undefined;
		if (worker) void worker.terminate().catch(() => undefined);
	}

	invalidate(): void {
		this.stop();
		this.page = undefined;
	}

	private fallback(reason: string): void {
		this.stop();
		this.onFallback(reason);
		this.repaint();
	}

	private startWorker(): Worker {
		const style = getMarkdownTheme();
		const sample = "PI_TREE_FILES_STYLE_SAMPLE";
		const styles = Object.fromEntries(STYLE_KEYS.map((key) => [key, style[key](sample).split(sample)])) as MarkdownInit["styles"];
		const worker = new Worker(WORKER_URL, {
			execArgv: [],
			workerData: { ...this.input, styles, heapMB: MARKDOWN_WORKER_HEAP_MB } satisfies MarkdownInit,
			resourceLimits: { maxOldGenerationSizeMb: MARKDOWN_WORKER_HEAP_MB, maxYoungGenerationSizeMb: 24 },
		});
		worker.on("message", (reply: MarkdownReply) => {
			if (this.worker !== worker) return;
			if (reply.type === "highlight") {
				const results = reply.blocks.map(({ key, code, lang }) => {
					try {
						return { key, lines: highlightCode(code, lang) };
					} catch {
						return { key };
					}
				});
				worker.postMessage({ type: "highlighted", results } satisfies MarkdownHostMessage);
				return;
			}
			if (reply.type === "source-only") {
				this.fallback(reply.reason);
				return;
			}
			clearTimeout(this.timeout);
			if (this.top === this.pending?.offset) this.top = reply.request.offset;
			this.pending = undefined;
			this.page = reply;
			this.repaint();
		});
		worker.on("error", () => {
			if (this.worker === worker) this.fallback("排版失败，已切换到源码。");
		});
		worker.on("exit", () => {
			if (this.worker === worker) this.fallback("排版进程已退出，已切换到源码。");
		});
		return worker;
	}
}
