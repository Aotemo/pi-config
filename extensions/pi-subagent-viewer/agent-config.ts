import { readFile, writeFile } from "node:fs/promises";
import { parseFrontmatter, withFileMutationQueue } from "@earendil-works/pi-coding-agent";

/** An omitted key is left alone; `null` removes it. */
export interface AgentChanges {
	/** Frontmatter `model:`. Removing it makes the agent inherit the dispatching model. */
	model?: string | null;
	/** Frontmatter `tools:`. Removing it gives the agent the default tool set. */
	tools?: string[] | null;
}

const KEY = /^([A-Za-z0-9_-]+)\s*:/;

function setKey(block: string[], key: string, value: string | undefined): string[] {
	const next = [...block];
	const index = next.findIndex((line) => KEY.exec(line)?.[1] === key);
	if (value === undefined) {
		if (index >= 0) next.splice(index, 1);
		return next;
	}
	const line = `${key}: ${value}`;
	if (index >= 0) next[index] = line;
	else next.push(line);
	return next;
}

/**
 * Edit an agent definition's frontmatter in place.
 *
 * Only the requested keys change; comments, key order, and the prompt body stay
 * as they are. The name is re-checked so a stale viewer row cannot edit a file
 * that now describes a different agent. The next launch of that agent picks the
 * change up; a running subagent keeps its flags.
 */
export async function updateAgentDefinition(filePath: string, expectedName: string, changes: AgentChanges): Promise<void> {
	await withFileMutationQueue(filePath, async () => {
		const content = await readFile(filePath, "utf8");
		const model = changes.model === null ? undefined : changes.model;
		const tools = changes.tools === null || changes.tools?.length === 0 ? undefined : changes.tools;
		const lines = content.split("\n");
		const opening = lines.findIndex((line) => line.trim() !== "");
		const closing = opening >= 0 && lines[opening]?.trim() === "---"
			? lines.findIndex((line, index) => index > opening && line.trim() === "---")
			: -1;
		if (closing < 0) throw new Error(`${filePath} 不是带 frontmatter 的 agent 定义，未修改`);
		const { frontmatter } = parseFrontmatter<Record<string, unknown>>(content);
		if (frontmatter.name !== expectedName) {
			throw new Error(`${filePath} 里的 agent 名是 "${String(frontmatter.name)}"，不是 "${expectedName}"，未修改`);
		}
		let block = lines.slice(opening + 1, closing);
		if (changes.model !== undefined) block = setKey(block, "model", model);
		if (changes.tools !== undefined) block = setKey(block, "tools", tools?.join(", "));
		const updated = [...lines.slice(0, opening + 1), ...block, ...lines.slice(closing)].join("\n");
		if (updated !== content) await writeFile(filePath, updated, "utf8");
	});
}
