import { execFile } from "node:child_process";
import { allocateImageId, deleteKittyImage, getCapabilities, type TUI } from "@earendil-works/pi-tui";
import type { ImageDocument } from "./image-document.ts";

export type KittyImage = Pick<ImageDocument, "revision" | "width" | "height" | "encodePng">;
type Box = {
	left: number; top: number; width: number; height: number;
	canvasWidth: number; canvasHeight: number; canvasTop: number; canvasLeft?: number;
};
type Origin = { x: number; y: number; width: number; height: number; client: string };
const paneFormat = [
	"client_termname", "allow-passthrough", "pane_left", "pane_top", "pane_width", "pane_height",
	"status-position", "status", "window_bigger", "pane_in_mode", "window_active", "client_tty", "session_attached",
].map(field => `#{${field}}`).join("|");

const kittyTerminal = /^(?:xterm-)?(?:ghostty|kitty)$/;
const disabled = process.env.PI_BRIDGE_KITTY === "0" || process.env.PI_IMAGE_PROTOCOL === "none";
const forceKitty = process.env.PI_BRIDGE_KITTY === "1" || process.env.PI_IMAGE_PROTOCOL === "kitty";

export function checkPassthrough(signal: AbortSignal, warn: (message: string) => void): void {
	const pane = process.env.TMUX_PANE;
	if (disabled || !process.env.TMUX || !pane || !/^%\d+$/.test(pane)) return;
	execFile("tmux", ["display-message", "-p", "-t", pane, paneFormat],
		{ timeout: 800, maxBuffer: 4096, encoding: "utf8", signal }, (error, output) => {
			if (signal.aborted || error) return;
			const [term, pass] = output.trim().split("|");
			if (pass === "off" && (forceKitty || kittyTerminal.test(term))) {
				warn(`tmux 透传已关闭，图片将以字符预览。开启当前窗格的高清预览：tmux set -p -t ${pane} allow-passthrough on`);
			}
		});
}

// Passthrough bypasses tmux's pane-relative cursor and clipping. Refuse layouts
// where we cannot safely map cells into a single, visible outer terminal.
function originForPane(output: string, force: boolean): Origin | undefined {
	const [term, pass, left, top, w, h, side, status, bigger, copy, active, client, attached] = output.trim().split("|");
	if (!force && !kittyTerminal.test(term)) return;
	if ((pass !== "on" && pass !== "all") || !client || bigger !== "0" || copy !== "0" || active !== "1" || attached !== "1") return;
	if (![left, top, w, h].every(value => /^\d+$/.test(value))) return;
	const statusRows = side !== "top" || status === "off" ? 0 : status === "on" ? 1 : Number(status);
	if (!Number.isInteger(statusRows) || statusRows < 0) return;
	return { x: Number(left), y: Number(top) + statusRows, width: Number(w), height: Number(h), client };
}

// Clip each axis in image pixels, but place only in integral, in-bounds terminal cells.
function clip(offset: number, span: number, cells: number, pixels: number) {
	const start = Math.max(0, offset), end = Math.min(cells, offset + span);
	if (!(end > start)) return;
	const pos = Math.min(cells - 1, Math.round(start));
	const count = Math.max(1, Math.round(end) - pos);
	const from = Math.max(0, Math.min(pixels - 1, Math.floor((start - offset) * pixels / span)));
	const size = Math.min(pixels - from, Math.max(1, Math.ceil((end - offset) * pixels / span) - from));
	return { pos, count, from, size };
}

/** A foreground Kitty placement over the normal ANSI frame. Never change Pi's
 * global capabilities or clear images belonging to other panes/components. */
export class KittyLayer {
	private readonly pane = process.env.TMUX ? process.env.TMUX_PANE : undefined;
	private readonly id = allocateImageId();
	private origin?: Origin;
	private watch?: NodeJS.Timeout;
	private pending?: NodeJS.Immediate;
	private polling = false;
	private disposed = false;
	private selected = true;
	private available = false;
	private revision?: symbol;
	private placement?: string;

	// All thumbnails share the first layer's tmux probe, but own separate image IDs.
	constructor(private readonly tui: TUI, private readonly parent?: KittyLayer) {
		if (parent) return;
		if (disabled) return;
		if (!process.env.TMUX) {
			this.available = forceKitty || getCapabilities().images === "kitty";
			return;
		}
		if (!this.pane || !/^%\d+$/.test(this.pane)) return;
		this.probe();
		// A pane can move without a resize, e.g. swapping equal-sized panes.
		this.watch = setInterval(() => this.probe(), 1500);
		this.watch.unref();
	}

	get enabled(): boolean { return (this.parent?.enabled ?? this.available) && this.selected && !this.disposed; }

	toggle(): void {
		if (!this.available) { this.probe(); return; }
		this.selected = !this.selected;
		if (!this.selected) this.clear();
	}

	private probe(): void {
		if (!this.pane || this.disposed || this.polling) return;
		this.polling = true;
		execFile("tmux", ["display-message", "-p", "-t", this.pane, paneFormat],
			{ timeout: 800, maxBuffer: 4096, encoding: "utf8" }, (error, output) => {
				this.polling = false;
				if (this.disposed) return;
				const next = error ? undefined : originForPane(output, forceKitty);
				const old = this.origin;
				if (next?.client === old?.client && next?.x === old?.x && next?.y === old?.y &&
					next?.width === old?.width && next?.height === old?.height) return;
				this.clear();
				this.origin = next;
				this.available = !!next;
				this.tui.requestRender();
			});
	}

	private write(sequence: string): void {
		// Each APC must be a separate DCS packet, including its doubled ESC bytes.
		this.tui.terminal.write(this.pane ? `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\` : sequence);
	}

	private upload(doc: KittyImage): void {
		const png = doc.encodePng();
		const bytes = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
		// 3072 bytes -> 4096 base64 characters, without padding intermediate packets.
		for (let offset = 0; offset < bytes.length; offset += 3072) {
			const end = Math.min(bytes.length, offset + 3072);
			const args = offset === 0 ? `a=t,f=100,i=${this.id},` : "";
			this.write(`\x1b_G${args}q=2,m=${end < bytes.length ? 1 : 0};${bytes.toString("base64", offset, end)}\x1b\\`);
		}
		this.revision = doc.revision;
	}

	draw(doc: KittyImage, box: Box): void {
		if (!this.enabled) return;
		if (this.pending) clearImmediate(this.pending);
		// Position only after Pi has flushed the text frame; coalesce rapid wheel/drag events.
		this.pending = setImmediate(() => {
			this.pending = undefined;
			if (!this.enabled) return;
			const { columns, rows } = this.tui.terminal;
			const target = this.parent ?? this;
			const origin = target.origin ?? { x: 0, y: 0, width: columns, height: rows };
			const left = box.canvasLeft ?? 0;
			if (origin.width !== columns || origin.height !== rows || left < 0 || box.canvasTop < 0 ||
				left + box.canvasWidth > columns || box.canvasTop + box.canvasHeight > rows) {
				this.hide(); target.probe(); return;
			}
			const x = clip(box.left, box.width, box.canvasWidth, doc.width);
			const y = clip(box.top, box.height, box.canvasHeight, doc.height);
			if (!x || !y) { this.hide(); return; }
			const cursor = `\x1b[${origin.y + box.canvasTop + y.pos + 1};${origin.x + left + x.pos + 1}H`;
			const place = `\x1b_Ga=p,i=${this.id},p=1,q=2,C=1,z=1,x=${x.from},y=${y.from},w=${x.size},h=${y.size},c=${x.count},r=${y.count}\x1b\\`;
			const sequence = `\x1b7${cursor}${place}\x1b8`;
			if (this.revision === doc.revision && this.placement === sequence) return;
			try {
				if (this.revision !== doc.revision) { this.clear(); this.upload(doc); }
				this.write(sequence);
				this.placement = sequence;
			} catch {
				this.selected = false;
				this.clear();
				this.tui.requestRender();
			}
		});
	}

	hide(): void {
		if (this.pending) clearImmediate(this.pending);
		this.pending = undefined;
		if (this.placement) this.write(`\x1b_Ga=d,d=i,i=${this.id},q=2\x1b\\`);
		this.placement = undefined;
	}

	private clear(): void {
		this.hide();
		if (this.revision) this.write(deleteKittyImage(this.id));
		this.revision = undefined;
	}

	dispose(): void {
		this.disposed = true;
		clearInterval(this.watch);
		this.clear();
	}
}
