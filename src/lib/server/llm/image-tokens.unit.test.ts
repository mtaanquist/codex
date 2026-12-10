import { describe, expect, it } from 'vitest';
import { imageTokens } from './gateway.ts';

const image = (width?: number, height?: number) => ({
	mediaType: 'image/png',
	data: '',
	width,
	height
});

describe('imageTokens', () => {
	it('caps a large image at what Claude keeps of it', () => {
		expect(imageTokens(image(2560, 2560), true)).toBe(4_800);
		expect(imageTokens(image(750, 100), true)).toBe(100);
	});

	it('counts a large image in full on other endpoints, which may not scale it down', () => {
		// A Qwen-VL style model spends about 8,400 tokens on this one.
		expect(imageTokens(image(2560, 2560), false)).toBeGreaterThanOrEqual(8_400);
		expect(imageTokens(image(750, 100), false)).toBe(100);
	});

	it('counts an image of unknown size as a full-size upload', () => {
		expect(imageTokens(image(), true)).toBe(4_800);
		expect(imageTokens(image(), false)).toBeGreaterThanOrEqual(8_400);
	});
});
