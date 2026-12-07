import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { ProjectFilesPane } from "../src/pane.js";

const width = 50;
const height = 11;
const wheelDown: TuiMouseEvent = {
	type: "wheel", button: "none", x: 5, y: 6, screenX: 5, screenY: 6, width, height,
	shift: false, alt: false, ctrl: false, wheelDelta: 12,
};

async function createPreview(t: TestContext, name: string, contents: string): Promise<ProjectFilesPane> {
	const cwd = await mkdtemp(join(tmpdir(), "pi-files-scroll-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	await writeFile(join(cwd, name), contents);
	const pane = new ProjectFilesPane({ terminal: { rows: height }, requestRender() {} }, {
		fg: (_color, text) => text,
		bg: (_color, text) => text,
	}, getKeybindings(), cwd, { focusEditor() {}, notify() {} });
	t.after(() => pane.dispose());
	pane.openReference({ path: name });
	return pane;
}

async function waitForFrame(pane: ProjectFilesPane, matches: (frame: string[]) => boolean): Promise<string[]> {
	for (let attempt = 0; attempt < 200; attempt++) {
		const frame = pane.render(width);
		if (matches(frame)) return frame;
		await wait(10);
	}
	assert.fail(`Preview did not reach the expected frame:\n${pane.render(width).join("\n")}`);
}

test("scrolling source keeps the previous body and line numbers until the new read completes", async (t) => {
	const contents = Array.from({ length: 40 }, (_, i) => `source-row-${i + 1}`).join("\n");
	const pane = await createPreview(t, "file.txt", contents);
	const before = await waitForFrame(pane, (frame) => frame[3]?.includes("1 │ source-row-1") === true);
	assert.deepEqual(pane.handleMouse(wheelDown), { handled: true, render: false });
	// No asynchronous read can complete before this render. This is the frame that used to be blank.
	assert.deepEqual(pane.render(width), before);
	await waitForFrame(pane, (frame) => frame[3]?.includes("13 │ source-row-13") === true);
});

test("scrolling formatted Markdown keeps content and loading controls stable between worker pages", async (t) => {
	initTheme("dark", false);
	const contents = Array.from({ length: 40 }, (_, i) => `paragraph-${i + 1}`).join("\n\n");
	const pane = await createPreview(t, "file.md", contents);
	assert.ok(pane.render(width)[0]?.includes("[取消]"), "initial file load is still cancellable");
	const before = await waitForFrame(pane, (frame) =>
		frame[2]?.includes("paragraph-1") === true && !frame[0]?.includes("[取消]"));
	pane.handleMouse(wheelDown);
	assert.deepEqual(pane.render(width), before, "worker request must not change visible content or status");
	assert.deepEqual(pane.render(width), before, "in-flight worker request must not show a Cancel button");
	const after = await waitForFrame(pane, (frame) => frame[2] !== before[2]);
	assert.match(after[2] ?? "", /paragraph-/);
	assert.equal(after[0], before[0]);
	assert.equal(after.at(-1), before.at(-1));
});
