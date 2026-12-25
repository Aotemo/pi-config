import { getLanguageFromPath, highlightCode, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type PreviewTheme = Pick<Theme, "fg" | "bg">;
export type PreviewButton = { label: string; run: () => void; tone?: ThemeColor };
export type ButtonSpan = { from: number; to: number; run: () => void };

export type SourcePage = {
	lines: readonly string[];
	firstLine: number;
	rows: number;
	sliceColumn: number;
	highlighted: boolean;
};

// Reset foreground and attributes without clearing the background on marked lines.
const ANSI_STYLE_RESET = "\x1b[22;23;24;39m";
const EXTRA_EXT_LANGUAGES: Readonly<Record<string, string>> = {
	mts: "typescript",
	cts: "typescript",
	jsonc: "json",
	svg: "xml",
	plist: "xml",
	diff: "diff",
	patch: "diff",
	ini: "ini",
};

export function isMarkdownPath(path: string): boolean {
	return /\.(?:md|markdown|mdown|mkd)$/i.test(path);
}

export function languageForPath(path: string): string | undefined {
	const ext = path.split(".").pop()?.toLowerCase() ?? "";
	return getLanguageFromPath(path) ?? (Object.hasOwn(EXTRA_EXT_LANGUAGES, ext) ? EXTRA_EXT_LANGUAGES[ext] : undefined);
}

export function highlightSourceLines(
	lines: readonly string[],
	lang: string | undefined,
): Pick<SourcePage, "lines" | "highlighted"> {
	if (lang && lines.length) {
		try {
			const highlighted = highlightCode(lines.join("\n"), lang);
			if (highlighted.length === lines.length) return { lines: highlighted, highlighted: true };
		} catch {
			// Fall back to plain source when the global theme is unavailable.
		}
	}
	return { lines, highlighted: false };
}

export function paintSelectedRow(text: string, width: number, theme: PreviewTheme): string {
	const line = truncateToWidth(text, width);
	return theme.bg("selectedBg", line + " ".repeat(Math.max(0, width - visibleWidth(line))));
}

export function renderSourcePage(
	page: SourcePage,
	width: number,
	rows: number,
	theme: PreviewTheme,
	markedLine?: number,
): string[] {
	const numberWidth = String(page.firstLine + page.rows - 1).length;
	return page.lines.slice(0, rows).map((line, index) => {
		const number = page.firstLine + index;
		const marker = number === markedLine ? "▶" : " ";
		const prefix = `${marker}${String(number).padStart(numberWidth)} │ `;
		const contentWidth = Math.max(1, width - visibleWidth(prefix));
		const sliced = sliceByColumn(line, page.sliceColumn, contentWidth, true);
		const content = page.highlighted && sliced.includes("\x1b") ? sliced + ANSI_STYLE_RESET : sliced;
		return number === markedLine
			? paintSelectedRow(prefix + content, width, theme)
			: theme.fg("dim", prefix) + content;
	});
}

export function horizontalScrollStep(width: number): number {
	return Math.max(1, Math.floor((width - 12) / 2));
}

/** Pin the buttons to the last column while keeping click spans in terminal cells. */
export function previewToolbar(
	title: string,
	buttons: readonly PreviewButton[],
	width: number,
	theme: PreviewTheme,
): { line: string; spans: ButtonSpan[] } {
	const shown: { text: string; tone: ThemeColor; run: () => void }[] = [];
	let buttonsWidth = 0;
	for (const { label, tone, run } of buttons) {
		const text = `[${label}]`;
		const total = (buttonsWidth ? buttonsWidth + 1 : 0) + visibleWidth(text);
		if (total > width) break;
		shown.push({ text, tone: tone ?? "accent", run });
		buttonsWidth = total;
	}
	const titleText = truncateToWidth(title, Math.max(0, width - 1 - buttonsWidth));
	const titleWidth = visibleWidth(titleText);
	let column = width - buttonsWidth;
	let line = titleText + " ".repeat(Math.max(0, column - titleWidth));
	const spans: ButtonSpan[] = [];
	for (const [index, { text, tone, run }] of shown.entries()) {
		if (index > 0) {
			line += " ";
			column++;
		}
		const to = column + visibleWidth(text);
		line += theme.fg(tone, text);
		spans.push({ from: column, to, run });
		column = to;
	}
	return { line, spans };
}
