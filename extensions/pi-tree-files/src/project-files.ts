import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export type FileReference = { path: string; line?: number };
export type ProjectEntry = {
  name: string;
  path: string;
  kind: "directory" | "symlink" | "file" | "other";
};
export type OpenedProjectFile = { handle: FileHandle; size: number; realPath: string };

const execFileAsync = promisify(execFile);

export async function discoverRoot(cwd: string): Promise<string> {
  const directory = await realpath(cwd);
  let topLevel: string;
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
      cwd: directory,
      encoding: "utf8",
    });
    topLevel = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  } catch {
    return directory;
  }
  return realpath(topLevel);
}

function parseLine(value: string): number {
  const line = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(line) || line < 1) {
    throw new Error("Invalid file line number: use a positive safe integer (for example, #L42).");
  }
  return line;
}

export function parseTranscriptFileLink(url: string): FileReference | undefined {
  const href = url.trim();
  if (!href || href.startsWith("#") || href.startsWith("//") || href.startsWith("\\\\")) {
    return undefined;
  }

  const scheme = /^[a-z][a-z\d+.-]*:/i.exec(href)?.[0].toLowerCase();
  const drivePath = sep === "\\" && /^[a-z]:[/\\]/i.test(href);
  // name.ext:42 is the bare file-and-line form. Use ./name:42 to disambiguate extensionless basenames from URI schemes.
  const basenameWithLine = /^[^:/\\#]+\.[^:/\\#]+:-?\d+(?:#.*)?$/.test(href);
  if (scheme && scheme !== "file:" && !drivePath && !basenameWithLine) return undefined;

  const fragment = href.indexOf("#");
  let pathname = fragment === -1 ? href : href.slice(0, fragment);
  let line: number | undefined;
  if (fragment !== -1) {
    const suffix = href.slice(fragment + 1);
    line = parseLine(suffix.startsWith("L") ? suffix.slice(1) : "");
  }

  let filePrefix: string | undefined;
  if (scheme === "file:") {
    const match = /^file:\/\/([^/]*)(\/.*)$/is.exec(pathname);
    if (!match || /[?\\\u0000-\u001f]/.test(pathname)) {
      throw new Error("Malformed file URL: expected file:///path or file://localhost/path.");
    }
    const authority = match[1] ?? "";
    const filePath = match[2]!;
    if (authority && authority.toLowerCase() !== "localhost") {
      throw new Error("Remote file URLs are not supported; use a local file URL.");
    }
    if (filePath.startsWith("//")) {
      throw new Error("Malformed file URL: expected a local absolute path.");
    }
    filePrefix = `file://${authority}`;
    pathname = filePath;
  }

  const separator = Math.max(pathname.lastIndexOf("/"), sep === "\\" ? pathname.lastIndexOf("\\") : -1);
  const colon = pathname.lastIndexOf(":");
  const driveColon = sep === "\\" && filePrefix !== undefined && /^\/[a-z]:$/i.test(pathname);
  if (colon > separator && !driveColon) {
    if (line !== undefined) throw new Error("Use only one file line suffix: #L42 or :42.");
    line = parseLine(pathname.slice(colon + 1));
    pathname = pathname.slice(0, colon);
  }

  let path: string;
  try {
    path = filePrefix === undefined
      ? decodeURIComponent(pathname)
      : fileURLToPath(`${filePrefix}${pathname}`);
  } catch {
    throw new Error(filePrefix === undefined ? "Malformed percent encoding in file link." : "Malformed local file URL.");
  }
  if (!path || path.includes("\0")) throw new Error("Invalid path in file link.");
  return line === undefined ? { path } : { path, line };
}

function isGitMetadata(name: string): boolean {
  return name.toLowerCase() === ".git";
}

function rejectGitComponents(path: string): void {
  const components = path.split(sep === "\\" ? /[/\\]/ : "/");
  if (components.some(isGitMetadata)) throw new Error("Access to .git metadata is not allowed.");
}

function projectRelative(root: string, path: string): string {
  const fromRoot = relative(root, path);
  if (isAbsolute(fromRoot) || fromRoot === ".." || fromRoot.startsWith(`..${sep}`)) {
    throw new Error("Path is outside the project root.");
  }
  rejectGitComponents(fromRoot);
  return fromRoot;
}

function checkedPath(root: string, candidate: string): string {
  // Reject metadata even if normalization would remove that component.
  rejectGitComponents(isAbsolute(candidate) && candidate.startsWith(`${root}${root.endsWith(sep) ? "" : sep}`)
    ? candidate.slice(root.length)
    : candidate);
  const path = resolve(candidate);
  projectRelative(root, path);
  return path;
}

async function checkedDirectory(root: string, directory: string): Promise<void> {
  const fromRoot = projectRelative(root, directory);
  let path = root;
  for (const component of fromRoot ? fromRoot.split(sep) : []) {
    path = join(path, component);
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error("Directory symlinks cannot be expanded.");
    if (!info.isDirectory()) throw new Error("Not a project directory.");
  }
  const actual = await realpath(directory);
  projectRelative(root, actual);
  if (actual !== directory) throw new Error("Directory symlinks cannot be expanded.");
}

export async function listProjectDirectory(root: string, directory: string): Promise<ProjectEntry[]> {
  const path = checkedPath(root, directory);
  await checkedDirectory(root, path);
  const dirents = await readdir(path, { withFileTypes: true });
  await checkedDirectory(root, path);
  const entries: ProjectEntry[] = dirents.filter((entry) => !isGitMetadata(entry.name)).map((entry) => ({
    name: entry.name,
    path: join(path, entry.name),
    kind: entry.isDirectory() ? "directory"
      : entry.isSymbolicLink() ? "symlink"
      : entry.isFile() ? "file"
      : "other",
  }));
  return entries.sort((a, b) => {
    const byKind = Number(b.kind === "directory") - Number(a.kind === "directory");
    return byKind || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  });
}

async function resolveProjectFile(root: string, path: string): Promise<string> {
  const actual = await realpath(path);
  projectRelative(root, actual);
  return actual;
}

export async function openProjectFile(root: string, candidate: string): Promise<OpenedProjectFile> {
  // Canonical paths decide the file boundary: /var/project and /private/var/project can be the same tree.
  rejectGitComponents(candidate);
  const path = resolve(candidate);
  const actual = await resolveProjectFile(root, path);
  const expected = await stat(actual, { bigint: true });
  if (!expected.isFile()) throw new Error("Only regular project files can be opened.");

  // No-follow guards the final component; nonblocking avoids hanging on a swapped FIFO.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
    | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0);
  const handle = await open(actual, flags);
  try {
    const opened = await handle.stat({ bigint: true });
    const rechecked = await resolveProjectFile(root, path);
    const current = await stat(rechecked, { bigint: true });
    if (!opened.isFile() || !current.isFile() || rechecked !== actual
      || opened.dev !== expected.dev || opened.ino !== expected.ino
      || opened.dev !== current.dev || opened.ino !== current.ino) {
      throw new Error("Project file changed while it was being opened.");
    }
    return { handle, size: Number(opened.size), realPath: actual };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
