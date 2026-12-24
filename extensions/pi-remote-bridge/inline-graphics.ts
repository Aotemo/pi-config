import { sliceByColumn, stripTerminalSequences, type TUI, type TuiAltScreen, type TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import type { Viewport } from "./image-dialog.ts";
import { PixelLayer } from "./kitty-layer.ts";
import type { PixelImage } from "./sixel.ts";

export type Thumbnail = {
	image: PixelImage;
	naturalSize: boolean;
	bounds: ReturnType<Viewport["cellBounds"]>;
};

// Pi's renderer is a forwarding proxy. Read the last committed frame, not the
// transcript, so multiline input, status rows and other widgets need no estimates.
function screenLines(tui: TUI): string[] {
	const screen = tui as TUI & Partial<Pick<TuiAltScreen, "getScreenLines"> & Pick<TuiMainScreen, "captureRenderState">>;
	if (screen.getScreenLines) return screen.getScreenLines();
	const state = screen.captureRenderState?.();
	if (!state || state.previousLines.length < tui.terminal.rows) return [];
	return state.previousLines.slice(state.previousViewportTop, state.previousViewportTop + tui.terminal.rows);
}

export class InlineGraphics {
	private layers: PixelLayer[] = [];
	private pending?: NodeJS.Immediate;

	constructor(private tui: TUI) {}

	get cell() { return this.layers[0]?.cell; }

	private anchored = "";

	get pixelTiles(): string {
		return this.layers[0]?.enabled && !this.tui.hasOverlay() ? this.anchored : "";
	}

	private trim(count: number) {
		while (this.layers.length > count) this.layers.pop()!.dispose();
	}

	clear() {
		if (this.pending) clearImmediate(this.pending);
		this.pending = undefined;
		this.anchored = "";
		this.trim(0);
	}

	// Anchor only where both the widget labels and the complete underlying tile
	// are still visible. Never draw over the transcript, a popup or the input.
	place(lines: string[], tiles: { width: number; native?: Thumbnail }[]) {
		if (this.pending) clearImmediate(this.pending);
		if (lines.length < 2 || !tiles.length) { this.clear(); return; }
		this.trim(tiles.length);
		while (this.layers.length < tiles.length) this.layers.push(new PixelLayer(this.tui, this.layers[0]));
		this.pending = setImmediate(() => {
			this.pending = undefined;
			if (!this.layers[0]?.enabled || this.tui.hasOverlay()) {
				this.anchored = "";
				for (const layer of this.layers) layer.hide();
				return;
			}
			const screen = screenLines(this.tui);
			const labels = stripTerminalSequences(lines[lines.length - 1]).trimEnd();
			const height = lines.length - 1;
			let left = -1, top = -1;
			for (let row = screen.length - 1; row >= height && labels.length; row--) {
				const text = stripTerminalSequences(screen[row]);
				const at = text.indexOf(labels);
				if (at === -1) continue;
				left = visibleWidth(text.slice(0, at));
				top = row - height;
				break;
			}
			const canvas = top < 0 ? [] : screen.slice(top, top + height).map(stripTerminalSequences);
			let anchored = "";
			for (const [index, tile] of tiles.entries()) {
				const layer = this.layers[index];
				const start = left + index * (tile.width + 1);
				const block = (this.anchored[index] === "1" ? "\u2800" : "▀").repeat(tile.width);
				if (!layer.enabled || !tile.native || top < 0 || !canvas.every(row => sliceByColumn(row, start, tile.width) === block)) {
					anchored += "0";
					layer.hide();
					continue;
				}
				anchored += "1";
				// Commit the plain backdrop before sending pixels over the terminal frame.
				if (this.anchored[index] === "1") {
					layer.draw(tile.native.image, { ...tile.native.bounds, canvasLeft: start, canvasTop: top, naturalSize: tile.native.naturalSize });
				}
			}
			if (this.anchored !== anchored) {
				this.anchored = anchored;
				this.tui.requestRender();
			}
		});
	}
}
