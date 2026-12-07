import type { OpenedProjectFile } from "./project-files.js";

const CHUNK_BYTES = 64 * 1024;
const CHECKPOINT_LINES = 256;

export class NonTextFile extends Error {
	constructor() {
		super("Not a UTF‑8 text file");
	}
}

function decode(decoder: TextDecoder, chunk: Uint8Array, stream = false): string {
	try {
		return decoder.decode(chunk, { stream });
	} catch (error) {
		if (error instanceof TypeError) throw new NonTextFile();
		throw error;
	}
}

export class TextDocument {
	private readonly checkpoints = [0];
	availableLines = 0;
	scannedBytes = 0;
	complete = false;

	constructor(private readonly file: OpenedProjectFile) {}

	async scan(signal: AbortSignal, onProgress: () => void): Promise<void> {
		const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
		const decoder = new TextDecoder("utf-8", { fatal: true });
		let line = 1;
		while (this.scannedBytes < this.file.size) {
			signal.throwIfAborted();
			const len = Math.min(buffer.length, this.file.size - this.scannedBytes);
			const { bytesRead } = await this.file.handle.read(buffer, 0, len, this.scannedBytes);
			signal.throwIfAborted();
			if (bytesRead === 0) break;
			const chunk = buffer.subarray(0, bytesRead);
			if (chunk.includes(0) || (this.scannedBytes === 0 && chunk.subarray(0, 5).toString() === "%PDF-")) {
				throw new NonTextFile();
			}
			decode(decoder, chunk, true);
			for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, nl + 1)) {
				line++;
				if ((line - 1) % CHECKPOINT_LINES === 0) this.checkpoints.push(this.scannedBytes + nl + 1);
			}
			this.availableLines = line;
			this.scannedBytes += bytesRead;
			onProgress();
		}
		signal.throwIfAborted();
		decode(decoder, new Uint8Array());
		this.availableLines = line;
		this.complete = true;
		onProgress();
	}

	/**
	 * Read only a bounded window of decoded characters, not the entire file or even entire long lines.
	 * Checkpoints are byte offsets for every Nth line; a partially loaded last line is safe to display.
	 */
	async readWindow(
		firstLine: number,
		rows: number,
		column: number,
		characters: number,
		signal: AbortSignal,
	): Promise<string[]> {
		const lastLine = Math.min(this.availableLines, firstLine + rows - 1);
		if (lastLine < firstLine) return [];
		const checkpoint = Math.floor((firstLine - 1) / CHECKPOINT_LINES);
		let position = this.checkpoints[checkpoint] ?? 0;
		let line = 1 + checkpoint * CHECKPOINT_LINES;
		const end = this.scannedBytes;
		const complete = this.complete;
		const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
		const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
		const result: string[] = [];
		let text = "";
		let offset = 0;

		const append = (chunk: Uint8Array, stream: boolean) => {
			let part = decode(decoder, chunk, stream);
			if (line === 1 && offset === 0) part = part.replace(/^\uFEFF/, "");
			const start = Math.max(0, column - offset);
			const finish = Math.min(part.length, column + characters - offset);
			if (finish > start) text += part.slice(start, finish);
			offset += part.length;
		};

		while (position < end && line <= lastLine) {
			signal.throwIfAborted();
			const { bytesRead } = await this.file.handle.read(buffer, 0, Math.min(buffer.length, end - position), position);
			signal.throwIfAborted();
			if (!bytesRead) break;
			const chunk = buffer.subarray(0, bytesRead);
			let start = 0;
			while (start < bytesRead && line <= lastLine) {
				const newline = chunk.indexOf(10, start);
				const finish = newline === -1 ? bytesRead : newline;
				if (line >= firstLine) append(chunk.subarray(start, finish), newline === -1);
				if (newline === -1) break;
				if (line >= firstLine) result.push(text.replace(/\r$/, ""));
				text = "";
				offset = 0;
				line++;
				start = newline + 1;
			}
			position += bytesRead;
		}
		if (line >= firstLine && line <= lastLine) {
			if (complete) append(new Uint8Array(), false);
			result.push(text.replace(/\r$/, ""));
		}
		return result;
	}

	close(): Promise<void> {
		return this.file.handle.close();
	}
}
