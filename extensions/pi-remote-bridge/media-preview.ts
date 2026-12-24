import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCapabilities, hyperlink, Text } from "@earendil-works/pi-tui";
import { remoteImagePattern } from "./editor.ts";

const run = promisify(execFile);
export const openImageHelper = join(homedir(), ".local/bin/pi-open-image");
export const previewHelper = join(homedir(), ".local/lib/pi-preview/preview.py");
const entryType = "media-preview";
const media = /\.(?:mp4|webm|jpe?g|png|gif|webp|pdf)$/i;
const unsafe = /[\p{Cc}\p{Bidi_Control}]/u;

function localPath(value: string, markdown = false): string | undefined {
	let path = value.trim().replace(/^(["'`])(.*)\1$/, "$2").replace(/^<(.*)>$/, "$1");
	try {
		if (/^file:\/\//i.test(path)) path = fileURLToPath(path);
		else if (markdown) path = decodeURIComponent(path.split(/[?#]/, 1)[0]);
	} catch {
		return;
	}
	if (!media.test(path) || unsafe.test(path) || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(path)) return;
	if (path.startsWith("~/")) return homedir() + path.slice(1);
	return path.startsWith("-") ? `./${path}` : path;
}

function extractPaths(text: string): string[] {
	const paths = new Set<string>();
	// Consume whole links, including remote ones, so labels aren't mistaken for local files.
	const links = /!?\[[^\]\n]*\]\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))*)\)/g;
	const plain = text.replace(links, (_link, target: string) => {
		const path = localPath(target.replace(/\s+["'][^"']*["']\s*$/, ""), true);
		if (path) paths.add(path);
		return " ";
	});
	const tokens = /`[^`\n]+`|"[^"\n]+"|'[^'\n]+'|<[^<>\n]+>|[^\s`"'<>()[\]{},;，。；：、【】（）“”‘’*|]+/g;
	for (const [token] of plain.matchAll(tokens)) {
		const path = localPath(token.replace(/[.!?：:]+$/, ""));
		if (path) paths.add(path);
	}
	return [...paths];
}

function parseLinks(stdout: string, title?: string): Map<string, string> {
	const items: unknown = JSON.parse(stdout);
	if (!Array.isArray(items)) throw new Error("预览服务响应格式错误");
	const links = new Map<string, string>();
	for (const item of items) {
		if (typeof item?.path !== "string" || typeof item.url !== "string") continue;
		if (!media.test(item.path) || unsafe.test(item.path) || unsafe.test(item.url)) continue;
		if (/^https?:\/\//i.test(item.url) && URL.canParse(item.url)) links.set(title ?? `预览：${item.path}`, item.url);
	}
	return links;
}

export function registerMediaPreview(pi: ExtensionAPI, uid: number) {
	const privateImage = new RegExp(`^${remoteImagePattern(uid)}$`);
	const opening = new Set<string>();
	// Persist only an opaque ID. Token-bearing links live exclusively in this TUI runtime.
	const previews = new Map<string, Map<string, string>>();
	pi.registerEntryRenderer<string>(entryType, (entry, _options, theme) => {
		const links = entry.data && previews.get(entry.data);
		if (!links) return;
		const lines = Array.from(links, ([title, url]) => {
			const label = theme.underline(theme.fg("accent", title));
			const link = getCapabilities().hyperlinks ? hyperlink(label, url) : label;
			return link === label ? `${label}\n${url}` : link;
		});
		return new Text(lines.join("\n"), 1, 0);
	});

	async function preview(paths: string[], ctx: ExtensionContext, source: "auto" | "manual" | "clipboard", signal = ctx.signal) {
		let links: Map<string, string>;
		try {
			const { stdout } = await run(previewHelper, paths, { cwd: ctx.cwd, signal, timeout: 10000 });
			if (signal?.aborted) return;
			links = parseLinks(stdout, source === "clipboard" ? "在浏览器中打开图片" : undefined);
		} catch {
			// Child-process errors may include stdout or stderr containing secrets.
			if (!signal?.aborted) ctx.ui.notify("预览服务不可用，请稍后用 /preview 重试。", "warning");
			return;
		}
		if (!links.size) {
			if (source !== "auto") ctx.ui.notify("文件不存在或不允许预览。", "warning");
			return;
		}
		const id = randomUUID();
		if (source === "clipboard") ctx.ui.notify("无法在剪贴板所在电脑上打开预览，请点击浏览器链接。", "warning");
		previews.set(id, links);
		pi.appendEntry(entryType, id);
	}

	pi.on("turn_end", async ({ message, outcome }, ctx) => {
		if (ctx.mode !== "tui" || outcome !== "completed" || message.role !== "assistant") return;
		const text = message.content.filter(block => block.type === "text").map(block => block.text).join("\n");
		const paths = extractPaths(text);
		if (paths.length) await preview(paths, ctx, "auto");
	});

	pi.registerCommand("preview", {
		description: "预览本地视频、图片或 PDF：/preview 文件路径",
		async handler(args, ctx) {
			if (ctx.mode !== "tui") return;
			const path = localPath(args);
			if (!path) {
				ctx.ui.notify("用法：/preview 本地文件路径（mp4、webm、jpg、jpeg、png、gif、webp、pdf）", "warning");
				return;
			}
			await preview([path], ctx, "manual");
		},
	});

	return async (ctx: ExtensionContext, path: string, signal: AbortSignal) => {
		if (signal.aborted || opening.has(path)) return;
		opening.add(path);
		try {
			if (privateImage.test(path)) {
				const result = await run(openImageHelper, [path], { signal, timeout: 6_000, maxBuffer: 4096 })
					.catch(() => undefined);
				if (signal.aborted || result?.stdout === "OPENED\n") return;
			}
			await preview([path], ctx, "clipboard", signal);
		} finally {
			opening.delete(path);
		}
	};
}
