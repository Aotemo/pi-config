import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PhotonImage, resize, SamplingFilter } from "@silvia-odwyer/photon-node";

type Point = [number, number];
type RGB = [number, number, number];
type Frame = { width: number; height: number; pixels: Uint8Array; revision: symbol };
const maxBytes = 32 * 1024 * 1024;
const maxHistoryBytes = 96 * 1024 * 1024;
const uid = process.getuid?.();
const nativeName = /^pi-clipboard-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\.(png|jpe?g|webp)$/i;

async function location(path: string) {
	const directory = dirname(path);
	const name = basename(path);
	const remote = uid !== undefined && directory === `/tmp/pi-clipboard-${uid}`;
	const allowed = remote ? /^tmp[\w-]+\.png$/.test(name) : directory === tmpdir() && nativeName.test(name);
	if (!allowed || path !== join(directory, name)) {
		throw new Error("Not a clipboard image path");
	}
	const folder = await lstat(directory);
	if (!folder.isDirectory() || (remote && (folder.uid !== uid || (folder.mode & 0o7777) !== 0o700))) {
		throw new Error("Unsafe clipboard directory");
	}
	return { directory, remote };
}

async function readClipboard(path: string): Promise<Buffer> {
	const { remote } = await location(path);
	const before = await lstat(path);
	if (!before.isFile()) throw new Error("Expected a regular clipboard file");
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.nlink !== 1 ||
			(uid !== undefined && stat.uid !== uid) || (remote && (stat.mode & 0o7777) !== 0o600)) {
			throw new Error("Unsafe clipboard file");
		}
		if (!stat.size || stat.size > maxBytes) throw new Error("Expected a nonempty image up to 32 MiB");
		const data = Buffer.allocUnsafe(stat.size + 1);
		let offset = 0;
		while (offset < data.length) {
			const { bytesRead } = await file.read(data, offset, data.length - offset);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		if (offset !== stat.size) throw new Error("Clipboard image changed while reading");
		return data.subarray(0, offset);
	} finally {
		await file.close();
	}
}

// Inspect the actual image headers before allocating a decoded bitmap in WASM.
function dimensions(data: Buffer): Point {
	if (data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
		data.readUInt32BE(8) === 13 && data.toString("latin1", 12, 16) === "IHDR") {
		for (let pos = 33; pos + 12 <= data.length;) {
			const type = data.toString("latin1", pos + 4, pos + 8);
			pos += 12 + data.readUInt32BE(pos);
			if (type === "acTL" || type === "fcTL" || type === "fdAT") throw new Error("Animated PNG is not supported");
			if (type === "IEND" && pos === data.length) return [data.readUInt32BE(16), data.readUInt32BE(20)];
		}
	} else if (data[0] === 0xff && data[1] === 0xd8) {
		for (let pos = 2; data[pos] === 0xff;) {
			while (data[pos] === 0xff) pos++;
			const marker = data[pos++];
			const length = data.readUInt16BE(pos);
			if (length < 2 || pos + length > data.length || marker === 0xda) break;
			if (marker >= 0xc0 && marker <= 0xc2 && length >= 8) {
				return [data.readUInt16BE(pos + 5), data.readUInt16BE(pos + 3)];
			}
			pos += length;
		}
	} else if (data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP" &&
		data.readUInt32LE(4) + 8 === data.length) {
		let canvas: Point | undefined;
		let frame: Point | undefined;
		for (let pos = 12; pos + 8 <= data.length;) {
			const type = data.toString("latin1", pos, pos + 4);
			const size = data.readUInt32LE(pos + 4);
			const start = pos + 8;
			pos = start + size + (size & 1);
			if (pos > data.length) throw new Error("Truncated WebP");
			if (type === "ANIM" || type === "ANMF" || (type === "VP8X" && (data[start] & 2))) {
				throw new Error("Animated WebP is not supported");
			}
			if (type === "VP8X") {
				if (size !== 10 || start !== 20) throw new Error("Invalid WebP canvas");
				canvas = [data.readUIntLE(start + 4, 3) + 1, data.readUIntLE(start + 7, 3) + 1];
			} else if (type === "VP8 " || type === "VP8L") {
				if (frame || size < (type === "VP8 " ? 10 : 5)) throw new Error("Invalid WebP frame");
				if (type === "VP8 ") {
					frame = [data.readUInt16LE(start + 6) & 0x3fff, data.readUInt16LE(start + 8) & 0x3fff];
				} else {
					const bits = data.readUInt32LE(start + 1);
					frame = [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
				}
			}
		}
		if (frame && (!canvas || (canvas[0] === frame[0] && canvas[1] === frame[1]))) return frame;
	}
	throw new Error("Expected a static PNG, JPEG or WebP image");
}

function clamp(n: number, max: number): number {
	return Math.max(0, Math.min(max, Math.round(n)));
}

export class ImageDocument {
	private readonly history: Frame[] = [];
	private historyBytes = 0;
	private saved: symbol;

	private constructor(private readonly path: string, private frame: Frame) {
		this.saved = frame.revision;
	}

	static async load(path: string): Promise<ImageDocument> {
		const data = await readClipboard(path);
		const [width, height] = dimensions(data);
		if (!width || !height || width > 16384 || height > 16384 || width * height > 12_000_000) {
			throw new Error("Image must fit within 16384 pixels per side and 12 megapixels");
		}
		const image = PhotonImage.new_from_byteslice(data);
		try {
			if (image.get_width() !== width || image.get_height() !== height) throw new Error("Image dimensions mismatch");
			const pixels = image.get_raw_pixels();
			if (pixels.length !== width * height * 4) throw new Error("Invalid RGBA data");
			return new ImageDocument(path, { width, height, pixels, revision: Symbol() });
		} finally {
			image.free();
		}
	}

	get width(): number { return this.frame.width; }
	get height(): number { return this.frame.height; }
	get dirty(): boolean { return this.frame.revision !== this.saved; }
	get revision(): symbol { return this.frame.revision; }

	// Composite over white for preview only. The PNG retains unpainted alpha.
	sample(x: number, y: number): RGB {
		const { pixels, width, height } = this.frame;
		const i = 4 * (clamp(y, height - 1) * width + clamp(x, width - 1));
		const alpha = pixels[i + 3];
		if (alpha === 255) return [pixels[i], pixels[i + 1], pixels[i + 2]];
		return [
			255 - alpha + Math.round(pixels[i] * alpha / 255),
			255 - alpha + Math.round(pixels[i + 1] * alpha / 255),
			255 - alpha + Math.round(pixels[i + 2] * alpha / 255),
		];
	}

	draw(tool: "pen" | "arrow" | "rect" | "crop", points: Point[], color: RGB, thickness: number): void {
		if (!points.length) return;
		if (tool === "pen" && points.length > 65536) throw new Error("Too many stroke points");
		const { width, height, pixels } = this.frame;
		const point = ([x, y]: Point): Point => {
			if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("Invalid image coordinates");
			return [clamp(x, width - 1), clamp(y, height - 1)];
		};
		const [x, y] = point(points[0]);
		const [u, v] = point(points[points.length - 1]);
		let next: Frame;
		if (tool === "crop") {
			const w = Math.abs(u - x) + 1;
			const h = Math.abs(v - y) + 1;
			if (w === width && h === height) return;
			const cropped = new Uint8Array(w * h * 4);
			for (let row = 0; row < h; row++) {
				const start = ((Math.min(y, v) + row) * width + Math.min(x, u)) * 4;
				cropped.set(pixels.subarray(start, start + w * 4), row * w * 4);
			}
			next = { width: w, height: h, pixels: cropped, revision: Symbol() };
		} else {
			if (!Number.isFinite(thickness) || !color.every(Number.isFinite)) throw new Error("Invalid brush");
			next = { width, height, pixels: pixels.slice(), revision: Symbol() };
			const bitmap = new Uint32Array(next.pixels.buffer);
			const ink = new Uint32Array(new Uint8ClampedArray([...color, 255]).buffer)[0];
			const size = Math.max(1, clamp(thickness, 128));
			const radius = Math.floor(size / 2);
			let budget = 100_000_000;
			const line = (a: number, b: number, c: number, d: number) => {
				const steps = Math.max(Math.abs(c - a), Math.abs(d - b));
				budget -= (steps + 1) * size * size;
				if (budget < 0) throw new Error("Stroke too long");
				for (let i = 0; i <= steps; i++) {
					const t = steps ? i / steps : 0;
					const left = Math.round(a + (c - a) * t) - radius;
					const top = Math.round(b + (d - b) * t) - radius;
					if (left >= width || left + size <= 0) continue;
					for (let row = Math.max(0, top); row < Math.min(height, top + size); row++) {
						bitmap.fill(ink, row * width + Math.max(0, left), row * width + Math.min(width, left + size));
					}
				}
			};
			if (tool === "rect") {
				line(x, y, u, y);
				line(u, y, u, v);
				line(u, v, x, v);
				line(x, v, x, y);
			} else if (tool === "arrow") {
				line(x, y, u, v);
				const angle = Math.atan2(v - y, u - x);
				const head = Math.min(Math.hypot(u - x, v - y) * 0.45, Math.max(8, size * 4));
				for (const side of [angle - 0.55, angle + 0.55]) {
					line(u, v, Math.round(u - head * Math.cos(side)), Math.round(v - head * Math.sin(side)));
				}
			} else {
				let a = x, b = y;
				if (points.length === 1) line(a, b, a, b);
				for (let i = 1; i < points.length; i++) {
					const [c, d] = point(points[i]);
					line(a, b, c, d);
					a = c;
					b = d;
				}
			}
		}
		this.history.push(this.frame);
		this.historyBytes += pixels.byteLength;
		while (this.history.length > 32 || this.historyBytes > maxHistoryBytes) {
			this.historyBytes -= this.history.shift()!.pixels.byteLength;
		}
		this.frame = next;
	}

	undo(): void {
		const previous = this.history.pop();
		if (!previous) return;
		this.historyBytes -= previous.pixels.byteLength;
		this.frame = previous;
	}

	// Callers own the WASM allocation and release it after encoding.
	bitmap(): PhotonImage {
		return new PhotonImage(this.frame.pixels, this.width, this.height);
	}

	encodePng(maxWidth = this.width, maxHeight = this.height): Uint8Array {
		const { width, height } = this.frame;
		const scale = Math.min(1, maxWidth / width, maxHeight / height);
		const image = this.bitmap();
		let scaled: PhotonImage | undefined;
		let png: Uint8Array;
		try {
			if (scale < 1) {
				scaled = resize(image, Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)), SamplingFilter.CatmullRom);
			}
			png = (scaled ?? image).get_bytes();
		} finally {
			scaled?.free();
			image.free();
		}
		if (!png.length || png.length > maxBytes) throw new Error("PNG must fit within 32 MiB");
		return png;
	}

	async save(): Promise<string> {
		const revision = this.frame.revision;
		const png = this.encodePng();
		const { directory, remote } = await location(this.path);
		const path = join(directory, `${remote ? "tmp" : "pi-clipboard-"}${randomUUID()}.png`);
		if (path === this.path) throw new Error("Clipboard filename collision");
		const file = await open(path, "wx", 0o600);
		try {
			try {
				await file.writeFile(png);
			} finally {
				await file.close();
			}
		} catch (error) {
			await unlink(path).catch(() => {});
			throw error;
		}
		this.saved = revision;
		return path;
	}
}
