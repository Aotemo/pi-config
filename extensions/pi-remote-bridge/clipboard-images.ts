import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { ClipboardEditor, type ClipboardReferences, type Picture, temp } from "./editor.ts";
import { showImageDialog } from "./image-dialog.ts";
import { checkPassthrough } from "./kitty-layer.ts";
import { ThumbnailStrip } from "./thumbnail-strip.ts";

const execFileAsync = promisify(execFile);
const previewScript = new URL("./preview.ps1", import.meta.url);
const shortcut = (process.env.PI_CLIPBOARD_IMAGES_SHORTCUT?.trim() || "alt+i") as KeyId;
const cycleShortcut = (process.env.PI_CLIPBOARD_CYCLE_SHORTCUT?.trim() || "alt+j") as KeyId;

export function registerClipboardImages(
	pi: ExtensionAPI,
	references: ClipboardReferences,
	previewRemote?: (ctx: ExtensionContext, path: string, signal: AbortSignal) => Promise<void>,
): void {
	const lifetime = new AbortController();
	let strip: ThumbnailStrip | undefined;
	let lastDraft: string | undefined;
	let pictures: Picture[] = [];
	let choosing = false;
	let viewing = false;

	function readDraft(ctx: ExtensionContext): Picture[] {
		const draft = ctx.ui.getEditorText();
		if (draft !== lastDraft) {
			const next = references.list(draft);
			// Keep the strip's cached frame while only the surrounding draft text changes.
			if (lastDraft === undefined || next.length !== pictures.length || next.some((picture, i) => pictures[i] !== picture)) {
				pictures = next;
			}
			lastDraft = draft;
		}
		return pictures;
	}

	async function openPreview(ctx: ExtensionContext, initial: Picture): Promise<void> {
		const draft = readDraft(ctx);
		if (viewing || choosing || lifetime.signal.aborted || !draft.includes(initial)) return;
		viewing = true;
		try {
			const external = await showImageDialog(ctx, draft, initial, (picture, path) => {
				const previous = picture.path;
				references.replacePath(picture, path);
				// Our editor expands the updated label automatically. Other editors may store raw paths.
				const text = ctx.ui.getEditorText();
				if (text.includes(previous)) ctx.ui.setEditorText(text.replaceAll(previous, () => path));
				lastDraft = undefined;
			});
			if (external && !lifetime.signal.aborted) await openExternal(ctx, external);
		} finally {
			viewing = false;
		}
	}

	async function openExternal(ctx: ExtensionContext, picture: Picture): Promise<void> {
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

	if (cycleShortcut !== shortcut) pi.registerShortcut(cycleShortcut, {
		description: "循环放大草稿图片或恢复缩略图",
		handler(ctx) {
			if (ctx.mode === "tui" && !choosing && !viewing && !lifetime.signal.aborted) strip?.cycle();
		},
	});

	pi.registerShortcut(shortcut, {
		description: "编辑当前草稿中的粘贴图片",
		async handler(ctx) {
			if (ctx.mode !== "tui" || choosing || viewing || lifetime.signal.aborted) return;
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
					const selected = await ctx.ui.select("选择要编辑的图片", current.map(({ label }) => label), { signal: lifetime.signal });
					picture = current.find(({ label }) => label === selected);
				}
			} finally {
				choosing = false;
			}
			if (picture) await openPreview(ctx, picture);
		},
	});

	pi.on("session_shutdown", () => {
		lifetime.abort();
		strip?.dispose();
	});
	pi.on("session_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		if (event.reason === "startup" || event.reason === "reload") {
			checkPassthrough(lifetime.signal, message => ctx.ui.notify(message, "warning"));
		}
		if (!ctx.ui.getEditorComponent()) {
			ctx.ui.setEditorComponent((tui, theme, keys) => new ClipboardEditor(tui, theme, keys, references));
		}
		ctx.ui.setWidget("pi-clipboard-images", (tui, theme) => {
			strip = new ThumbnailStrip(tui, theme, () => readDraft(ctx), picture => void openPreview(ctx, picture));
			return strip;
		}, { placement: "aboveEditor" });
	});
}
