import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { MarkdownPreview } from "../src/markdown-preview.js";
import { ProjectFilesPane } from "../src/pane.js";

const width = 60;
const height = 12;

async function createPreview(
	t: TestContext,
	name: string,
	contents: string,
	line?: number,
): Promise<ProjectFilesPane> {
	const cwd = await mkdtemp(join(tmpdir(), "pi-files-highlight-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	await writeFile(join(cwd, name), contents);
	const pane = new ProjectFilesPane({ terminal: { rows: height }, requestRender() {} }, {
		fg: (_color, text) => text,
		bg: (color, text) => (color === "selectedBg" ? `<BG>${text}</BG>` : text),
	}, getKeybindings(), cwd, { focusEditor() {}, notify() {} });
	t.after(() => pane.dispose());
	pane.openReference(line === undefined ? { path: name } : { path: name, line });
	return pane;
}

async function waitForFrame(pane: Pick<ProjectFilesPane, "render">, matches: (frame: string[]) => boolean): Promise<string[]> {
	for (let attempt = 0; attempt < 200; attempt++) {
		const frame = pane.render(width);
		if (matches(frame)) return frame;
		await wait(10);
	}
	assert.fail(`Preview did not reach the expected frame:\n${pane.render(width).join("\n")}`);
}

test("source preview highlights recognized code files and keeps plain text unstyled", async (t) => {
	initTheme("dark", false);
	const jsPane = await createPreview(t, "app.js", "const count = 42;\nconst label = 'hello';\n");
	const jsFrame = await waitForFrame(jsPane, (frame) =>
		stripTerminalSequences(frame[3] ?? "").includes("1 │ const count = 42;"));
	assert.ok((jsFrame[3] ?? "").includes("\x1b["), "JavaScript source line should contain ANSI syntax colors");
	assert.ok(!(jsFrame[3] ?? "").includes("\x1b[0m"), "source line must not emit a full SGR reset");
	assert.equal(stripTerminalSequences(jsFrame[3] ?? ""), " 1 │ const count = 42;");

	const txtPane = await createPreview(t, "notes.txt", "const count = 42;\n");
	const txtFrame = await waitForFrame(txtPane, (frame) => (frame[3] ?? "").includes("1 │ const count = 42;"));
	assert.equal((txtFrame[3] ?? "").includes("\x1b["), false, "plain text should not be highlighted");
});

test("source preview keeps block comment context when scrolled down and preserves highlight on horizontal scroll", async (t) => {
	initTheme("dark", false);
	const lines = [
		"/*",
		...Array.from({ length: 15 }, (_, i) => ` * comment line ${i + 1} with const keyword inside`),
		" */",
		"const longMessage = 'abcdefghijklmnopqrstuvwxyz0123456789_tail_segment';",
	];
	const pane = await createPreview(t, "commented.js", `${lines.join("\n")}\n`, 18);
	const markedFrame = await waitForFrame(pane, (frame) =>
		stripTerminalSequences(frame.join("\n")).includes("▶18 │ const longMessage"));
	const markedRow = markedFrame.find((row) => stripTerminalSequences(row).includes("▶18 │"));
	assert.ok(markedRow !== undefined, "marked line should be rendered");
	assert.ok(markedRow.startsWith("<BG>") && markedRow.endsWith("</BG>"), "marked line keeps selectedBg wrapper");
	assert.ok(markedRow.includes("\x1b["), "marked line retains syntax highlighting");
	assert.ok(!markedRow.includes("\x1b[0m"), "marked line must not break selectedBg with SGR 0");

	const commentRow = markedFrame.find((row) => stripTerminalSequences(row).includes("16 │  * comment line"));
	assert.ok(commentRow?.includes("\x1b["), "scrolled block comment line keeps comment highlighting from lookbehind");

	const wheelRight: TuiMouseEvent = {
		type: "wheel", button: "none", x: 5, y: 6, screenX: 5, screenY: 6, width, height,
		shift: false, alt: true, ctrl: false, wheelDelta: 1,
	};
	pane.handleMouse(wheelRight);
	const scrolledFrame = await waitForFrame(pane, (frame) =>
		stripTerminalSequences(frame.join("\n")).includes("tail_segment"));
	const scrolledRow = scrolledFrame.find((row) => stripTerminalSequences(row).includes("tail_segment"));
	assert.ok(scrolledRow?.includes("\x1b["), "horizontally scrolled slice keeps syntax color from line start");
});

test("formatted Markdown highlights fenced code blocks through the worker", async (t) => {
	initTheme("dark", false);
	const markdown = "# Heading\n\n```js\nconst value = 123;\n```\n";
	const pane = await createPreview(t, "guide.md", markdown);
	const frame = await waitForFrame(pane, (rows) =>
		rows.some((row) => stripTerminalSequences(row).includes("const value = 123;")));
	const codeRow = frame.find((row) => stripTerminalSequences(row).includes("const value = 123;"));
	assert.ok(codeRow !== undefined);
	// Highlighted JS should contain multiple ANSI style transitions on the same line (keyword, identifier, number).
	const sgrMatches = codeRow.match(/\x1b\[[0-9;]*m/g) ?? [];
	assert.ok(sgrMatches.length >= 4, `expected syntax-colored tokens in Markdown code block, got: ${JSON.stringify(codeRow)}`);
});

test("bounded artifact snapshots use the same Markdown layout and colors as project files", async (t) => {
	initTheme("dark", false);
	const text = "# 中文标题\n\n| Key | Value |\n| --- | --- |\n| **x** | 1 |\n\n```js\nconst x = 1;\n```\n";
	const pane = await createPreview(t, "guide.md", text);
	const containsCode = (rows: string[]) => rows.some((row) => stripTerminalSequences(row).includes("const x = 1;"));
	const project = await waitForFrame(pane, containsCode);
	const artifact = new MarkdownPreview({ text }, () => {}, (reason) => assert.fail(reason));
	t.after(() => artifact.stop());
	const bodyRows = height - 3;
	const snapshot = await waitForFrame({ render: (w) => [...artifact.render(w, bodyRows)] }, containsCode);
	assert.deepEqual(snapshot, project.slice(2, 2 + snapshot.length));
});
