import type { Theme } from "@earendil-works/pi-coding-agent";
import { getCellDimensions, type TUI, type TuiMouseEvent, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Picture } from "./editor.ts";
import { pixelBackdrop, Viewport } from "./image-dialog.ts";
import { ImageDocument } from "./image-document.ts";

import { InlineGraphics, type Thumbnail } from "./inline-graphics.ts";

type Tile = { path: string; width: number; height: number; scale?: number; lines?: string[] | null; native?: Thumbnail };

// Keep only an encoded, size-limited thumbnail, never the full RGBA bitmap.
function nativeTile(view: Viewport, expandedScale?: number): Thumbnail {
	const bounds = view.cellBounds();
	const { width, height, revision } = view.doc;
	const scale = expandedScale ?? Math.min(1, bounds.width * 22 / width, bounds.height * 44 / height);
	const png = view.doc.encodePng(width * scale, height * scale);
	return {
		bounds, naturalSize: expandedScale !== undefined,
		image: {
			revision, width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)),
			encodePng: () => png,
		},
	};
}
type Hit = { start: number; end: number; top: number; click: () => void };

export class ThumbnailStrip {
	private pictures: Picture[] = [];
	private expanded?: Picture;
	private first = 0;
	private tiles: Tile[] = [];
	private compact: Tile[] = [];
	private readonly dimensions = new Map<string, { width: number; height: number }>();
	private geometry = "";
	private loading = false;
	private hits: Hit[] = [];
	private layout = "";
	private lines?: string[];
	private disposed = false;
	private readonly graphics: InlineGraphics;

	constructor(
		private tui: TUI, private theme: Theme, private draft: () => Picture[], private edit: (picture: Picture) => void,
	) {
		this.graphics = new InlineGraphics(tui);
	}

	dispose() {
		this.disposed = true;
		this.graphics.clear();
		this.pictures = [];
		this.dimensions.clear();
		this.tiles = this.compact = [];
		this.hits = [];
		this.expanded = undefined;
		this.invalidate();
	}

	invalidate() {
		this.lines = undefined;
	}

	private show(picture?: Picture) {
		this.expanded = picture;
		this.invalidate();
		this.tui.requestRender();
	}

	// Regular mode leaves mouse events to the terminal. Cycle without taking editor focus.
	cycle() {
		if (this.disposed) return;
		const pictures = this.draft();
		if (pictures.length) this.show(pictures[this.expanded ? pictures.indexOf(this.expanded) + 1 : 0]);
	}

	// Start only one decode per frame; the next render chooses the next still-visible tile.
	private async load(tile: Tile) {
		this.loading = true;
		try {
			const doc = await ImageDocument.load(tile.path);
			if (!this.tiles.includes(tile)) return;
			this.dimensions.set(tile.path, { width: doc.width, height: doc.height });
			const view = new Viewport(doc);
			view.resize(tile.width, tile.height, 0, this.graphics.cell);
			tile.lines = view.render();
			tile.native = nativeTile(view, tile.scale);
		} catch {
			tile.lines ??= null;
		} finally {
			this.loading = false;
			if (!this.disposed && this.tiles.length) {
				this.invalidate();
				this.tui.requestRender();
			}
		}
	}

	render(width: number): string[] {
		if (this.disposed) return [];
		const pictures = this.draft();
		const rows = this.tui.terminal.rows;
		const { widthPx, heightPx } = getCellDimensions();
		const cell = this.graphics.cell;
		const cw = cell?.width ?? widthPx, ch = cell?.height ?? heightPx;
		const geometry = `${cw}x${ch}`;
		const pixels = this.graphics.pixelTiles;
		const original = this.expanded && this.dimensions.get(this.expanded.path);
		const layout = `${width}:${rows}:${geometry}:${pixels}`;
		if (this.lines && pictures === this.pictures && layout === this.layout) {
			// The strip can move when the user types or other widgets change height.
			this.graphics.place(this.lines, this.tiles);
			return this.lines;
		}
		if (this.geometry !== geometry) {
			this.geometry = geometry;
			this.tiles = this.compact = [];
		}
		this.layout = layout;
		this.hits = [];
		if (pictures !== this.pictures) {
			const previous = new Set(this.pictures);
			const added = pictures.findLast(picture => !previous.has(picture));
			const paths = new Set(pictures.map(picture => picture.path));
			for (const path of this.dimensions.keys()) if (!paths.has(path)) this.dimensions.delete(path);
			this.compact = this.compact.filter(tile => paths.has(tile.path));
			if (added || (this.expanded && !pictures.includes(this.expanded))) this.expanded = undefined;
			if (added) this.first = pictures.indexOf(added);
			this.pictures = pictures;
		}
		if (!pictures.length || width < 1) {
			this.graphics.clear();
			this.tiles = this.compact = [];
			this.first = 0;
			return this.lines = [];
		}

		// Shrink cards to fit before reserving room for the page controls.
		const capacity = this.expanded ? 1 : Math.max(1, Math.floor((width + 1) / 23));
		const arrows = pictures.length > capacity && width >= 5 ? " < >" : "";
		const available = width - arrows.length;
		const count = this.expanded ? 1 : Math.min(pictures.length, Math.max(1, Math.floor((available + 1) / 23)));
		let size = Math.min(26, Math.floor((available + 1) / count) - 1);
		let height = Math.max(0, Math.min(7, Math.floor(rows / 4) - 1));
		let scale: number | undefined;
		if (this.expanded && original) {
			// Fit pixels once. Cell rounding reserves space but never rescales the PNG.
			const maxRows = Math.max(0, rows - 8);
			scale = Math.min(1, Math.floor(available * cw) / original.width, Math.floor(maxRows * ch) / original.height);
			size = Math.min(available, Math.max(1, Math.ceil(Math.round(original.width * scale) / cw)));
			height = Math.min(maxRows, Math.max(1, Math.ceil(Math.round(original.height * scale) / ch)));
		}
		this.first = this.expanded ? pictures.indexOf(this.expanded) : Math.min(this.first, pictures.length - count);
		const page = pictures.slice(this.first, this.first + count);
		// Retain at most one compact page while enlarged, never a decoded bitmap.
		const cached = this.expanded ? this.tiles : this.compact;
		this.tiles = page.map(({ path }) => cached.find(tile => tile.path === path && tile.width === size && tile.height === height && tile.scale === scale)
			?? { path, width: size, height, scale });
		if (!this.expanded) this.compact = this.tiles;
		const pending = this.tiles.find(tile => tile.lines === undefined);
		if (height && pending && !this.loading) void this.load(pending);

		const lines = Array<string>(height + 1).fill("");
		for (const [i, picture] of page.entries()) {
			const tile = this.tiles[i];
			const start = i * (size + 1);
			const gap = i ? " " : "";
			const backdrop = pixels[i] === "1" && tile.native ? pixelBackdrop(size) : undefined;
			for (let row = 0; row < height; row++) {
				const text = row === Math.floor(height / 2) ? tile.lines === null ? "无法预览" : "…" : "";
				lines[row] += gap + (backdrop ?? tile.lines?.[row] ?? this.theme.fg("dim", truncateToWidth(text, size, "", true)));
			}
			const labelWidth = this.expanded ? Math.min(available, Math.max(10, size)) : size;
			const edit = labelWidth >= 10 ? "编辑" : "";
			const editStart = start + labelWidth - visibleWidth(edit);
			const space = editStart - start;
			const label = truncateToWidth(visibleWidth(picture.label) <= space ? picture.label : picture.label.slice(2), space, "", true);
			const image = tile.native?.naturalSize && backdrop ? tile.native.image : undefined;
			const dimensions = image ? ` ${image.width}×${image.height}` : "";
			const caption = label.trimEnd() + dimensions;
			const text = visibleWidth(caption) < space ? truncateToWidth(caption, space, "", true) : label;
			lines[height] += gap + this.theme.fg("accent", text) + this.theme.underline(this.theme.fg("muted", edit));
			if (edit) this.hits.push({ start: editStart, end: start + labelWidth, top: height, click: () => this.edit(picture) });
			this.hits.push({ start, end: start + size, top: 0, click: () => this.show(this.expanded ? undefined : picture) });
		}
		if (arrows) {
			const start = visibleWidth(lines[height]);
			lines[height] += this.theme.fg("accent", arrows);
			for (const direction of [-1, 1]) {
				const x = start + (direction < 0 ? 0 : 2);
				this.hits.push({ start: x, end: x + 2, top: height, click: () => {
					const last = pictures.length - count;
					if (direction < 0) this.first = this.first ? Math.max(0, this.first - count) : last;
					else this.first = this.first < last ? Math.min(last, this.first + count) : 0;
					this.show(this.expanded ? pictures[this.first] : undefined);
				} });
			}
		}
		this.graphics.place(lines, this.tiles);
		return this.lines = lines;
	}

	handleMouse(event: TuiMouseEvent) {
		if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) return;
		const hit = this.hits.find(({ start, end, top }) => event.y >= top && start <= event.x && event.x < end);
		if (!hit) return;
		if (event.type === "click" && (event.clickCount ?? 1) === 1) hit.click();
		return { handled: true, render: false };
	}
}
