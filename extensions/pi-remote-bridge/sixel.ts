import { crop, PhotonImage, resize, SamplingFilter } from "@silvia-odwyer/photon-node";
import type { ImageDocument } from "./image-document.ts";

export type PixelImage = Pick<ImageDocument, "revision" | "width" | "height" | "encodePng"> &
	Partial<Pick<ImageDocument, "bitmap">>;

type Axis = { from: number; size: number; count: number };
export type Cell = { width: number; height: number };

// 216 colors plus a finer gray ramp for antialiased text on dark backgrounds.
function quantize(data: Uint8Array, index: number): number {
	const alpha = data[index + 3] / 255;
	const r = 255 - (255 - data[index]) * alpha;
	const g = 255 - (255 - data[index + 1]) * alpha;
	const b = 255 - (255 - data[index + 2]) * alpha;
	if (Math.max(r, g, b) - Math.min(r, g, b) < 12) return 216 + Math.round((r + g + b) * 39 / 765);
	return Math.round(r / 51) * 36 + Math.round(g / 51) * 6 + Math.round(b / 51);
}

function define(color: number): string {
	const gray = Math.round((color - 216) * 100 / 39);
	const rgb = color >= 216 ? [gray, gray, gray] : [Math.floor(color / 36) * 20, Math.floor(color / 6) % 6 * 20, color % 6 * 20];
	return `#${color};2;${rgb.join(";")}`;
}

// Each sixel column encodes six vertical pixels. Only visit colors present in
// the band, omitting trailing blanks and compressing solid horizontal runs.
function encode(data: Uint8Array, width: number, height: number, cellHeight: number) {
	const chunks: { row: number; body: string }[] = [];
	const masks = new Uint8Array(width * 256);
	const ends = new Uint16Array(256);
	let group = 6;
	while (group % cellHeight) group += 6;
	let total = 0;
	for (let top = 0; top < height;) {
		const start = top;
		const defined = new Set<number>();
		let body = "";
		do {
			const colors: number[] = [];
			for (let y = 0; y < 6 && top + y < height; y++) {
				for (let x = 0, i = (top + y) * width * 4; x < width; x++, i += 4) {
					const color = quantize(data, i);
					if (!ends[color]) colors.push(color);
					ends[color] = Math.max(ends[color], x + 1);
					masks[color * width + x] |= 1 << y;
				}
			}
			if (top !== start) body += "-";
			for (const color of colors) {
				if (color !== colors[0]) body += "$";
				body += defined.has(color) ? `#${color}` : define(color);
				defined.add(color);
				const offset = color * width, end = offset + ends[color];
				for (let i = offset; i < end;) {
					const mask = masks[i], symbol = String.fromCharCode(63 + mask);
					let next = i + 1;
					while (next < end && masks[next] === mask) next++;
					const n = next - i;
					body += n > 3 ? `!${n}${symbol}` : symbol.repeat(n);
					i = next;
				}
				masks.fill(0, offset, end);
				ends[color] = 0;
			}
			top += 6;
			// Split only at cell boundaries so tmux can position each DCS independently.
			if (body.length > 900_000) throw new Error("Sixel band too large");
		} while (top < height && (body.length < 256_000 || top % group));
		total += body.length;
		if (total > 4_000_000) throw new Error("Sixel frame too large");
		chunks.push({ row: start / cellHeight, body: `\x1bP0;1q"1;1;${width};${Math.min(height, top) - start}${body}\x1b\\` });
	}
	return chunks;
}

export function sixel(doc: PixelImage, x: Axis, y: Axis, cell: Cell, raster?: Cell) {
	const width = raster?.width ?? x.count * cell.width, height = raster?.height ?? y.count * cell.height;
	if (!Number.isSafeInteger(cell.height) || cell.height < 1 || cell.height > 128 || !Number.isSafeInteger(width) ||
		width < 1 || width > 4096 || height < 1 || height > 4096 || width * height > 3_000_000) throw new Error("Invalid Sixel dimensions");
	const source = doc.bitmap?.() ?? PhotonImage.new_from_byteslice(doc.encodePng());
	let region: PhotonImage | undefined, scaled: PhotonImage | undefined;
	try {
		if (x.size !== doc.width || y.size !== doc.height) {
			region = crop(source, x.from, y.from, x.from + x.size, y.from + y.size);
		}
		if (width !== x.size || height !== y.size) {
			scaled = resize(region ?? source, width, height, SamplingFilter.CatmullRom);
		}
		return encode((scaled ?? region ?? source).get_raw_pixels(), width, height, cell.height);
	} finally {
		scaled?.free();
		region?.free();
		source.free();
	}
}
