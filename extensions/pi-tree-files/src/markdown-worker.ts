import { parentPort, workerData } from "node:worker_threads";
import { Markdown, type MarkdownTheme, replaceControlCharacters, setCapabilities } from "@earendil-works/pi-tui";
import type {
	MarkdownHighlightBlock, MarkdownHostMessage, MarkdownInit, MarkdownReply, MarkdownRequest,
} from "./markdown-protocol.ts";
import { openProjectFile } from "./project-files.ts";

const MAX_HIGHLIGHT_BLOCK_CHARS = 32 * 1024;
const MAX_HIGHLIGHT_TOTAL_CHARS = 128 * 1024;

const options = workerData as MarkdownInit;
const port = parentPort;
if (!port) throw new Error("Markdown preview must run in a worker");

setCapabilities({ images: null, hyperlinks: false, trueColor: true });

const highlightCache = new Map<string, string[]>();
const pendingHighlights = new Map<string, MarkdownHighlightBlock>();
let highlightBudgetUsed = 0;

async function readMarkdown(): Promise<string> {
	if ("text" in options) return options.text;
	const { handle, size } = await openProjectFile(options.root, options.path);
	try {
		// Format only when there is headroom for the parser and the width-dependent layout.
		// The independent source reader has no file-size limit.
		const byteBudget = Math.trunc((options.heapMB * 1024 * 1024) / 24);
		if (size > byteBudget) throw new Error("文件太大，排版内存不足。源码仍可完整查看。");
		const buffer = Buffer.allocUnsafe(size);
		let position = 0;
		while (position < size) {
			const { bytesRead } = await handle.read(buffer, position, Math.min(64 * 1024, size - position), position);
			if (!bytesRead) break;
			position += bytesRead;
		}
		const bytes = buffer.subarray(0, position);
		if (bytes.includes(0) || bytes.subarray(0, 5).toString() === "%PDF-") throw new Error("不是 UTF‑8 文本。");
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} finally {
		await handle.close();
	}
}

async function load(): Promise<Markdown> {
	const text = await readMarkdown();
	const style = (key: keyof MarkdownInit["styles"]) => {
		const [prefix, suffix] = options.styles[key];
		return (part: string) => prefix + part + suffix;
	};
	const codeBlockStyle = style("codeBlock");
	const styles: MarkdownTheme = {
		heading: style("heading"), link: style("link"), linkUrl: style("linkUrl"), code: style("code"),
		codeBlock: codeBlockStyle, codeBlockBorder: style("codeBlockBorder"), quote: style("quote"),
		quoteBorder: style("quoteBorder"), hr: style("hr"), listBullet: style("listBullet"), bold: style("bold"),
		italic: style("italic"), strikethrough: style("strikethrough"), underline: style("underline"),
		highlightCode: (code, lang) => {
			const trimmed = lang?.trim();
			if (!trimmed) return code.split("\n").map(codeBlockStyle);
			const key = `${trimmed}\0${code}`;
			const cached = highlightCache.get(key);
			if (cached) return cached;
			const defaultLines = code.split("\n").map(codeBlockStyle);
			highlightCache.set(key, defaultLines);
			if (code.length <= MAX_HIGHLIGHT_BLOCK_CHARS && highlightBudgetUsed + code.length <= MAX_HIGHLIGHT_TOTAL_CHARS) {
				highlightBudgetUsed += code.length;
				pendingHighlights.set(key, { key, code, lang: trimmed });
			}
			return defaultLines;
		},
	};
	const safeText = text.split("\n")
		.map((line) => replaceControlCharacters(line.replace(/\r$/, "").replace(/\t/g, "   ")))
		.join("\n");
	return new Markdown(safeText, 0, 0, styles, undefined, { renderLatex: false });
}

let markdown: Promise<Markdown> | undefined;
let pendingPageRequest: MarkdownRequest | undefined;

function sendPage(request: MarkdownRequest, lines: readonly string[]): void {
	const offset = Math.min(request.offset, Math.max(0, lines.length - request.rows));
	const reply: MarkdownReply = {
		type: "page",
		request: { ...request, offset },
		total: lines.length,
		lines: lines.slice(offset, offset + request.rows),
	};
	port!.postMessage(reply);
}

port.on("message", async (message: MarkdownHostMessage) => {
	try {
		markdown ??= load();
		const doc = await markdown;
		if (message.type === "highlighted") {
			for (const { key, lines } of message.results) {
				if (lines) highlightCache.set(key, lines);
			}
			const request = pendingPageRequest;
			pendingPageRequest = undefined;
			if (!request) return;
			doc.invalidate();
			sendPage(request, doc.render(request.width));
			return;
		}
		const request = message.request;
		const lines = doc.render(request.width);
		if (pendingHighlights.size > 0) {
			const blocks = [...pendingHighlights.values()];
			pendingHighlights.clear();
			pendingPageRequest = request;
			port.postMessage({ type: "highlight", blocks } satisfies MarkdownReply);
			return;
		}
		sendPage(request, lines);
	} catch (error) {
		pendingPageRequest = undefined;
		const reply: MarkdownReply = {
			type: "source-only",
			reason: error instanceof Error ? error.message : "无法排版 Markdown。",
		};
		port.postMessage(reply);
	}
});
