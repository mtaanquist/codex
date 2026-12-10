import { describe, it, expect } from 'vitest';
import { imageSize, sniffImageType } from './media-types';

describe('sniffImageType', () => {
	it('detects each accepted image type from its magic bytes', () => {
		expect(sniffImageType(Buffer.from('89504e470d0a1a0a', 'hex'))).toBe('image/png');
		expect(sniffImageType(Buffer.from('ffd8ffe000104a46', 'hex'))).toBe('image/jpeg');
		expect(sniffImageType(Buffer.from('474946383961', 'hex'))).toBe('image/gif');
		// "RIFF" + 4 size bytes + "WEBP"
		expect(sniffImageType(Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'binary'))).toBe(
			'image/webp'
		);
		// ISO box: 4 size bytes + "ftyp" + "avif"
		expect(sniffImageType(Buffer.from('\x00\x00\x00\x18ftypavif', 'binary'))).toBe('image/avif');
	});

	it('returns null for non-image and too-short bytes', () => {
		expect(sniffImageType(Buffer.from('this is not an image'))).toBeNull();
		expect(sniffImageType(Buffer.from('GIF', 'ascii'))).toBeNull();
		expect(sniffImageType(Buffer.alloc(0))).toBeNull();
		// A RIFF container that is not WEBP (e.g. a WAV) is refused.
		expect(sniffImageType(Buffer.from('RIFF\x00\x00\x00\x00WAVEfmt ', 'binary'))).toBeNull();
	});
});

describe('imageSize', () => {
	it('reads the size from a PNG header', () => {
		const png = Buffer.alloc(24);
		Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(png);
		png.writeUInt32BE(640, 16);
		png.writeUInt32BE(480, 20);
		expect(imageSize(png)).toEqual({ width: 640, height: 480 });
	});

	it('reads the size from a GIF header', () => {
		const gif = Buffer.from('GIF89a\x20\x03\x58\x02', 'binary');
		expect(imageSize(gif)).toEqual({ width: 800, height: 600 });
	});

	it('reads the size from a JPEG start-of-frame after other segments', () => {
		const jpeg = Buffer.from(
			'ffd8' + 'ffe0000410' + '00' + 'ffc0001108' + '0438' + '0780' + '03' + '00'.repeat(12),
			'hex'
		);
		expect(imageSize(jpeg)).toEqual({ width: 1920, height: 1080 });
	});

	it('reads the size from an extended WebP header', () => {
		const webp = Buffer.alloc(30);
		webp.write('RIFF', 0, 'ascii');
		webp.write('WEBPVP8X', 8, 'ascii');
		webp.writeUIntLE(8999, 24, 3);
		webp.writeUIntLE(99, 27, 3);
		expect(imageSize(webp)).toEqual({ width: 9000, height: 100 });
	});

	it('is null for a header it cannot read', () => {
		expect(imageSize(Buffer.from('89504e470d0a1a0a', 'hex'))).toBeNull();
		expect(imageSize(Buffer.from('not an image'))).toBeNull();
	});
});
