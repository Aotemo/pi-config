import { type Component, hyperlink, type Token, type Tokens } from "@earendil-works/pi-tui";

type InlineRenderer = (tokens: Token[], context?: { stylePrefix: string }) => string;

const osc8Close = "\x1b]8;;\x1b\\";
// Pi 1.6.0's hyperlink() interpolates the href verbatim.
const hrefControls = /[\x00-\x1f\x7f-\x9f]/;

/** Keep matching links in Pi 1.6.0 assistant text clickable without changing terminal capabilities. */
export function createTranscriptMarkdownPatch(matches: (href: string) => boolean): {
	prepare(document: Component): void;
	dispose(): void;
} {
	const active = new Map<object, () => void>();
	let disposed = false;

	return {
		prepare(document) {
			if (disposed) return;
			// Pi 1.6.0 orders the primary document as header, resources, then chat.
			const chat = childrenOf(document)[2];
			const present = new Set<object>();
			for (const message of childrenOf(chat)) {
				if (!isRecord(message) || typeof message.updateContent !== "function" || !Array.isArray(message.markdownSlots)) continue;
				const slots: readonly unknown[] = message.markdownSlots;
				for (const slot of slots) {
					if (!isRecord(slot) || slot.kind !== "text" || !isRecord(slot.markdown)) continue;
					const markdown = slot.markdown;
					present.add(markdown);
					if (active.has(markdown)) continue;
					const restore = patchMarkdown(markdown, matches);
					if (restore) active.set(markdown, restore);
				}
			}
			for (const [markdown, restore] of active) {
				if (present.has(markdown)) continue;
				restore();
				active.delete(markdown);
			}
		},
		dispose() {
			disposed = true;
			for (const restore of active.values()) restore();
			active.clear();
		},
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function childrenOf(value: unknown): readonly unknown[] {
	return isRecord(value) && Array.isArray(value.children) ? value.children : [];
}

function patchMarkdown(markdown: Record<string, unknown>, matches: (href: string) => boolean): (() => void) | undefined {
	const { renderInlineTokens, invalidate } = markdown;
	if (typeof renderInlineTokens !== "function" || typeof invalidate !== "function" || typeof markdown.setText !== "function") return;
	const original = renderInlineTokens as InlineRenderer;
	const previous = Object.getOwnPropertyDescriptor(markdown, "renderInlineTokens");
	if (previous ? !previous.configurable : !Object.isExtensible(markdown)) return;

	let enabled = true;
	const labels = new WeakMap<Token[], Tokens.Link>();
	const render: InlineRenderer = (tokens, context) => {
		if (!enabled) return original.call(markdown, tokens, context);
		const link = labels.get(tokens);
		if (link) {
			// Equal text and href suppress Pi's plain-terminal URL suffix. If Pi emits
			// OSC 8 for the fake href, unwrap just that outer pair before linking.
			const placeholder = "pi-file-link-label";
			let label = original.call(markdown, [{ ...link, href: placeholder, text: placeholder }], context);
			const fakeOpen = hyperlink("", placeholder).slice(0, -osc8Close.length);
			if (label.startsWith(fakeOpen) && label.endsWith(osc8Close)) {
				label = label.slice(fakeOpen.length, -osc8Close.length);
			}
			return hyperlink(label, link.href) + (context?.stylePrefix ?? "");
		}

		let updated: Token[] | undefined;
		for (const [index, token] of tokens.entries()) {
			if (token.type !== "link" || typeof token.href !== "string" || typeof token.text !== "string" ||
				hrefControls.test(token.href) || !matches(token.href)) continue;
			const nested: Token[] = [];
			// Pi's inline paragraph branch recurses with its resolved style context.
			// Keep the sibling sequence and raw text intact for HTML comment spacing.
			labels.set(nested, token as Tokens.Link);
			(updated ??= tokens.slice())[index] = { type: "paragraph", raw: token.raw, text: token.text, tokens: nested };
		}
		return original.call(markdown, updated ?? tokens, context);
	};

	Object.defineProperty(markdown, "renderInlineTokens", { value: render, configurable: true, writable: true });
	invalidate.call(markdown);
	return () => {
		enabled = false;
		if (Object.getOwnPropertyDescriptor(markdown, "renderInlineTokens")?.value === render) {
			if (previous) Object.defineProperty(markdown, "renderInlineTokens", previous);
			else Reflect.deleteProperty(markdown, "renderInlineTokens");
		}
		invalidate.call(markdown);
	};
}
