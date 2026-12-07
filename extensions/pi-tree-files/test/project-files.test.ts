import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  discoverRoot,
  listProjectDirectory,
  openProjectFile,
  parseTranscriptFileLink,
} from "../src/project-files.js";

const execFileAsync = promisify(execFile);

async function fixture(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-tree-files-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return realpath(directory);
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

test("discoverRoot uses a Git worktree root and canonicalizes a non-Git cwd", async (t) => {
  const base = await fixture(t);
  const repo = join(base, "repo");
  const worktree = join(base, "linked worktree");
  const plain = join(base, "plain");
  const alias = join(base, "alias");
  await mkdir(repo);
  await mkdir(plain);
  await symlink(plain, alias, "junction");
  assert.equal(await discoverRoot(alias), plain);

  await git(repo, "init", "--template=");
  await git(repo, "-c", "user.name=Tester", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Fixture");
  await git(repo, "worktree", "add", "--detach", worktree);
  const nested = join(worktree, "nested");
  await mkdir(nested);
  assert.equal(await discoverRoot(nested), worktree);
  assert.equal(await discoverRoot(repo), repo);
  assert.deepEqual((await listProjectDirectory(worktree, worktree)).map(({ name }) => name), ["nested"]);
});

test("lists one directory at a time, including dotfiles and ignored files but not .git", async (t) => {
  const root = await fixture(t);
  await git(root, "init", "--template=");
  await mkdir(join(root, ".hidden"));
  await mkdir(join(root, "src"));
  await mkdir(join(root, "src", ".git"));
  await writeFile(join(root, ".env"), "value");
  await writeFile(join(root, ".gitignore"), "build.log\n");
  await writeFile(join(root, "build.log"), "ignored");
  await writeFile(join(root, "src", "index.ts"), "export {};\n");

  assert.deepEqual(await listProjectDirectory(root, root), [
    { name: ".hidden", path: join(root, ".hidden"), kind: "directory" },
    { name: "src", path: join(root, "src"), kind: "directory" },
    { name: ".env", path: join(root, ".env"), kind: "file" },
    { name: ".gitignore", path: join(root, ".gitignore"), kind: "file" },
    { name: "build.log", path: join(root, "build.log"), kind: "file" },
  ]);
  assert.deepEqual(await listProjectDirectory(root, join(root, "src")), [
    { name: "index.ts", path: join(root, "src", "index.ts"), kind: "file" },
  ]);
  await writeFile(join(root, "src", "new.txt"), "new");
  assert.deepEqual((await listProjectDirectory(root, join(root, "src"))).map(({ name }) => name), [
    "index.ts", "new.txt",
  ]);
  await assert.rejects(listProjectDirectory(root, join(root, "src", ".git")), /\.git metadata/);
  await assert.rejects(openProjectFile(root, join(root, ".git", "config")), /\.git metadata/);
});

test("does not expand directory symlinks or open escaping and metadata symlinks", async (t) => {
  const base = await fixture(t);
  const root = join(base, "project");
  const outside = join(base, "project-other");
  const localDir = join(root, "src");
  const target = join(localDir, "data.txt");
  await mkdir(join(localDir, "nested"), { recursive: true });
  await mkdir(outside);
  await mkdir(join(root, ".git"));
  await writeFile(join(root, ".git", "config"), "metadata");
  await writeFile(join(outside, "data.txt"), "outside");
  await writeFile(target, "é\n");
  await symlink(localDir, join(root, "local-dir"), "junction");
  await symlink(outside, join(root, "outside-dir"), "junction");
  await symlink(target, join(root, "local-file"), "file");
  await symlink(join(outside, "data.txt"), join(root, "outside-file"), "file");
  await symlink(join(root, ".git", "config"), join(root, "metadata-file"), "file");
  await symlink(join(root, "missing"), join(root, "dangling"), "file");

  const entries = await listProjectDirectory(root, root);
  assert.deepEqual(entries.map(({ name, kind }) => [name, kind]), [
    ["src", "directory"],
    ["dangling", "symlink"],
    ["local-dir", "symlink"],
    ["local-file", "symlink"],
    ["metadata-file", "symlink"],
    ["outside-dir", "symlink"],
    ["outside-file", "symlink"],
  ]);
  await assert.rejects(listProjectDirectory(root, outside), /outside the project root/);
  await assert.rejects(listProjectDirectory(root, join(root, "local-dir")), /symlinks/);
  await assert.rejects(listProjectDirectory(root, join(root, "local-dir", "nested")), /symlinks/);
  await assert.rejects(listProjectDirectory(root, join(root, "outside-dir")), /symlinks|outside/);
  await assert.rejects(openProjectFile(root, join(root, "outside-dir", "data.txt")), /outside the project root/);
  await assert.rejects(openProjectFile(root, join(root, "outside-file")), /outside the project root/);
  await assert.rejects(openProjectFile(root, join(outside, "data.txt")), /outside the project root/);
  await assert.rejects(openProjectFile(root, join(root, "metadata-file")), /\.git metadata/);
  await assert.rejects(openProjectFile(root, join(root, "dangling")), { code: "ENOENT" });
  await assert.rejects(openProjectFile(root, localDir), /regular project files/);

  const rootAlias = join(base, "project-alias");
  await symlink(root, rootAlias, "junction");
  for (const candidate of [target, join(root, "local-file"), join(rootAlias, "src", "data.txt")]) {
    const { handle, realPath, size } = await openProjectFile(root, candidate);
    try {
      assert.equal(realPath, target);
      assert.equal(size, 3);
      assert.equal(await handle.readFile("utf8"), "é\n");
    } finally {
      await handle.close();
    }
  }
});

test("classifies a FIFO as other and rejects it without reading", {
  skip: process.platform === "win32",
  timeout: 5_000,
}, async (t) => {
  const root = await fixture(t);
  const fifo = join(root, "pipe");
  await execFileAsync("mkfifo", [fifo]);
  assert.deepEqual(await listProjectDirectory(root, root), [{ name: "pipe", path: fifo, kind: "other" }]);
  await assert.rejects(openProjectFile(root, fifo), /regular project files/);
});

test("parses local, encoded, and line-qualified Markdown hrefs", () => {
  const parse = parseTranscriptFileLink;
  assert.deepEqual(parse("README"), { path: "README" });
  assert.deepEqual(parse("README.md#L42"), { path: "README.md", line: 42 });
  assert.deepEqual(parse("README.md:42"), { path: "README.md", line: 42 });
  assert.deepEqual(parse("./README:42"), { path: "./README", line: 42 });
  assert.deepEqual(parse("src/index.ts:1"), { path: "src/index.ts", line: 1 });
  assert.deepEqual(parse("src/a%20b%23c%3A1.txt#L2"), { path: "src/a b#c:1.txt", line: 2 });
  const absolute = resolve("src", "file.txt");
  assert.deepEqual(parse(`${absolute}:14`), { path: absolute, line: 14 });
  const filePath = resolve("src", "a b#c.txt");
  const href = pathToFileURL(filePath).href;
  assert.deepEqual(parse(`${href}#L14`), { path: filePath, line: 14 });
  assert.deepEqual(parse(`${href.replace("file:///", "file://localhost/")}:5`), { path: filePath, line: 5 });
  assert.deepEqual(parse("README#L9007199254740991"), { path: "README", line: Number.MAX_SAFE_INTEGER });
});

test("does not treat anchors or non-file URL schemes as file paths", () => {
  for (const href of ["", "#L42", "#heading", "http://example.test/a:10", "HTTPS://example.test/b#L0",
    "//example.test/src/index.ts", "mailto:person@example.test", "data:text/plain,abc", "vscode:42",
    "custom.scheme:action", "custom.scheme://host/path:42", "ssh://host/path#L42"]) {
    assert.equal(parseTranscriptFileLink(href), undefined, href);
  }
});

test("reports invalid line suffixes, malformed local URLs, and remote file URLs", () => {
  const parse = parseTranscriptFileLink;
  for (const href of ["a#L0", "a#L-1", "a#L", "a#L1.5", "a#other", "./a:abc", "./a:0", "./a:9007199254740992"]) {
    assert.throws(() => parse(href), /Invalid file line number/, href);
  }
  assert.throws(() => parse("./a:4#L5"), /only one file line suffix/);
  for (const href of ["file:/tmp/a", "file://", "file:///tmp/%not-encoded", "file:///tmp/a?query"]) {
    assert.throws(() => parse(href), /Malformed .*file URL/, href);
  }
  assert.throws(() => parse("file://host/path"), /Remote file URLs/);
  assert.throws(() => parse("a%ZZ"), /percent encoding/);
  assert.throws(() => parse("a%00"), /Invalid path/);
});
