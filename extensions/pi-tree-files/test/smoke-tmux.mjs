import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { visibleWidth } from "@earendil-works/pi-tui";

const [program, ...extraPlugins] = process.argv.slice(2);
if (!program) throw new Error("Usage: node test/smoke-tmux.mjs /abs/path/to/pi [extension...]");
const base = await realpath(await mkdtemp(join(tmpdir(), "pi-tree-files-tmux-")));
const project = join(base, "project");
const cwd = join(project, "workspace");
const docs = join(cwd, "docs");
const profile = join(base, "profile");
const session = join(base, "session.jsonl");
const socket = `pi-files-${randomUUID()}`;
const target = "regression:0.0";
const env = { ...process.env, TMUX: undefined, TMUX_PANE: undefined };
const tmux = (...args) => execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8", env });
const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;
const capture = () => tmux("capture-pane", "-p", "-t", target);
const input = (data) => tmux("send-keys", "-l", "-t", target, data);
const mouse = (x, y, code = 0, tail = "M") => input(`\x1b[<${code};${x};${y}${tail}`);

async function expectFrame(description, predicate) {
	const deadline = Date.now() + 9000;
	let screen = "";
	while (Date.now() < deadline) {
		screen = capture();
		if (predicate(screen)) return screen;
		await wait(60);
	}
	throw new Error(`${description}\n${screen}`);
}

async function click(text, right = false) {
	const frame = await expectFrame(`Cannot find ${text}`, (screen) => screen.includes(text));
	for (const [row, line] of frame.split("\n").entries()) {
		const index = right ? line.lastIndexOf(text) : line.indexOf(text);
		if (index < 0) continue;
		const x = visibleWidth(line.slice(0, index)) + 1;
		mouse(x, row + 1);
		mouse(x, row + 1, 0, "m");
		return;
	}
	throw new Error(`Cannot locate coordinates for ${text}`);
}

try {
	await mkdir(docs, { recursive: true });
	await mkdir(profile);
	const discover = process.env.PI_FILE_PANEL_TEST_DISCOVERY;
	if (discover) {
		await mkdir(join(profile, "extensions"));
		await symlink(resolve(discover), join(profile, "extensions", "pi-tree-files"));
		await symlink(resolve(discover, "..", "pi-right-pane"), join(profile, "extensions", "pi-right-pane"));
	}
	execFileSync("git", ["init", "--quiet", "--template="], { cwd: project });
	await writeFile(join(project, ".gitignore"), "ignored.log\n");
	await writeFile(join(project, "ignored.log"), "ignored but visible\n");
	await writeFile(join(project, ".hidden-fixture"), "dotfile content\n");
	const markdown = join(docs, "report.md");
	await writeFile(markdown, "# 渲染标题\n\n精确定位内容\n\n| Key | Value |\n| --- | --- |\n| status | passed |\n");
	const large = Array.from({ length: 80_000 }, (_, line) => `log entry ${String(line + 1).padStart(6, "0")}\n`).join("");
	assert.ok(Buffer.byteLength(large) > 256 * 1024);
	await writeFile(join(docs, "huge.txt"), large);
	await writeFile(join(docs, "sample.bin"), Buffer.from([0x41, 0x00, 0x42, 0xff]));
	await writeFile(join(base, "outside.txt"), "DO-NOT-SHOW-OUTSIDE-CONTENT\n");
	await symlink(join(base, "outside.txt"), join(docs, "escape.txt"));
	const now = Date.now();
	const timestamp = new Date(now).toISOString();
	const rows = [
		{ type: "session", version: 3, id: randomUUID(), timestamp, cwd },
		{ type: "message", id: "abcdef01", parentId: null, timestamp, message: { role: "user", content: "Fixture", timestamp: now } },
		{ type: "message", id: "abcdef02", parentId: "abcdef01", timestamp, message: {
			role: "assistant", timestamp: now, api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-5",
			stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [{ type: "text", text: "[验证记录](docs/report.md) · [精确跳行](docs/report.md#L3) · [超大日志](docs/huge.txt:60000) · [越界链接](docs/escape.txt) · [二进制文件](docs/sample.bin)" }],
		} },
	];
	await writeFile(session, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
	const args = [resolve(program), "--session", session, "--tui-mode", "fullscreen", "--offline", "--no-approve",
		"--no-themes", "--no-context-files", "--no-prompt-templates", "--no-skills", "--no-mcp"];
	if (extraPlugins.length) args.push("--no-extensions", ...extraPlugins.flatMap((plugin) => ["-e", resolve(plugin)]));
	const command = `PI_CODING_AGENT_DIR=${quote(profile)} PI_OFFLINE=1 PI_TELEMETRY=0 PI_HYPERLINKS=0 ${args.map(quote).join(" ")}`;
	tmux("new-session", "-d", "-s", "regression", "-x", "150", "-y", "26", "-c", cwd, command);
	await expectFrame("Conversation and entry widget should be available", (screen) => screen.includes("验证记录") && screen.includes("[tree ▸]"));
	await click("验证记录");
	await expectFrame("A local chat link opens a closed pane without native hyperlinks", (screen) =>
		screen.includes("[tree ◂]") && screen.includes("渲染标题"));
	await click("[返回]", true);
	await expectFrame("Worktree root hides dotfiles by default and shows ignored files", (screen) =>
		!screen.includes(".hidden-fixture") && screen.includes("ignored.log") && screen.includes("[.*]"));
	await click("[.*]", true);
	await expectFrame("Toggling [.*] shows dotfiles but never Git metadata", (screen) =>
		screen.includes(".hidden-fixture") && screen.includes("ignored.log") && !/· \.git\s|▸ \.git\s/.test(screen));
	await click("▸ workspace/");
	await expectFrame("Single-child directory chain compacts on expand", (screen) =>
		screen.includes("▾ workspace/docs/") && screen.includes("│ · report.md"));
	await click("· report.md");
	await expectFrame("Selecting a tree file opens its content", (screen) => screen.includes("渲染标题"));
	await click("[返回]", true);

	await click("验证记录");
	await expectFrame("Click the existing transcript link to render Markdown with a table", (screen) =>
		screen.includes("渲染标题") && screen.includes("┌─") && screen.includes("passed"));
	await click("[源码]", true);
	await expectFrame("Markdown source view", (screen) => /1 │ # 渲染标题/.test(screen));
	await click("[返回]", true);
	await expectFrame("Back returns to the expanded tree", (screen) => screen.includes("▾ workspace/docs/") && screen.includes("│ · report.md"));

	await click("精确跳行");
	await expectFrame("Exact Markdown source line", (screen) => /▶\s*3 │ 精确定位内容/.test(screen));
	await appendFile(markdown, "refresh-marker\n");
	await click("[刷新]", true);
	await expectFrame("Refresh rereads file content", (screen) => screen.includes("refresh-marker"));
	mouse(101, 5);
	mouse(81, 5, 32);
	mouse(81, 5, 0, "m");
	const dockAt = (screen, column) => screen.split("\n").some((line) => {
		const match = line.indexOf("│ tree");
		return match >= 0 && visibleWidth(line.slice(0, match)) === column;
	});
	await expectFrame("Drag moves the divider from column 100 to 80", (screen) => dockAt(screen, 80));
	tmux("resize-window", "-t", target, "-x", "100", "-y", "26");
	await expectFrame("Narrow terminal hides the dock and keeps the conversation", (screen) =>
		screen.includes("右栏暂收") && screen.includes("验证记录") && !screen.includes("精确定位内容"));
	tmux("resize-window", "-t", target, "-x", "150", "-y", "26");
	const restored = await expectFrame("Growing the terminal restores pane width and active preview", (screen) =>
		dockAt(screen, 80) && /▶\s*3 │ 精确定位内容/.test(screen));
	const widgetRow = restored.split("\n").findIndex((line) => line.includes("[tree ◂]"));
	mouse(4, widgetRow + 3);
	mouse(4, widgetRow + 3, 0, "m");
	input("composer-focus-probe");
	await expectFrame("Editor remains interactive beside the dock", (screen) => screen.includes("composer-focus-probe"));
	tmux("send-keys", "-t", target, "C-u");

	await click("超大日志");
	await expectFrame("Exact deep line beyond the former preview limit", (screen) => /▶60000 │ log entry 060000/.test(screen));
	await click("越界链接");
	await expectFrame("Refuse a symlink outside the project", (screen) =>
		screen.includes("outside the project root") && !screen.includes("DO-NOT-SHOW-OUTSIDE-CONTENT"));
	await click("二进制文件");
	await expectFrame("Show metadata instead of binary contents", (screen) => screen.includes("二进制或非 UTF") && screen.includes("4 B"));
	await click("[关闭]", true);
	await expectFrame("Close returns to the undocked conversation", (screen) => screen.includes("[tree ▸]") && !screen.includes("sample.bin"));
	input("/reload");
	tmux("send-keys", "-t", target, "Enter");
	await expectFrame("Reload retains the transcript and restores a single widget", (screen) =>
		screen.includes("验证记录") && (screen.match(/\[tree ▸\]/g) ?? []).length === 1 && !screen.includes("/reload"));
	await click("精确跳行");
	await expectFrame("Reload reattaches link routing and the native split", (screen) => /▶\s*3 │ 精确定位内容/.test(screen));

	await click("[diff ▸]");
	await expectFrame("The diff tab opens beside tree", (screen) =>
		/│ tree │ diff\s/.test(screen) && screen.includes("会话变更 · 0 文件") && screen.includes("[评论 0]"));
	await click("[tree ▸]");
	await expectFrame("The tree tab restores its previous view", (screen) =>
		/│ tree │ diff\s/.test(screen) && screen.includes("[tree ◂]") && screen.includes("精确定位内容"));
	console.log("Pi project-file pane tmux regression passed.");
} finally {
	try { tmux("kill-server"); } catch { /* An app that exited already closed the server. */ }
	await rm(base, { recursive: true, force: true });
}
