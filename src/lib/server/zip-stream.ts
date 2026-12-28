import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import { Deflate, deflateSync, strToU8 } from 'fflate';
import type { AssetObjectStore } from './assets.ts';

// Exports and edition files stream into the zip and on to the bucket, entry by entry,
// so the archive never sits in memory (in the worker too). The records are written here,
// not by fflate's streaming Zip, which marks stored entries "sizes follow the data" and
// some EPUB readers refuse that: entries in hand get real sizes, streamed ones are
// deflated (level 0 for images).

// `stored` skips compression for an entry in hand: the EPUB mimetype, which
// the spec requires uncompressed. Streamed entries are always deflated, and
// made smaller only with `compress`, since most are images.
export type ZipEntry =
	| { path: string; data: Uint8Array; stored?: boolean }
	| { path: string; data: () => Promise<AsyncIterable<Uint8Array>>; compress?: boolean };
export type ZipArchive = { filename: string; entries: ZipEntry[] };

export function textEntry(path: string, text: string): ZipEntry {
	return { path, data: strToU8(text) };
}

// A bundled image, read from its source only when the zip reaches it.
export function assetEntry(
	path: string,
	asset: { open(): Promise<AsyncIterable<Uint8Array>> }
): ZipEntry {
	return { path, data: () => asset.open() };
}

const FLAG_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
// From here on a count, size or offset does not fit its field, which then holds
// this value for "see the Zip64 record". Overridable so the boundary is testable
// without 4 GB.
// shortcut: the record after a streamed entry stays 32-bit, wrong for a reader
// that skips the directory and an entry over 4 GB, until an export has one.
const ZIP_LIMITS = { entries: 0xffff, bytes: 0xffffffff };

type EntryRecord = {
	name: Uint8Array;
	flag: number;
	method: 0 | 8;
	crc: number;
	compressed: number;
	size: number;
	offset: number;
};

// A fixed-size little-endian record, optionally followed by a file name.
function record(length: number, fill: (view: DataView) => void, name?: Uint8Array): Uint8Array {
	const out = new Uint8Array(length + (name?.byteLength ?? 0));
	fill(new DataView(out.buffer));
	if (name) out.set(name, length);
	return out;
}

function dosTime(date: Date): { time: number; day: number } {
	return {
		time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
		day: ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
	};
}

export async function* zipChunks(
	entries: Iterable<ZipEntry>,
	limits = ZIP_LIMITS
): AsyncGenerator<Uint8Array> {
	const { time, day } = dosTime(new Date());
	const written: EntryRecord[] = [];
	let offset = 0;
	const emit = (chunk: Uint8Array) => {
		offset += chunk.byteLength;
		return chunk;
	};
	const fits = (value: number) => value < limits.bytes;
	const field = (value: number) => (fits(value) ? value : 0xffffffff);
	// With the descriptor flag set, the CRC and sizes here are zero and follow
	// the data instead.
	const localHeader = (r: EntryRecord) =>
		record(
			30,
			(v) => {
				v.setUint32(0, 0x04034b50, true);
				v.setUint16(4, 20, true);
				v.setUint16(6, r.flag, true);
				v.setUint16(8, r.method, true);
				v.setUint16(10, time, true);
				v.setUint16(12, day, true);
				v.setUint32(14, r.crc, true);
				v.setUint32(18, r.compressed, true);
				v.setUint32(22, r.size, true);
				v.setUint16(26, r.name.byteLength, true);
			},
			r.name
		);

	for (const entry of entries) {
		const name = strToU8(entry.path);
		const flag = name.byteLength === entry.path.length ? 0 : FLAG_UTF8;

		if (entry.data instanceof Uint8Array) {
			const stored = 'stored' in entry && entry.stored === true;
			const body = stored ? entry.data : deflateSync(entry.data, { level: 6 });
			const r: EntryRecord = {
				name,
				flag,
				method: stored ? 0 : 8,
				crc: crc32(entry.data),
				compressed: body.byteLength,
				size: entry.data.byteLength,
				offset
			};
			yield emit(localHeader(r));
			yield emit(body);
			written.push(r);
			continue;
		}

		const r: EntryRecord = {
			name,
			flag: flag | FLAG_DESCRIPTOR,
			method: 8,
			crc: 0,
			compressed: 0,
			size: 0,
			offset
		};
		yield emit(localHeader(r));
		// fflate's Deflate is synchronous, so its output is ready as soon as a
		// push returns; handing it on after every push keeps one chunk in memory.
		const out: Uint8Array[] = [];
		const deflate = new Deflate({ level: 'compress' in entry && entry.compress ? 6 : 0 }, (chunk) =>
			out.push(chunk)
		);
		const drain = function* () {
			while (out.length > 0) {
				const chunk = out.shift()!;
				r.compressed += chunk.byteLength;
				yield emit(chunk);
			}
		};
		for await (const chunk of await entry.data()) {
			r.crc = crc32(chunk, r.crc);
			r.size += chunk.byteLength;
			deflate.push(chunk);
			yield* drain();
		}
		deflate.push(new Uint8Array(0), true);
		yield* drain();
		yield emit(
			record(16, (v) => {
				v.setUint32(0, 0x08074b50, true);
				v.setUint32(4, r.crc, true);
				v.setUint32(8, field(r.compressed), true);
				v.setUint32(12, field(r.size), true);
			})
		);
		written.push(r);
	}

	const directoryStart = offset;
	for (const r of written) {
		const large = [r.size, r.compressed, r.offset].filter((value) => !fits(value));
		const extra = large.length > 0 ? 4 + 8 * large.length : 0;
		yield emit(
			record(
				46,
				(v) => {
					v.setUint32(0, 0x02014b50, true);
					v.setUint16(4, extra ? 45 : 20, true);
					v.setUint16(6, extra ? 45 : 20, true);
					v.setUint16(8, r.flag, true);
					v.setUint16(10, r.method, true);
					v.setUint16(12, time, true);
					v.setUint16(14, day, true);
					v.setUint32(16, r.crc, true);
					v.setUint32(20, field(r.compressed), true);
					v.setUint32(24, field(r.size), true);
					v.setUint16(28, r.name.byteLength, true);
					v.setUint16(30, extra, true);
					v.setUint32(42, field(r.offset), true);
				},
				r.name
			)
		);
		if (extra === 0) continue;
		yield emit(
			record(extra, (v) => {
				v.setUint16(0, 1, true);
				v.setUint16(2, extra - 4, true);
				large.forEach((value, i) => v.setBigUint64(4 + 8 * i, BigInt(value), true));
			})
		);
	}
	const directorySize = offset - directoryStart;
	const many = written.length >= limits.entries;
	if (many || !fits(offset)) {
		const at = offset;
		yield emit(
			record(56, (v) => {
				v.setUint32(0, 0x06064b50, true);
				v.setBigUint64(4, 44n, true);
				v.setUint16(12, 45, true);
				v.setUint16(14, 45, true);
				v.setBigUint64(24, BigInt(written.length), true);
				v.setBigUint64(32, BigInt(written.length), true);
				v.setBigUint64(40, BigInt(directorySize), true);
				v.setBigUint64(48, BigInt(directoryStart), true);
			})
		);
		yield emit(
			record(20, (v) => {
				v.setUint32(0, 0x07064b50, true);
				v.setBigUint64(8, BigInt(at), true);
				v.setUint32(16, 1, true);
			})
		);
	}
	yield emit(
		record(22, (v) => {
			v.setUint32(0, 0x06054b50, true);
			v.setUint16(8, many ? 0xffff : written.length, true);
			v.setUint16(10, many ? 0xffff : written.length, true);
			v.setUint32(12, field(directorySize), true);
			v.setUint32(16, field(directoryStart), true);
		})
	);
}

// The whole archive as bytes, for tests and callers that need it in hand.
export async function zipBytes(
	entries: Iterable<ZipEntry>,
	limits = ZIP_LIMITS
): Promise<Uint8Array> {
	const parts: Uint8Array[] = [];
	for await (const chunk of zipChunks(entries, limits)) parts.push(chunk);
	return Buffer.concat(parts);
}

// Streams the archive into the store and returns its size in bytes.
export async function uploadZip(
	store: Pick<AssetObjectStore, 'upload'>,
	key: string,
	entries: Iterable<ZipEntry>,
	contentType: string
): Promise<number> {
	let size = 0;
	async function* counted() {
		for await (const chunk of zipChunks(entries)) {
			size += chunk.byteLength;
			yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		}
	}
	await store.upload(key, Readable.from(counted()), contentType);
	return size;
}
