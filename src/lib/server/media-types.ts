// The image types Codex accepts and their file extensions, in one place.
// SVG is deliberately absent: it can carry scripts, and assets are served
// back on our own origin. Uploads validate against these, and exports use
// the extensions when naming bundled files.
export const IMAGE_EXTENSIONS: Record<string, string> = {
	'image/png': 'png',
	'image/jpeg': 'jpg',
	'image/webp': 'webp',
	'image/gif': 'gif',
	'image/avif': 'avif'
};

// The extension for a stored content type, with a safe fallback for the
// odd legacy row whose type is no longer in the set.
export function extensionFor(contentType: string): string {
	return IMAGE_EXTENSIONS[contentType] ?? 'bin';
}

// Detects the image type from the file's leading bytes (its magic number), so
// a client cannot store arbitrary bytes under a lying content type and have
// them served back on our own origin. Returns null when the bytes are not one
// of the accepted image types.
export function sniffImageType(bytes: Buffer): string | null {
	if (bytes.length < 4) return null;
	// PNG: 89 50 4E 47 0D 0A 1A 0A
	if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
		return 'image/png';
	}
	// JPEG: FF D8 FF
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
	// GIF: "GIF8"
	if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
		return 'image/gif';
	}
	// WEBP: "RIFF"...."WEBP"
	if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
		return 'image/webp';
	}
	// AVIF: an ISO base-media "ftyp" box branded avif/avis.
	if (bytes.toString('ascii', 4, 8) === 'ftyp') {
		const brand = bytes.toString('ascii', 8, 12);
		if (brand === 'avif' || brand === 'avis') return 'image/avif';
	}
	return null;
}

export type ImageSize = { width: number; height: number };

// An image's pixel size from its header, for the types a model is sent (PNG,
// JPEG, GIF, WebP). Null when the header cannot be read, so the caller treats
// the size as unknown rather than guessing.
export function imageSize(bytes: Buffer): ImageSize | null {
	const size = (width: number, height: number) =>
		width > 0 && height > 0 ? { width, height } : null;
	const type = sniffImageType(bytes);
	try {
		if (type === 'image/png' && bytes.toString('ascii', 12, 16) === 'IHDR') {
			return size(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
		}
		if (type === 'image/gif' && bytes.length >= 10) {
			return size(bytes.readUInt16LE(6), bytes.readUInt16LE(8));
		}
		if (type === 'image/webp') {
			const chunk = bytes.toString('ascii', 12, 16);
			if (chunk === 'VP8X') {
				return size(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1);
			}
			if (chunk === 'VP8L' && bytes[20] === 0x2f) {
				const bits = bytes.readUInt32LE(21);
				return size((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
			}
			if (chunk === 'VP8 ') {
				return size(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
			}
			return null;
		}
		if (type === 'image/jpeg') {
			// Walk the segments to the first start-of-frame marker.
			let at = 2;
			while (at + 9 < bytes.length) {
				if (bytes[at] !== 0xff) return null;
				const marker = bytes[at + 1];
				if (marker === 0xff) {
					at += 1;
					continue;
				}
				const isFrame =
					marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
				if (isFrame) return size(bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5));
				at += 2 + bytes.readUInt16BE(at + 2);
			}
		}
	} catch {
		// A header cut short: the size is unknown.
	}
	return null;
}
