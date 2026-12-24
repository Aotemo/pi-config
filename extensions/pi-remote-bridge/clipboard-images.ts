import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Component, type KeyId, visibleWidth } from "@earendil-works/pi-tui";
import { ClipboardEditor, type ClipboardReferences, type Picture, temp } from "./editor.ts";

const execFileAsync = promisify(execFile);
const previewScript = new URL("./preview.ps1", import.meta.url);
const shortcut = (process.env.PI_CLIPBOARD_IMAGES_SHORTCUT?.trim() || "alt+i") as KeyId;
type Hit = { row: number; start: number; end: number; picture: Picture };

export function registerClipboardImages(
	pi: ExtensionAPI,
	references: ClipboardReferences,
	previewRemote?: (ctx: ExtensionContext, path: string, signal: AbortSignal) => Promise<void>,
): void {
	const lifetime = new AbortController();
	let lastDraft: string | undefined;
	let pictures: Picture[] = [];
	let choosing = false;

	function readDraft(ctx: ExtensionContext): Picture[] {
		const draft = ctx.ui.getEditorText();
		if (draft !== lastDraft) {
			lastDraft = draft;
			pictures = references.list(draft);
		}
		return pictures;
	}

	async function openPreview(ctx: ExtensionContext, picture: Picture): Promise<void> {
		if (!readDraft(ctx).includes(picture)) return;
		const info = await lstat(picture.path).catch(() => undefined);
		if (lifetime.signal.aborted) return;
		if (!info?.isFile()) {
			ctx.ui.notify(`${picture.label}的临时文件已不存在，请重新粘贴。`, "warning");
			return;
		}

		if (previewRemote) return previewRemote(ctx, picture.path, lifetime.signal);

		try {
			if (process.platform !== "win32") {
				const opener = process.platform === "darwin" ? "/usr/bin/open" : "xdg-open";
				await execFileAsync(opener, [picture.path], { signal: lifetime.signal });
				return;
			}

			const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
			const local = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
			const alias = join(local, "Microsoft", "WindowsApps", "mspaint.exe");
			const paint = await lstat(alias).then(() => alias, () => join(system, "mspaint.exe"));
			const source = await readFile(previewScript, "utf8");
			await execFileAsync(join(system, "WindowsPowerShell", "v1.0", "powershell.exe"), [
				"-NoProfile", "-NonInteractive", "-Sta", "-EncodedCommand", Buffer.from(source, "utf16le").toString("base64"),
			], {
				cwd: temp,
				windowsHide: true,
				signal: lifetime.signal,
				env: {
					...process.env,
					PI_CLIPBOARD_IMAGE_FILE: picture.path,
					PI_CLIPBOARD_IMAGE_LABEL: picture.label,
					PI_CLIPBOARD_IMAGE_EDITOR: paint,
				},
			});
		} catch {
			if (!lifetime.signal.aborted) ctx.ui.notify(`无法打开${picture.label}的预览窗口。`, "error");
		}
	}

	pi.registerShortcut(shortcut, {
		description: "预览当前草稿中的粘贴图片",
		async handler(ctx) {
			if (ctx.mode !== "tui" || choosing || lifetime.signal.aborted) return;
			const current = readDraft(ctx);
			if (!current.length) {
				ctx.ui.notify("当前输入框没有粘贴图片。", "info");
				return;
			}
			choosing = true;
			let picture: Picture | undefined;
			try {
				if (current.length === 1) picture = current[0];
				else {
					const selected = await ctx.ui.select("选择要预览的图片", current.map(({ label }) => label), { signal: lifetime.signal });
					picture = current.find(({ label }) => label === selected);
				}
			} finally {
				choosing = false;
			}
			if (picture) await openPreview(ctx, picture);
		},
	});

	pi.on("session_shutdown", () => lifetime.abort());
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		if (!ctx.ui.getEditorComponent()) {
			ctx.ui.setEditorComponent((tui, theme, keys) => new ClipboardEditor(tui, theme, keys, references));
		}
		ctx.ui.setWidget("pi-clipboard-images", (_tui, theme): Component => {
			let hits: Hit[] = [];
			return {
				render(width) {
					hits = [];
					const lines: string[] = [];
					let line = "";
					let col = 0;
					for (const picture of readDraft(ctx)) {
						const cells = visibleWidth(picture.label);
						if (cells > width) break;
						if (col > 0 && col + 2 + cells > width) {
							lines.push(line);
							line = "";
							col = 0;
						}
						if (col > 0) {
							line += "  ";
							col += 2;
						}
						hits.push({ row: lines.length, start: col, end: col + cells, picture });
						line += theme.underline(theme.fg("accent", picture.label));
						col += cells;
					}
					if (line) lines.push(line);
					return lines;
				},
				handleMouse(event) {
					if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) return;
					const hit = hits.find(({ row, start, end }) => row === event.y && start <= event.x && event.x < end);
					if (!hit) return;
					if (event.type === "click" && (event.clickCount ?? 1) === 1) void openPreview(ctx, hit.picture);
					return { handled: true, render: false };
				},
				invalidate() {},
			};
		}, { placement: "aboveEditor" });
	});
}
