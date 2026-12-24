import { tmpdir } from "node:os";
import { join } from "node:path";
import { CustomEditor, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";

export const temp = tmpdir();
const tempPrefix = join(temp, "pi-clipboard-").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const nativePattern = `${tempPrefix}[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(?:png|jpg|webp|gif)`;
const referencePattern = /\[图片(\d+)\]/g;

export type Picture = { path: string; label: string };

export function remoteImagePattern(uid: number): string {
	return `/tmp/pi-clipboard-${uid}/[a-zA-Z0-9_-]+\\.png`;
}

export class ClipboardReferences {
	private readonly byPath = new Map<string, Picture>();
	private readonly byId: Picture[] = [];
	private readonly imagePattern: RegExp;

	constructor(uid?: number) {
		const pattern = uid === undefined ? nativePattern : `${nativePattern}|${remoteImagePattern(uid)}`;
		this.imagePattern = new RegExp(pattern, process.platform === "win32" ? "gi" : "g");
	}

	private picture(path: string): Picture {
		const key = this.imagePattern.ignoreCase ? path.toLowerCase() : path;
		const existing = this.byPath.get(key);
		if (existing) return existing;
		const picture = { path, label: `图片${this.byId.length + 1}` };
		this.byPath.set(key, picture);
		this.byId.push(picture);
		return picture;
	}

	replacePath(picture: Picture, path: string): void {
		// Move the label to the new file. A later paste of the original must stay independent.
		this.byPath.delete(this.imagePattern.ignoreCase ? picture.path.toLowerCase() : picture.path);
		picture.path = path;
		this.byPath.set(this.imagePattern.ignoreCase ? path.toLowerCase() : path, picture);
	}

	list(draft: string): Picture[] {
		return [...new Set(Array.from(this.expand(draft).matchAll(this.imagePattern), (match) => this.picture(match[0])))];
	}

	collapse(text: string): string {
		return text.replace(this.imagePattern, (path) => `[${this.picture(path).label}]`);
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
