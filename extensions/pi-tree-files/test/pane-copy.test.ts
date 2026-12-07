import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { getKeybindings, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { ProjectFilesPane } from "../src/pane.js";

const width = 50;
const height = 9;

async function createTree(t: TestContext, messages: string[]): Promise<ProjectFilesPane> {
	const cwd = await mkdtemp(join(tmpdir(), "pi-files-copy-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	await writeFile(join(cwd, "alpha.txt"), "a\n");
	const pane = new ProjectFilesPane({ terminal: { rows: height }, requestRender() {} }, {
		fg: (_color, text) => text,
		bg: (_color, text) => text,
	}, getKeybindings(), cwd, { focusEditor() {}, notify(message) { messages.push(message); } });
	t.after(() => pane.dispose());
	pane.resize(width, height - 1);
	pane.activate();
	return pane;
}

async function waitForRow(pane: ProjectFilesPane, name: string): Promise<number> {
	for (let attempt = 0; attempt < 200; attempt++) {
		const y = pane.render(width).findIndex((line) => line.includes(name));
		if (y >= 0) return y;
		await wait(10);
	}
	assert.fail(`Tree did not show ${name}:\n${pane.render(width).join("\n")}`);
}

test("a right-button press from horizontal trackpad scrolling does not copy", async (t) => {
	const messages: string[] = [];
	const pane = await createTree(t, messages);
	const y = await waitForRow(pane, "alpha.txt");
	const press: TuiMouseEvent = {
		type: "press", button: "right", x: 4, y, screenX: 4, screenY: y, width, height,
		shift: false, alt: false, ctrl: false,
	};
	// Pi decodes a horizontal wheel tick as a right press with no release, so a press alone must not copy.
	assert.deepEqual(pane.handleMouse(press), { handled: true, render: false });
	await wait(50);
	assert.deepEqual(messages, []);
});
