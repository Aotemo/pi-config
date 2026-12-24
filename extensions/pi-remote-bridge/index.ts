import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerClipboardImages } from "./clipboard-images.ts";
import { ClipboardReferences } from "./editor.ts";
import { openImageHelper, previewHelper, registerMediaPreview } from "./media-preview.ts";
import { hasClipboardToken, isRemoteSession, pasteHelper, registerRemotePaste } from "./remote-paste.ts";

function executable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

export default function remoteBridge(pi: ExtensionAPI) {
	const linux = process.platform === "linux";
	const desktop = linux && Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
	const uid = linux && existsSync(join(homedir(), ".config/pi-remote-bridge/enabled")) ? process.getuid?.() : undefined;
	if (uid === undefined && !desktop && process.platform !== "win32" && process.platform !== "darwin") return;

	const references = new ClipboardReferences(uid);
	const previewRemote = uid === undefined ? undefined : registerMediaPreview(pi, uid);
	registerClipboardImages(pi, references, desktop && !isRemoteSession() ? undefined : previewRemote);
	if (uid === undefined) return;

	registerRemotePaste(pi, uid, references);
	pi.registerCommand("bridge", {
		description: "查看远程桥接本地配置：/bridge status",
		async handler(args, ctx) {
			if (ctx.mode !== "tui") return;
			if (args.trim() && args.trim() !== "status") {
				ctx.ui.notify("用法：/bridge status", "warning");
				return;
			}
			const route = await promisify(execFile)(join(homedir(), ".local/bin/pi_bridge.py"), ["--status"], {
				timeout: 4000, maxBuffer: 4096,
			}).then(({ stdout }) => stdout.trim()).catch(() => "无法查询，请更新 Linux 端桥接脚本");
			const status = [
				"远程桥接已启用（未请求剪贴板内容）",
				`剪贴板路由：${route}`,
				`SSH/tmux：${isRemoteSession() ? "已检测到" : "未检测到，远程粘贴未启用"}`,
				`本机配对记录：${hasClipboardToken() ? "已配置" : "缺失、为空或不可访问"}`,
				`pi-fetch-image：${executable(pasteHelper) ? "可执行" : "缺失或不可执行"}`,
				`pi-open-image：${executable(openImageHelper) ? "可执行" : "缺失或不可执行"}`,
				`preview.py：${executable(previewHelper) ? "可执行" : "缺失或不可执行"}`,
			];
			ctx.ui.notify(status.join("\n"), "info");
		},
	});
}
