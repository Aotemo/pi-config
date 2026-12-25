import type { MarkdownTheme } from "@earendil-works/pi-tui";

export const STYLE_KEYS = [
	"heading", "link", "linkUrl", "code", "codeBlock", "codeBlockBorder", "quote", "quoteBorder",
	"hr", "listBullet", "bold", "italic", "strikethrough", "underline",
] as const satisfies readonly (keyof MarkdownTheme)[];

/** Workers reopen project files, but receive already-validated text for agent artifacts. */
export type MarkdownInput = { root: string; path: string } | { text: string };

export type MarkdownInit = MarkdownInput & {
	styles: Record<(typeof STYLE_KEYS)[number], [prefix: string, suffix: string]>;
	heapMB: number;
};

export type MarkdownRequest = { width: number; offset: number; rows: number };
export type MarkdownHighlightBlock = { key: string; code: string; lang: string };
export type MarkdownHighlightResult = { key: string; lines?: string[] };
export type MarkdownHostMessage =
	| { type: "page"; request: MarkdownRequest }
	| { type: "highlighted"; results: readonly MarkdownHighlightResult[] };
export type MarkdownReply =
	| { type: "page"; request: MarkdownRequest; total: number; lines: readonly string[] }
	| { type: "highlight"; blocks: readonly MarkdownHighlightBlock[] }
	| { type: "source-only"; reason: string };
