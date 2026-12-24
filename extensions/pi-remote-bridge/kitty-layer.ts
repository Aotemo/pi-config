import { execFile } from "node:child_process";
import { allocateImageId, deleteKittyImage, getCapabilities, getCellDimensions, type TUI } from "@earendil-works/pi-tui";
import { type Cell, type PixelImage, sixel } from "./sixel.ts";

const repaints = new WeakMap<TUI, number>();
const forceSixel = process.env.PI_BRIDGE_SIXEL === "1" || process.env.PI_IMAGE_PROTOCOL === "sixel";
const forceKitty = process.env.PI_BRIDGE_KITTY === "1" || process.env.PI_IMAGE_PROTOCOL === "kitty";

function protocol(kitty: boolean, sixel: boolean) {
	if (process.env.PI_IMAGE_PROTOCOL === "none") return;
	if (process.env.PI_BRIDGE_KITTY !== "0" && (forceKitty || (kitty && !forceSixel))) return "Kitty";
	if (process.env.PI_BRIDGE_SIXEL !== "0" && (forceSixel || sixel)) return "Sixel";
}

function parseCell(value?: string): Cell | undefined {
	const match = /^([1-9]\d?)x([1-9]\d{0,2})$/.exec(value ?? "");
	if (match && Number(match[2]) <= 128) return { width: Number(match[1]), height: Number(match[2]) };
}

function cellSize(w?: string, h?: string, calibration?: string): Cell {
	const { widthPx, heightPx } = getCellDimensions();
	return parseCell(process.env.PI_BRIDGE_SIXEL_CELL) ?? parseCell(calibration) ??
		{ width: Number(w) || widthPx, height: Number(h) || heightPx };
}
type Box = {
	left: number; top: number; width: number; height: number;
	canvasWidth: number; canvasHeight: number; canvasTop: number; canvasLeft?: number;
	naturalSize?: boolean;
};
type Origin = { x: number; y: number; width: number; height: number; client: string; mode: "Kitty" | "Sixel"; cell: Cell; grid?: Cell };
const paneFields = [
	"client_termname", "allow-passthrough", "pane_left", "pane_top", "pane_width", "pane_height",
	"status-position", "status", "window_bigger", "pane_in_mode", "window_active", "client_tty", "session_attached",
	"client_termfeatures", "client_cell_width", "client_cell_height", "session_id", "window_id", "@pi-bridge-sixel-cell", "@pi-bridge-sixel-grid",
];
const paneFormat = paneFields.map(field => `#{${field}}`).join("|");

const clientFormat = [
	"client_tty", "session_id", "window_id", "client_control_mode", "window_bigger", "client_termname",
	"client_termfeatures", "client_cell_width", "client_cell_height", "client_width", "client_height",
].map(field => `#{${field}}`).join("|");

const kittyTerminal = /^(?:xterm-)?(?:ghostty|kitty)$/;

export function checkPassthrough(signal: AbortSignal, warn: (message: string) => void): void {
	const pane = process.env.TMUX_PANE;
	if (process.env.PI_IMAGE_PROTOCOL === "none" || !process.env.TMUX || !pane || !/^%\d+$/.test(pane)) return;
	execFile("tmux", ["display-message", "-p", "-t", pane, paneFormat],
		{ timeout: 800, maxBuffer: 4096, encoding: "utf8", signal }, (error, output) => {
			if (signal.aborted || error) return;
			const fields = output.trim().split("|");
			const [term, pass] = fields;
			const features = fields[paneFields.indexOf("client_termfeatures")];
			const mode = protocol(kittyTerminal.test(term), features?.split(",").includes("sixel") ?? false);
			if (pass === "off" && mode) {
				warn(`tmux 透传已关闭，图片将以字符预览。开启当前窗格的高清预览：tmux set -p -t ${pane} allow-passthrough on`);
			}
		});
}

// Passthrough broadcasts the same absolute placement to all viewers.
function originForPane(output: string): Origin | undefined {
	const [pane, ...clients] = output.trim().split("\n");
	const [term, pass, left, top, w, h, side, status, bigger, copy, active, client, attached, features, cw, ch, session, window, calibration, grid] = pane.split("|");
	const mode = protocol(kittyTerminal.test(term), features?.split(",").includes("sixel") ?? false);
	if (!mode) return;
	if ((pass !== "on" && pass !== "all") || !client || bigger !== "0" || copy !== "0" || active !== "1" || !clients.length || clients.length !== Number(attached)) return;
	let viewers = client;
	if (clients.length > 1) {
		const ttys = new Set<string>();
		const sizes = new Set<string>();
		for (const line of clients) {
			const [tty, sid, wid, control, clipped, name, flags, px, py, cols, rows] = line.split("|");
			if (!tty || sid !== session || wid !== window || control !== "0" || clipped !== "0") return;
			if (name !== term || flags !== features || px !== cw || py !== ch) return;
			if (![px, py, cols, rows].every(value => /^[1-9]\d*$/.test(value))) return;
			ttys.add(tty);
			sizes.add(`${cols}x${rows}`);
		}
		if (!ttys.has(client) || ttys.size !== clients.length || sizes.size !== 1) return;
		// Redraw for newly attached viewers even if the pane hasn't moved.
		viewers = [...ttys].sort().join("|");
	}
	if (![left, top, w, h].every(value => /^\d+$/.test(value))) return;
	const statusRows = side !== "top" || status === "off" ? 0 : status === "on" ? 1 : Number(status);
	if (!Number.isInteger(statusRows) || statusRows < 0) return;
	return { x: Number(left), y: Number(top) + statusRows, width: Number(w), height: Number(h), client: viewers, mode, cell: cellSize(cw, ch, calibration), grid: parseCell(grid) };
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

/** Draw over Pi's ANSI frame without changing global terminal capabilities. */
export class PixelLayer {
	private readonly pane = process.env.TMUX ? process.env.TMUX_PANE : undefined;
	private readonly id = allocateImageId();
	private raster?: { revision: symbol; area: string; region: string; generation: number };
	private shared = false;
	private origin?: Origin;
	private watch?: NodeJS.Timeout;
	private pending?: NodeJS.Immediate;
	private polling = false;
	private disposed = false;
	private selected = true;
	private available?: "Kitty" | "Sixel";
	private revision?: symbol;
	private placement?: string;
	private stopProbe?: () => void;

	// All thumbnails share the first layer's tmux probe, but own separate image IDs.
	constructor(private readonly tui: TUI, private readonly parent?: PixelLayer) {
		if (parent || process.env.PI_IMAGE_PROTOCOL === "none") return;
		if (!process.env.TMUX) {
			this.available = protocol(getCapabilities().images === "kitty", !!process.env.WT_SESSION || /sixel/i.test(process.env.TERM ?? ""));
			// Direct SSH does not forward WT_SESSION or tmux client_termfeatures. DA1
			// attribute 4 identifies terminals whose Sixel renderer we can use.
			if (!this.available && process.env.PI_BRIDGE_SIXEL !== "0") this.probeSixel();
			return;
		}
		if (!this.pane || !/^%\d+$/.test(this.pane)) return;
		this.probe();
		// A pane can move without a resize, e.g. swapping equal-sized panes.
		this.watch = setInterval(() => this.probe(), 1500);
		this.watch.unref();
	}

	get enabled(): boolean { return (this.parent?.enabled ?? !!this.available) && this.selected && !this.disposed; }
	get cell(): Cell | undefined {
		const target = this.parent ?? this;
		return target.available === "Sixel" ? target.origin?.cell ?? cellSize() : undefined;
	}

	get label(): string { return this.available ?? "Pixel"; }
	get fallback(): string { return this.shared ? "tmux 多客户端预览条件不满足，已回退 ANSI" : "像素图层不可用，使用 ANSI"; }

	toggle(): void {
		if (!this.available) { this.probe(); return; }
		this.selected = !this.selected;
		if (!this.selected) this.clear();
	}

	private probeSixel(): void {
		let active = true;
		let sent = false;
		let startTimer: NodeJS.Timeout | undefined;
		let replyTimer: NodeJS.Timeout | undefined;
		let unsubscribe: (() => void) | undefined;
		const stop = () => {
			if (!active) return;
			active = false;
			if (startTimer) clearTimeout(startTimer);
			if (replyTimer) clearTimeout(replyTimer);
			unsubscribe?.();
			if (this.stopProbe === stop) this.stopProbe = undefined;
		};
		unsubscribe = this.tui.addInputListener((data) => {
			if (!active || !sent) return;
			const match = /^\x1b\[\?([\d;]*)c$/.exec(data);
			if (!match) return;
			stop();
			if (match[1].split(";").includes("4")) {
				this.available = "Sixel";
				this.tui.terminal.write("\x1b[16t");
				this.tui.requestRender();
			}
			return { consume: true };
		});
		this.stopProbe = stop;
		startTimer = setTimeout(() => {
			if (!active) return;
			sent = true;
			this.tui.terminal.write("\x1b[c");
			replyTimer = setTimeout(stop, 800);
			replyTimer.unref();
		}, 150);
		startTimer.unref();
	}

	private probe(): void {
		if (!this.pane || this.disposed || this.polling) return;
		this.polling = true;
		execFile("tmux", ["display-message", "-p", "-t", this.pane, paneFormat, ";", "list-clients", "-t", this.pane, "-F", clientFormat],
			{ timeout: 800, maxBuffer: 4096, encoding: "utf8" }, (error, output) => {
				this.polling = false;
				if (this.disposed) return;
				const next = error ? undefined : originForPane(output);
				this.shared = !error && !next && Number(output.split("|")[paneFields.indexOf("session_attached")]) > 1;
				const old = this.origin;
				if (next?.client === old?.client && next?.x === old?.x && next?.y === old?.y &&
					next?.width === old?.width && next?.height === old?.height && next?.mode === old?.mode &&
					next?.cell.width === old?.cell.width && next?.cell.height === old?.cell.height &&
					next?.grid?.width === old?.grid?.width && next?.grid?.height === old?.grid?.height) return;
				this.clear();
				this.origin = next;
				this.available = next?.mode;
				this.tui.requestRender();
			});
	}

	private write(sequence: string): void {
		// Each Kitty APC or Sixel DCS travels in a separate tmux passthrough packet.
		this.tui.terminal.write(this.pane ? `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\` : sequence);
	}

	private upload(doc: PixelImage): void {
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

	draw(doc: PixelImage, box: Box): void {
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
			// Expanded images already fit. Place the full bitmap at the first reserved cell.
			const x = box.naturalSize ? { pos: 0, count: box.canvasWidth, from: 0, size: doc.width }
				: clip(box.left, box.width, box.canvasWidth, doc.width);
			const y = box.naturalSize ? { pos: 0, count: box.canvasHeight, from: 0, size: doc.height }
				: clip(box.top, box.height, box.canvasHeight, doc.height);
			if (!x || !y) { this.hide(); return; }
			const row = origin.y + box.canvasTop + y.pos + 1, column = origin.x + left + x.pos + 1;
			if (target.available === "Sixel") {
				// Some terminals resample Sixel from a fixed raster grid into font cells.
				const display = target.origin?.cell ?? cellSize();
				const cell = box.naturalSize ? display : target.origin?.grid ?? display;
				const rasterSize = box.naturalSize ? doc : undefined;
				const area = [row, column, x.count, y.count, cell.width, cell.height, rasterSize?.width, rasterSize?.height].join(":");
				const region = [x.from, x.size, y.from, y.size].join(":");
				const generation = repaints.get(this.tui) ?? 0;
				if (this.raster && this.raster.area !== area) { this.hide(); return; }
				if (this.raster?.revision === doc.revision && this.raster.region === region && this.raster.generation === generation) return;
				try {
					for (const chunk of sixel(doc, x, y, cell, rasterSize)) {
						this.write(`\x1b7\x1b[${row + chunk.row};${column}H${chunk.body}\x1b8`);
					}
					this.raster = { revision: doc.revision, area, region, generation };
				} catch {
					this.selected = false;
					this.hide();
					this.tui.requestRender();
				}
				return;
			}
			const cursor = `\x1b[${row};${column}H`;
			const fit = box.naturalSize ? "" : `,c=${x.count},r=${y.count}`;
			const place = `\x1b_Ga=p,i=${this.id},p=1,q=2,C=1,z=1,x=${x.from},y=${y.from},w=${x.size},h=${y.size}${fit}\x1b\\`;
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
		// Sixel has no delete-by-ID. Repaint the text underneath and invalidate sibling rasters.
		if (this.raster) {
			this.raster = undefined;
			repaints.set(this.tui, (repaints.get(this.tui) ?? 0) + 1);
			this.tui.requestRender(true);
		}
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
		this.stopProbe?.();
		clearInterval(this.watch);
		this.clear();
	}
}
