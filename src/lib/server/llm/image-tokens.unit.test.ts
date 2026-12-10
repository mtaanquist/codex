import { describe, expect, it } from 'vitest';
import { imageTokens, uncappedImages } from './gateway.ts';
import { PROVIDER_IDS } from './providers/presets.ts';

const image = (width?: number, height?: number) => ({
	mediaType: 'image/png',
	data: '',
	width,
	height
});

describe('imageTokens', () => {
	it('caps a large image at what a hosted model keeps of it', () => {
		expect(imageTokens(image(2560, 2560), false)).toBe(4_800);
		expect(imageTokens(image(750, 100), false)).toBe(100);
	});

	it('counts a large image in full where it may not be scaled down', () => {
		// A Qwen-VL style model spends about 8,400 tokens on this one.
		expect(imageTokens(image(2560, 2560), true)).toBeGreaterThanOrEqual(8_400);
		expect(imageTokens(image(750, 100), true)).toBe(100);
	});

	it('counts an image of unknown size as a full-size upload', () => {
		expect(imageTokens(image(), false)).toBe(4_800);
		expect(imageTokens(image(), true)).toBeGreaterThanOrEqual(8_400);
	});
});

describe('uncappedImages', () => {
	it('counts images uncapped only on an endpoint the writer set up', () => {
		expect(PROVIDER_IDS.filter(uncappedImages)).toEqual(['custom']);
	});
});
