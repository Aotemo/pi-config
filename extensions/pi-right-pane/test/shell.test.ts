import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { registerRightPaneTab, type RightPaneView } from "../src/registry.js";
import { RightPaneShell } from "../src/shell.js";

const theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
} as unknown as Theme;

function fakeTui(rows = 6, columns = 40): TUI {
	return {
		terminal: { rows, columns },
		requestRender() {},
	} as unknown as TUI;
}

test("the tab bar hosts one tab per registration and routes Tab between them", (t) => {
	const input: string[] = [];
	let disposed = 0;
	const view = (id: string): RightPaneView => ({
		render: () => [` body of ${id} `],
		handleInput: (data) => input.push(`${id}:${data}`),
		invalidate() {},
		dispose: () => { disposed++; },
	});
	const disposeA = registerRightPaneTab({ id: "alpha", title: "alpha", order: 1, create: () => view("alpha") });
	const disposeB = registerRightPaneTab({ id: "beta", title: "beta", order: 2, create: () => view("beta") });
	t.after(() => { disposeA(); disposeB(); });

	let closed = 0;
	const shell = new RightPaneShell(fakeTui(), theme, {
		matches: (data, action) => action === "tui.input.tab" && data === "\t",
	}, {
		tui: fakeTui(),
		theme,
		cwd: "/tmp",
		keys: { matches: () => false },
		focusEditor() {},
		close() { closed++; },
		requestRender() {},
		notify() {},
	});
	t.after(() => shell.dispose());

	shell.show("alpha");
	const frame = shell.render(30);
	assert.equal(frame.length, 6);
	assert.match(frame[0] ?? "", /alpha/);
	assert.match(frame[0] ?? "", /beta/);
	assert.match(frame[0] ?? "", /\[关闭\]/);
	assert.equal(frame[1], " body of alpha ");

	shell.handleInput("\t");
	assert.equal(shell.active(), "beta");
	assert.equal(shell.render(30)[1], " body of beta ");

	shell.handleInput("x");
	assert.deepEqual(input, ["beta:x"]);

	// A view that edits text keeps Tab for itself.
	shell.handleInput("\t");
	assert.equal(shell.active(), "alpha");

	shell.handleMouse({
		type: "click", button: "left", x: 30 - 4, y: 0, screenX: 30 - 4, screenY: 0,
		width: 30, height: 6, shift: false, alt: false, ctrl: false,
	});
	assert.equal(closed, 1);
});

test("a view that wants keys receives Tab and the host stops cycling", (t) => {
	const input: string[] = [];
	const dispose = registerRightPaneTab({
		id: "composer",
		title: "composer",
		create: () => ({
			render: () => [" typing "],
			wantsKeys: () => true,
			handleInput: (data) => input.push(data),
			invalidate() {},
		}),
	});
	t.after(dispose);
	const shell = new RightPaneShell(fakeTui(), theme, {
		matches: (data, action) => action === "tui.input.tab" && data === "\t",
	}, {
		tui: fakeTui(),
		theme,
		cwd: "/tmp",
		keys: { matches: () => false },
		focusEditor() {},
		close() {},
		requestRender() {},
		notify() {},
	});
	t.after(() => shell.dispose());
	shell.show("composer");
	shell.handleInput("\t");
	assert.deepEqual(input, ["\t"]);
});
