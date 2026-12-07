import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openProjectFile } from "../src/project-files.js";
import { NonTextFile, TextDocument } from "../src/text-document.js";

async function documentFixture(t: TestContext, contents: string | Buffer): Promise<TextDocument> {
	const directory = await realpath(await mkdtemp(join(tmpdir(), "pi-project-text-")));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const file = join(directory, "sample.txt");
	await writeFile(file, contents);
	const document = new TextDocument(await openProjectFile(directory, file));
	t.after(() => document.close());
	return document;
}

test("locates an exact deep line beyond 256 KiB and reads only its viewport", async (t) => {
	const content = Array.from({ length: 25_000 }, (_, i) => `row ${i + 1} 验证记录\r\n`).join("");
	const document = await documentFixture(t, content);
	const signal = new AbortController().signal;
	await document.scan(signal, () => undefined);
	assert.ok(document.scannedBytes > 256 * 1024);
	assert.equal(document.availableLines, 25_001);
	assert.deepEqual(await document.readWindow(22_000, 2, 0, 40, signal), [
		"row 22000 验证记录", "row 22001 验证记录",
	]);
});

test("can read a horizontal slice of a line longer than a chunk, with split UTF-8", async (t) => {
	const prefix = "x".repeat(65_535);
	const document = await documentFixture(t, `${prefix}验证记录\nnext line\n`);
	const signal = new AbortController().signal;
	await document.scan(signal, () => undefined);
	assert.deepEqual(await document.readWindow(1, 1, prefix.length, 4, signal), ["验证记录"]);
	assert.deepEqual(await document.readWindow(2, 1, 5, 10, signal), ["line"]);
});

test("cancellation stops scanning and leaves the loaded prefix readable", async (t) => {
	const document = await documentFixture(t, "first\n".repeat(200_000));
	const scan = new AbortController();
	await assert.rejects(document.scan(scan.signal, () => scan.abort()), { name: "AbortError" });
	assert.equal(document.complete, false);
	assert.ok(document.scannedBytes > 0 && document.scannedBytes < 256 * 1024);
	assert.deepEqual(await document.readWindow(1, 2, 0, 30, new AbortController().signal), ["first", "first"]);
});

test("metadata-only errors are raised for binary and invalid UTF-8", async (t) => {
	for (const bytes of [Buffer.from("data\0second"), Buffer.from([0xf0, 0x9f, 0x92]), Buffer.from("%PDF-1.7")]) {
		const document = await documentFixture(t, bytes);
		await assert.rejects(document.scan(new AbortController().signal, () => undefined), NonTextFile);
	}
});
