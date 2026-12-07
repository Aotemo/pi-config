import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerRightPaneTab, rightPane } from "pi-right-pane";
import { ProjectFilesPane } from "./pane.js";
import { parseTranscriptFileLink } from "./project-files.js";

export default function projectFilesExtension(pi: ExtensionAPI): void {
	if (process.env.PI_TREE_FILES_DISABLED === "1") return;
	// A managed invocation pins the verified copy even when the source is auto-discovered.
	const pinnedEntry = process.env.PI_TREE_FILES_ENTRY;
	if (pinnedEntry && realpathSync(fileURLToPath(import.meta.url)) !== pinnedEntry) return;

	registerRightPaneTab({
		id: "tree",
		title: "tree",
		order: 10,
		create: (context) => new ProjectFilesPane(context.tui, context.theme, context.keys, context.cwd, {
			focusEditor: context.focusEditor,
			notify: context.notify,
		}),
		matchesLink(href) {
			try {
				return parseTranscriptFileLink(href) !== undefined;
			} catch {
				// Invalid explicit file links are handled here, not by the external opener.
				return true;
			}
		},
	});

	pi.registerCommand("project-files", {
		description: "Open or close the project-file pane",
		handler: async (_args, ctx) => {
			const host = rightPane();
			if (!host?.isSupported()) {
				ctx.ui.notify("tree 右栏需要兼容的 Pi 全屏模式。", "warning");
				return;
			}
			host.toggle("tree");
		},
	});
}
