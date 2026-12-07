import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const [program] = process.argv.slice(2);
const base = await realpath(await mkdtemp(join(tmpdir(), "pi-diff-tmux-")));
const project = join(base, "project");
const profile = join(base, "profile");
const session = join(base, "session.jsonl");
const socket = `pi-diff-${randomUUID()}`;
const target = "diff:0.0";
const env = { ...process.env, TMUX: undefined, TMUX_PANE: undefined };
const tmux = (...args) => execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8", env });
const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;
const capture = () => tmux("capture-pane", "-p", "-t", target);
const input = (data) => tmux("send-keys", "-l", "-t", target, data);

const { visibleWidth } = await import("@earendil-works/pi-tui");
const mouse = (x, y, code = 0, tail = "M") => input(`\x1b[<${code};${x};${y}${tail}`);
async function click(text) {
	const frame = await expectFrame(`Cannot find ${text}`, (screen) => screen.includes(text));
	for (const [row, line] of frame.split("\n").entries()) {
		const index = line.indexOf(text);
		if (index < 0) continue;
		const x = visibleWidth(line.slice(0, index)) + 1;
		mouse(x, row + 1);
		mouse(x, row + 1, 0, "m");
		return;
	}
	throw new Error(`Cannot locate coordinates for ${text}`);
}

async function expectFrame(description, predicate, timeout = 9000) {
	const deadline = Date.now() + timeout;
	let screen = "";
	while (Date.now() < deadline) {
		screen = capture();
		if (predicate(screen)) return screen;
		await wait(60);
	}
	throw new Error(`${description}\n${screen}`);
}

try {
	await mkdir(project, { recursive: true });
	await mkdir(profile);
	await writeFile(join(project, "app.ts"), "export const value = 2;\n");
	execFileSync("git", ["init", "--quiet", "--template="], { cwd: project });
	execFileSync("git", ["add", "-A"], { cwd: project });
	execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: project });
	await writeFile(join(project, "app.ts"), "export const value = 3;\nexport const extra = true;\n");

	const now = Date.now();
	const timestamp = new Date(now).toISOString();
	const patch = [
		"--- a/app.ts",
		"+++ b/app.ts",
		"@@ -1 +1,2 @@",
		"-export const value = 2;",
		"+export const value = 3;",
		"+export const extra = true;",
		"",
	].join("\n");
	const rows = [
		{ type: "session", version: 3, id: randomUUID(), timestamp, cwd: project },
		{ type: "message", id: "a1", parentId: null, timestamp, message: { role: "user", content: "Fixture", timestamp: now } },
		{ type: "message", id: "a2", parentId: "a1", timestamp, message: {
			role: "assistant", timestamp: now, api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-5",
			stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			content: [{ type: "text", text: "Updated app.ts." }, { type: "toolCall", id: "call-1", name: "edit", arguments: { path: "app.ts", oldText: "export const value = 2;", newText: "export const value = 3;\nexport const extra = true;" } }],
		} },
		{ type: "message", id: "a3", parentId: "a2", timestamp, message: {
			role: "toolResult", toolCallId: "call-1", toolName: "edit", isError: false, timestamp,
			content: [{ type: "text", text: "Successfully replaced 1 block." }], details: { patch },
		} },
	];
	await writeFile(session, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
	const args = [resolve(program), "--session", session, "--tui-mode", "fullscreen", "--offline", "--no-approve",
		"--no-themes", "--no-context-files", "--no-prompt-templates", "--no-skills", "--no-mcp",
		"--no-extensions", "-e", resolve("."), "-e", resolve("../pi-right-pane")];
	const command = `PI_CODING_AGENT_DIR=${quote(profile)} PI_OFFLINE=1 PI_TELEMETRY=0 PI_HYPERLINKS=0 ${args.map(quote).join(" ")}`;
	tmux("new-session", "-d", "-s", "diff", "-x", "150", "-y", "30", "-c", project, command);
	await expectFrame("widget", (screen) => screen.includes("[diff ▸]"));
	await click("[diff ▸]");
	await expectFrame("diff tab lists session changes", (screen) =>
		screen.includes("会话变更 · 1 文件 +2 -1") && screen.includes("app.ts") && screen.includes("[评论 0]"));

	await click("app.ts");
	const diff = await expectFrame("unified diff", (screen) =>
		screen.includes("[返回]") && /▶\s*1 - export const value = 2;/.test(screen) && /2 \+ export const extra = true;/.test(screen));

	// Enter marks a range start, the arrow extends it, Enter opens the composer.
	input("\r");
	await expectFrame("line marked", (screen) => screen.includes("已标记第"));
	input("\x1b[B");
	input("\r");
	await expectFrame("composer opens", (screen) => screen.includes("Enter 保存"));
	input("please rename this");
	input("\r");
	await expectFrame("comment saved and echoed under its line", (screen) =>
		screen.includes("已添加评论") && screen.includes("[评论 1]") &&
		screen.includes("╭─ 评论 #1") && screen.includes("[编辑]") && screen.includes("[删除]") &&
		/│ please rename this/.test(screen));

	await click("[编辑]");
	await expectFrame("inline edit opens composer with existing text", (screen) =>
		screen.includes("编辑 app.ts:1") && screen.includes("please rename this"));
	input(" now");
	input("\r");
	await expectFrame("comment updated in place", (screen) =>
		screen.includes("已更新评论") && /│ please rename this now/.test(screen));

	await click("[评论 1]");
	await expectFrame("comments list", (screen) => screen.includes("app.ts:1") && screen.includes("please rename this now") && screen.includes("[编辑]") && screen.includes("[发送]"));

	await click("[返回]");
	await expectFrame("file list shows the comment badge", (screen) => screen.includes("[评论 1]") && /app\.ts\s+\+2 -1 ●1/.test(screen));

	await click("[Git]");
	await expectFrame("Git source shows the working tree diff", (screen) => screen.includes("Git · main") && screen.includes("app.ts"));

	assert.match(diff, /│ diff\s/);
	console.log("Pi diff pane tmux regression passed.");
} finally {
	try { tmux("kill-server"); } catch {}
}
