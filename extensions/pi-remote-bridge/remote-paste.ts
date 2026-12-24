import { execFile } from "node:child_process";
import { lstatSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getKeybindings, isKeyRelease, isKeyRepeat, type Keybinding } from "@earendil-works/pi-tui";
import { type ClipboardReferences, remoteImagePattern } from "./editor.ts";

export const pasteHelper = join(homedir(), ".local/bin/pi-fetch-image");
const tokenDir = join(homedir(), ".config/pi-clipboard");
const pasteAction = "app.clipboard.pasteImage";
const failures = new Map([
	[2, "剪贴板中没有图片。"],
	[3, "剪贴板服务不可用，请检查 SSH 反向隧道。"],
	[4, "已拒绝发送剪贴板图片。"],
	[5, "获取剪贴板图片失败。"],
]);

export function isRemoteSession(): boolean {
	return Boolean(process.env.TMUX || process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.SSH_CLIENT);
}

export function hasClipboardToken(): boolean {
	try {
		return readdirSync(tokenDir).some((name) => {
			if (!/^token(?:\.[A-Za-z0-9_-]{1,48})?$/.test(name)) return false;
			const config = statSync(join(tokenDir, name));
			return config.isFile() && config.size === 64;
		});
	} catch {
		return false;
	}
}

function validatedPath(stdout: string, uid: number): string | undefined {
	const path = new RegExp(`^(${remoteImagePattern(uid)})\\n$`).exec(stdout)?.[1];
	if (!path) return;
	try {
		const dir = lstatSync(dirname(path));
		if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o022) !== 0) return;
		const file = lstatSync(path);
		if (file.isFile() && file.uid === uid && file.size > 0) return path;
	} catch {
		// Missing or inaccessible output is not safe to paste.
		return;
	}
}

export function registerRemotePaste(pi: ExtensionAPI, uid: number, references: ClipboardReferences) {
	let dispose: (() => void) | undefined;

	// Another extension may own the editor and submit the pasted labels verbatim.
	pi.on("input", (event) => {
		if (event.source !== "interactive") return;
		const text = references.expand(event.text);
		if (text !== event.text) return { action: "transform", text, images: event.images };
	});

	pi.on("session_start", (_event, ctx) => {
		dispose?.();
		if (ctx.mode !== "tui" || !isRemoteSession()) return;

		const controller = new AbortController();
		let pending = false;
		const unsubscribe = ctx.ui.onTerminalInput((data) => {
			const keys = getKeybindings();
			if (!keys.matches(data, pasteAction) || isKeyRelease(data)) return;
			// Raw input precedes Pi's shortcut conflict checks. Leave shared keys to Pi.
			const actions = Object.keys(keys.getResolvedBindings()) as Keybinding[];
			if (actions.some((action) => action !== pasteAction && keys.matches(data, action))) return;
			if (!hasClipboardToken()) return;
			if (pending || isKeyRepeat(data)) return { consume: true };

			pending = true;
			// The helper requests confirmation on the clipboard host. Never paste its stderr.
			execFile(
				pasteHelper,
				[],
				{ timeout: 65_000, signal: controller.signal, encoding: "utf8", maxBuffer: 4096 },
				(error, stdout) => {
					pending = false;
					if (controller.signal.aborted) return;
					if (error) {
						const message = typeof error.code === "number" ? failures.get(error.code) : undefined;
						ctx.ui.notify(message ?? (error.killed ? "获取剪贴板图片超时。" : "无法获取剪贴板图片。"), "warning");
						return;
					}
					const path = validatedPath(stdout, uid);
					// Bracketed paste bypasses the editor's insertTextAtCursor override.
					if (path) ctx.ui.pasteToEditor(` ${references.collapse(path)} `);
					else ctx.ui.notify("剪贴板服务返回的图片路径无效。", "error");
				},
			);
			return { consume: true };
		});
		dispose = () => {
			unsubscribe();
			controller.abort();
		};
	});

	pi.on("session_shutdown", () => {
		dispose?.();
		dispose = undefined;
	});
}
