import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Container, getCapabilities, getOsc8LinkAtColumn, Markdown, type MarkdownTheme, setCapabilities,
	stripTerminalSequences,
} from "@earendil-works/pi-tui";
import { createTranscriptMarkdownPatch } from "../src/transcript-markdown.js";

const same = (part: string) => part;
const theme: MarkdownTheme = {
	heading: same, link: same, linkUrl: same, code: same, codeBlock: same, codeBlockBorder: same,
	quote: same, quoteBorder: same, hr: same, listBullet: same, bold: same, italic: same,
	strikethrough: same, underline: same,
};

for (const hyperlinks of [false, true]) {
	test(`matches only assistant project links and restores Pi rendering (native hyperlinks: ${hyperlinks})`, (t) => {
		const caps = getCapabilities();
		setCapabilities({ ...caps, hyperlinks });
		t.after(() => setCapabilities(caps));
		const href = "docs/report.md#L42";
		const markdown = new Markdown(`[**报告**](${href}) [web](https://example.invalid)`, 0, 0, theme);
		const thinking = new Markdown(`[hidden](${href})`, 0, 0, theme);
		const message = Object.assign(new Container(), {
			updateContent() {},
			markdownSlots: [{ kind: "text", markdown }, { kind: "thinking", markdown: thinking }],
		});
		const chat = new Container();
		chat.addChild(message);
		const document = new Container();
		document.addChild(new Container());
		document.addChild(new Container());
		document.addChild(chat);
		const original = markdown.render(70)[0] ?? "";
		const untouched = thinking.render(70)[0];
		const patch = createTranscriptMarkdownPatch((url) => url === href);
		t.after(() => patch.dispose());
		patch.prepare(document);
		patch.prepare(document);
		const line = markdown.render(70)[0] ?? "";
		assert.equal(getOsc8LinkAtColumn(line, 0), href);
		assert.equal(getOsc8LinkAtColumn(line, 5), hyperlinks ? "https://example.invalid" : undefined);
		assert.match(stripTerminalSequences(line), hyperlinks ? /^报告 web\s*$/ : /^报告 web \(https:\/\/example.invalid\)\s*$/);
		assert.equal(thinking.render(70)[0], untouched);
		patch.dispose();
		assert.equal(markdown.render(70)[0], original);
	});
}
