import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	getCellDimensions, type KeyId, matchesKey, type TUI, type TuiMouseEvent, truncateToWidth, visibleWidth,
} from "@earendil-works/pi-tui";
import type { Picture } from "./editor.ts";
import { ImageDocument } from "./image-document.ts";
import { PixelLayer } from "./kitty-layer.ts";

type Saved = (picture: Picture, path: string) => void;
type Point = [number, number];
type RGB = [number, number, number];
type Tool = "pan" | "pen" | "arrow" | "rect" | "crop";
type Leave = "previous" | "next" | "external" | "close";
type Pointer = Pick<TuiMouseEvent, "type" | "x" | "y" | "wheelDelta">;
const colors: RGB[] = [[255, 55, 55], [255, 215, 0], [0, 210, 110], [50, 140, 255], [255, 255, 255], [0, 0, 0]];
const tools = { pan: "平移", pen: "画笔", arrow: "箭头", rect: "矩形", crop: "裁剪" };
const defaults = {
	previous: ["[", "pageUp"], next: ["]", "pageDown"], fit: ["0", "f"], zoomIn: ["+", "="], zoomOut: ["-"],
	pan: ["m"], pen: ["p"], arrow: ["a"], rect: ["r"], crop: ["c"], color: ["v"], undo: ["u"], save: ["s", "ctrl+s"],
	external: ["o"], close: ["q"], discard: ["y"], mark: [],
	left: ["left"], right: ["right"], up: ["up"], down: ["down"], kitty: ["k"],
} satisfies Record<string, KeyId[]>;
type Action = keyof typeof defaults;
type Button = { action: Action; row: number; start: number; end: number };
const actions = Object.keys(defaults) as Action[];

function clamp(value: number, max: number) {
	return Math.max(0, Math.min(value, max));
}

// Pi's stdin buffer already assembles split CSI sequences. Regular mode delivers them
// as input to the focused overlay; fullscreen routes them through handleMouse instead.
function parseMouse(data: string): Pointer | undefined {
	const match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(data);
	if (!match) return;
	const code = Number(match[1]) & ~28; // Ignore modifier bits.
	const x = Number(match[2]) - 1;
	const y = Number(match[3]) - 1;
	if (code === 64 || code === 65) return { type: "wheel", x, y, wheelDelta: code === 64 ? -1 : 1 };
	if (code === 0 || code === 32) return { type: match[4] === "m" ? "release" : code ? "drag" : "press", x, y };
}

// Image coordinates are pixels; viewport coordinates are columns and half-rows.
// Cache the sampled frame independently of controls and the rubber-band preview.
export class Viewport {
	width = 0;
	height = 0;
	top = 0;
	zoom = 1;
	private left = 0;
	private upper = 0;
	private scale = 1;
	private aspect = 1;
	private lines?: string[];

	constructor(readonly doc: ImageDocument) {}

	resize(width: number, rows: number, top: number, cell?: PixelLayer["cell"]) {
		const { widthPx, heightPx } = getCellDimensions();
		const aspect = cell ? 2 * cell.width / cell.height : 2 * widthPx / heightPx;
		if (this.width === width && this.height === rows * 2 && this.top === top && this.aspect === aspect) return false;
		this.width = width;
		this.height = rows * 2;
		this.top = top;
		this.aspect = aspect;
		this.fit();
		return true;
	}

	fit() {
		this.zoom = 1;
		this.scale = Math.min(this.width / this.doc.width, this.height / (this.doc.height * this.aspect));
		this.pan(0, 0);
	}

	pan(dx: number, dy: number) {
		const offset = (size: number, span: number, pos: number) => span <= size ? (size - span) / 2 : -clamp(-pos, span - size);
		this.left = offset(this.width, this.doc.width * this.scale, this.left + dx);
		this.upper = offset(this.height, this.doc.height * this.scale * this.aspect, this.upper + dy);
		this.lines = undefined;
	}

	magnify(direction: number, x = this.width / 2, y = this.height / 2) {
		const next = Math.max(1, Math.min(Math.max(16, 4 * this.zoom / this.scale), this.zoom * 1.25 ** direction));
		if (next === this.zoom) return;
		const factor = next / this.zoom;
		this.zoom = next;
		this.scale *= factor;
		this.pan((x - this.left) * (1 - factor), (y - this.upper) * (1 - factor));
	}

	pixel([x, y]: Point, clip: boolean): Point | undefined {
		const vertical = this.scale * this.aspect;
		if (!clip && (x + 1 <= this.left || x >= this.left + this.doc.width * this.scale ||
			2 * y + 2 <= this.upper || 2 * y >= this.upper + this.doc.height * vertical)) return;
		const px = Math.floor((x + 0.5 - this.left) / this.scale);
		const py = Math.floor((2 * y + 1 - this.upper) / vertical);
		return [clamp(px, this.doc.width - 1), clamp(py, this.doc.height - 1)];
	}

	commit(tool: Exclude<Tool, "pan">, points: Point[], color: RGB) {
		const pixels = points.map(point => this.pixel(point, true)!);
		if (tool !== "pen" && pixels.length < 2) return;
		this.doc.draw(tool, pixels, color, Math.min(32, Math.max(1, Math.round(1.5 / this.scale))));
		this.lines = undefined;
		if (tool === "crop") this.fit();
	}

	undo() {
		const { width, height } = this.doc;
		this.doc.undo();
		this.lines = undefined;
		if (width !== this.doc.width || height !== this.doc.height) this.fit();
	}

	// Convert half-rows to terminal rows without rounding the image bounds.
	cellBounds() {
		return {
			left: this.left, top: this.upper / 2,
			width: this.doc.width * this.scale, height: this.doc.height * this.scale * this.aspect / 2,
			canvasWidth: this.width, canvasHeight: this.height / 2, canvasTop: this.top,
		};
	}

	private sample(x: number, y: number): string {
		const px = (x + 0.5 - this.left) / this.scale;
		const py = (y + 0.5 - this.upper) / (this.scale * this.aspect);
		if (px < 0 || py < 0 || px >= this.doc.width || py >= this.doc.height) return "32;34;39";
		if (this.scale >= 0.5) return this.doc.sample(Math.floor(px), Math.floor(py)).join(";");
		// Bounded supersampling keeps thin strokes and text visible when zoomed out.
		let r = 0, g = 0, b = 0;
		for (let i = -1; i <= 1; i++) {
			for (let j = -1; j <= 1; j++) {
				const [red, green, blue] = this.doc.sample(
					clamp(Math.floor(px + i / (3 * this.scale)), this.doc.width - 1),
					clamp(Math.floor(py + j / (3 * this.scale * this.aspect)), this.doc.height - 1),
				);
				r += red; g += green; b += blue;
			}
		}
		return `${Math.round(r / 9)};${Math.round(g / 9)};${Math.round(b / 9)}`;
	}

	render() {
		if (this.lines) return this.lines;
		const lines: string[] = [];
		for (let y = 0; y < this.height; y += 2) {
			let line = "", fg = "", bg = "";
			for (let x = 0; x < this.width; x++) {
				const upper = this.sample(x, y);
				const lower = this.sample(x, y + 1);
				if (upper !== fg) line += `\x1b[38;2;${upper}m`;
				if (lower !== bg) line += `\x1b[48;2;${lower}m`;
				fg = upper;
				bg = lower;
				line += "▀";
			}
			lines.push(line + "\x1b[0m");
		}
		return this.lines = lines;
	}
}

export function pixelBackdrop(width: number) {
	// Blank Braille cells keep a measurable placement anchor without painting a background.
	return `\x1b[0m${"\u2800".repeat(width)}`;
}

// Redraw only marked rows, restoring both colors after each high-contrast marker.
function preview(lines: string[], tool: Tool, points: Point[], cursor?: Point) {
	const marks = new Map<number, Set<number>>();
	function mark([x, y]: Point) {
		if (!marks.has(y)) marks.set(y, new Set());
		marks.get(y)!.add(x);
	}
	function segment([x, y]: Point, [endX, endY]: Point) {
		const dx = endX - x, dy = endY - y;
		const steps = Math.max(1, Math.abs(dx), Math.abs(dy));
		for (let i = 0; i <= steps; i++) mark([Math.round(x + dx * i / steps), Math.round(y + dy * i / steps)]);
	}
	if (cursor) mark(cursor);
	if (points.length) {
		const start = points[0], end = points[points.length - 1];
		if (tool === "rect" || tool === "crop") {
			for (const corner of [start, end]) {
				segment(corner, [start[0], end[1]]);
				segment(corner, [end[0], start[1]]);
			}
		} else if (tool === "pen") {
			mark(start);
			for (let i = 1; i < points.length; i++) segment(points[i - 1], points[i]);
		} else segment(start, end);
	}
	for (const [y, row] of marks) {
		let x = 0, fg = "", bg = "";
		lines[y] = lines[y].replace(/\x1b\[[34]8;[\d;]+m|▀/g, token => {
			if (token === "▀") return row.has(x++) ? `\x1b[30;103m+${fg}${bg}` : token;
			if (token[2] === "3") fg = token;
			else bg = token;
			return token;
		});
	}
}

class ImageDialog {
	focused = true;
	private readonly graphics: PixelLayer;
	private view: Viewport;
	private tool: Tool = "pan";
	private color = 0;
	private buttons: Button[] = [];
	private pressed?: Action;
	private points: Point[] = [];
	private cursor?: Point;
	private keyboardCursor = false;
	private pending?: Leave;
	private busy = false;
	private status = "";
	private disposed = false;
	private readonly keys = new Map<Action, KeyId[]>();

	constructor(
		private tui: TUI, private theme: Theme, private done: (external?: Picture) => void,
		private pictures: Picture[], private index: number, private saved: Saved, doc: ImageDocument,
		cancel: KeyId[], confirm: KeyId[],
	) {
		this.view = new Viewport(doc);
		this.graphics = new PixelLayer(tui);
		for (const action of actions) {
			const name = action.replace(/[A-Z]/g, s => `_${s}`).toUpperCase();
			const override = process.env[`PI_IMAGE_KEY_${name}`]?.trim();
			const fallback = action === "close" ? [...cancel, ...defaults.close] : action === "mark" ? confirm : defaults[action];
			this.keys.set(action, override ? override.split(/\s+/) as KeyId[] : fallback);
		}
		if (tui.mode === "regular") {
			tui.terminal.write("\x1b[?1002h\x1b[?1006h");
		}
		process.once("exit", this.dispose);
	}

	dispose = () => {
		if (this.disposed) return;
		this.disposed = true;
		process.off("exit", this.dispose);
		this.graphics.dispose();
		if (this.tui.mode === "regular") {
			this.tui.terminal.write("\x1b[?1006l\x1b[?1002l");
		}
	};

	invalidate() {
		// Only the sampled image is cached. Theme and controls are rebuilt every frame.
	}

	private async perform(action: Action) {
		if (this.busy || this.disposed) return;
		this.status = "";
		if (this.tool === "pan" && this.view.zoom === 1 && this.pictures.length > 1) {
			if (action === "left") action = "previous";
			if (action === "right") action = "next";
		}
		if (this.pending) {
			if (action !== "discard") {
				if (action === "close") this.pending = undefined;
				return;
			}
			action = this.pending;
			this.pending = undefined;
		} else if (action === "close" && this.points.length) {
			this.points = [];
			return;
		} else if (action === "next" || action === "previous" || action === "close" || action === "external") {
			if ((action === "next" || action === "previous") && this.pictures.length === 1) return;
			if (this.view.doc.dirty) {
				this.pending = action;
				this.points = [];
				return;
			}
		}
		const v = this.view;
		if (action === "left" || action === "right" || action === "up" || action === "down") {
			const dx = action === "left" ? -1 : action === "right" ? 1 : 0;
			const dy = action === "up" ? -1 : action === "down" ? 1 : 0;
			if (this.tool === "pan") v.pan(-dx * 4, -dy * 4);
			else {
				this.keyboardCursor = true;
				const [x, y] = this.cursor!;
				this.cursor = [clamp(x + dx, v.width - 1), clamp(y + dy, v.height / 2 - 1)];
				if (this.points.length) this.extend(this.cursor);
			}
			return;
		}
		if (action === "kitty") {
			const enabled = this.graphics.enabled;
			this.graphics.toggle();
			if (!enabled && !this.graphics.enabled) this.status = this.graphics.fallback;
			return;
		}
		if (action === "mark" && this.cursor) {
			this.keyboardCursor = true;
			if (this.points.length) this.finish();
			else if (v.pixel(this.cursor, false)) this.points = [this.cursor];
			return;
		}
		this.points = [];
		switch (action) {
			case "external": this.done(this.pictures[this.index]); return;
			case "close": this.done(); return;
			case "previous": case "next": case "save": {
				this.busy = true;
				this.status = action === "save" ? "正在保存…" : "正在加载…";
				this.tui.requestRender();
				try {
					if (action === "save") {
						const path = await v.doc.save();
						if (this.disposed) return;
						this.saved(this.pictures[this.index], path);
						this.status = "已保存副本，草稿将使用新图片";
					} else {
						const index = (this.index + (action === "next" ? 1 : -1) + this.pictures.length) % this.pictures.length;
						this.view = new Viewport(await ImageDocument.load(this.pictures[index].path));
						this.index = index;
						this.tool = "pan";
						this.cursor = undefined;
						this.status = "";
					}
				} catch {
					this.status = action === "save" ? "保存失败，修改仍保留" : "无法打开该图片";
				} finally {
					this.busy = false;
					if (!this.disposed) this.tui.requestRender();
				}
				return;
			}
			case "zoomIn": case "zoomOut": v.magnify(action === "zoomIn" ? 1 : -1); break;
			case "fit": v.fit(); break;
			case "color": this.color = (this.color + 1) % colors.length; break;
			case "undo": v.undo(); break;
			case "pan": case "pen": case "arrow": case "rect": case "crop":
				this.tool = action;
				this.cursor = action === "pan" ? undefined : [Math.floor(v.width / 2), Math.floor(v.height / 4)];
		}
	}

	private extend(point: Point) {
		const [x, y] = this.points[this.points.length - 1];
		if (x === point[0] && y === point[1]) return;
		if (this.tool === "pan") {
			this.view.pan(point[0] - x, 2 * (point[1] - y));
			this.points = [point];
		} else if (this.tool === "pen") this.points.push(point);
		else this.points = [this.points[0], point];
	}

	private finish() {
		const points = this.points;
		this.points = [];
		if (this.tool === "pan") return;
		try {
			this.view.commit(this.tool, points, colors[this.color]);
		} catch {
			this.status = "绘制失败，请放大图片或缩短笔画";
		}
	}

	private pointer({ type, x, y, wheelDelta }: Pointer) {
		if (this.busy || this.disposed || !this.view.width) return;
		const v = this.view;
		this.keyboardCursor = false;
		const row = y - v.top;
		if (type === "wheel") {
			if (!this.pending && !this.points.length && wheelDelta && row >= 0 && row < v.height / 2) {
				v.magnify(-Math.sign(wheelDelta), x + 0.5, 2 * row + 1);
			}
			return;
		}
		const button = this.buttons.find(b => b.row === y && b.start <= x && x < b.end)?.action;
		const point: Point = [clamp(x, v.width - 1), clamp(row, v.height / 2 - 1)];
		if (type === "press") {
			this.pressed = button;
			this.points = [];
			if (this.pending || row < 0 || row >= v.height / 2) return;
			this.status = "";
			if (this.tool === "pan" || v.pixel(point, false)) this.points = [point];
		} else if (type === "release" && this.pressed) {
			if (this.pressed === button) void this.perform(button);
			this.pressed = undefined;
		} else if (this.points.length) {
			this.extend(point);
			if (type === "release") this.finish();
		}
		if (this.tool !== "pan" && !button && row >= 0 && row < v.height / 2) this.cursor = point;
	}

	handleMouse(event: TuiMouseEvent) {
		if (event.type === "wheel" || (event.button === "left" && event.type !== "click" && event.type !== "move")) {
			this.pointer(event);
			this.tui.requestRender();
		}
		return { handled: true, capture: event.type === "press", render: false };
	}

	handleInput(data: string) {
		if (this.tui.mode === "regular" && data.startsWith("\x1b[<")) {
			const mouse = parseMouse(data);
			if (mouse) this.pointer(mouse);
		} else {
			const action = actions.find(id => this.keys.get(id)!.some(key => matchesKey(data, key)));
			if (action) {
				if (action !== "kitty") this.keyboardCursor = true;
				void this.perform(action);
			}
		}
		this.tui.requestRender();
	}

	render(width: number): string[] {
		const v = this.view;
		const rows = this.tui.terminal.rows;
		const key = (action: Action) => (this.keys.get(action)?.[0] ?? "").replace(/[\p{Cc}\p{Bidi_Control}]/gu, "");
		const lines: string[] = [""];
		this.buttons = [];
		let col = 0;
		const add = (action: Action, label: string, showKey = width >= 65) => {
			const hint = key(action);
			const text = ` ${label}${hint && showKey ? ` ${hint}` : ""} `;
			const size = visibleWidth(text);
			if (col && col + size > width) { lines.push(""); col = 0; }
			const row = lines.length - 1;
			this.buttons.push({ action, row, start: col, end: col + size });
			lines[row] += action === this.tool ? `\x1b[7m${text}\x1b[27m` : this.theme.fg("accent", text);
			col += size;
		};
		if (this.pictures.length > 1) {
			add("previous", "上张");
			add("next", "下张");
		}
		add("fit", "适应");
		add("zoomOut", "缩小");
		add("zoomIn", "放大");
		for (const tool of Object.keys(tools) as Tool[]) add(tool, tools[tool]);
		add("color", `颜色 \x1b[38;2;${colors[this.color].join(";")}m██\x1b[39m`);
		add("undo", "撤销");
		add("save", "保存副本");
		add("external", "外部打开");
		add("close", "关闭");
		// Keep the same width in both modes so toggling never resets zoom or pan.
		const protocol = this.graphics.label;
		add("kitty", this.graphics.enabled ? `[${protocol}]/ANSI` : `${protocol}/[ANSI]`, true);
		if (this.pending) {
			// Keep the canvas in place so cancelling the prompt preserves zoom and pan.
			const toolbarRows = lines.length;
			lines.splice(0, lines.length, "");
			this.buttons = [];
			col = 0;
			add("close", "取消", true);
			add("discard", "放弃修改", true);
			while (lines.length < toolbarRows) lines.push("");
		}
		const height = rows - lines.length - 2;
		if (height < 1 || width < 20) {
			this.graphics.hide();
			this.buttons = [];
			return [truncateToWidth(`请放大终端 ${key("close")} 退出`, width)];
		}
		if (v.resize(width, height, lines.length + 1, this.graphics.cell)) {
			this.points = [];
			if (this.cursor) this.cursor = [Math.floor(width / 2), Math.floor(height / 2)];
		}
		const label = this.pictures[this.index].label.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "");
		const title = `${this.index + 1}/${this.pictures.length}  ${label}  ${v.doc.width}×${v.doc.height}  适应×${v.zoom.toFixed(2)}`;
		lines.push(this.theme.fg(v.doc.dirty ? "warning" : "muted", (v.doc.dirty ? "未保存  " : "") + title));
		const cursor = this.keyboardCursor ? this.cursor : undefined;
		const editing = this.tool !== "pan" && (this.points.length > 0 || cursor !== undefined);
		const pixels = this.graphics.enabled && this.focused && !editing;
		const image = pixels ? Array<string>(height).fill(pixelBackdrop(width)) : [...v.render()];
		if (editing) preview(image, this.tool, this.points, cursor);
		if (pixels) this.graphics.draw(v.doc, v.cellBounds());
		else this.graphics.hide();
		const hint = this.tool === "pan" ? "滚轮缩放，拖动或方向键平移" : `拖动${tools[this.tool]}，或方向键定位、${key("mark")} 开始/结束`;
		const mode = editing && this.graphics.enabled ? "临时使用 ANSI  " : "";
		const footer = this.pending ? "尚未保存，确定放弃修改？" : this.status || `${mode}${hint}  ${key("close")} 取消/退出`;
		return [...lines.map(line => truncateToWidth(line, width)), ...image, truncateToWidth(this.theme.fg("muted", footer), width)];
	}
}

// Return a picture only when the caller should use the external viewer.
export async function showImageDialog(ctx: ExtensionContext, pictures: Picture[], initial: Picture, saved: Saved): Promise<Picture | undefined> {
	const index = pictures.indexOf(initial);
	if (ctx.mode !== "tui" || index < 0 || process.env.TERM === "dumb") return initial;
	let dialog: ImageDialog | undefined;
	try {
		const doc = await ImageDocument.load(initial.path);
		return await ctx.ui.custom<Picture | undefined>((tui, theme, keys, done) => {
			dialog = new ImageDialog(tui, theme, done, pictures, index, saved, doc,
				keys.getKeys("tui.select.cancel"), keys.getKeys("tui.select.confirm"));
			return dialog;
		}, {
			overlay: true,
			overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" },
			blocked: { kind: "question", message: "图片预览" },
		});
	} catch {
		ctx.ui.notify("无法在终端解码或显示此图片，改用外部预览。", "warning");
		return initial;
	} finally {
		dialog?.dispose();
	}
}
