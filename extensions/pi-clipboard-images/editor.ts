import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomEditor, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";

export const temp = tmpdir();
const tempPrefix = join(temp, "pi-clipboard-").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const imagePattern = new RegExp(
	`${tempPrefix}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(?:png|jpg|webp|gif))`,
	"gi",
);
const referencePattern = /\[图片(\d+)\]/g;

export type Picture = { path: string; label: string };

export class ClipboardReferences {
	private readonly byName = new Map<string, Picture>();
	private readonly byId: Picture[] = [];

	private picture(name: string): Picture {
		const key = name.toLowerCase();
		const existing = this.byName.get(key);
		if (existing) return existing;
		const picture = { path: join(temp, `pi-clipboard-${name}`), label: `图片${this.byId.length + 1}` };
		this.byName.set(key, picture);
		this.byId.push(picture);
		return picture;
	}

	list(draft: string): Picture[] {
		return [...new Set(Array.from(draft.matchAll(imagePattern), (match) => this.picture(match[1]!)))];
	}

	collapse(text: string): string {
		return text.replace(imagePattern, (_path, name: string) => `[${this.picture(name).label}]`);
	}

	expand(text: string): string {
		return text.replace(referencePattern, (token, id: string) => this.byId[Number(id) - 1]?.path ?? token);
	}
}

export class ClipboardEditor extends CustomEditor {
	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, private readonly references: ClipboardReferences) {
		super(tui, theme, keybindings, { embedWorkingStatus: true });
	}

	override insertTextAtCursor(text: string): void {
		super.insertTextAtCursor(this.references.collapse(text));
	}

	override setText(text: string): void {
		super.setText(this.references.collapse(text));
	}

	override addToHistory(text: string): void {
		super.addToHistory(this.references.collapse(text));
	}

	override getExpandedText(): string {
		return this.references.expand(super.getExpandedText());
	}

	override handleInput(data: string): void {
		// The editor submits directly to onSubmit rather than calling getExpandedText().
		const submit = this.onSubmit;
		if (!submit) {
			super.handleInput(data);
			return;
		}
		this.onSubmit = (text) => submit(this.references.expand(text));
		try {
			super.handleInput(data);
		} finally {
			this.onSubmit = submit;
		}
	}
}
