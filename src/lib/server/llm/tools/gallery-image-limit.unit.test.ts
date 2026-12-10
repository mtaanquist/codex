import { describe, it, expect } from 'vitest';
import { GALLERY_IMAGE_BYTES } from '#lib/image-shrink';
import { MAX_TOOL_IMAGE_BYTES } from './dispatch';

describe('gallery image size', () => {
	it('shrinks gallery uploads to a size the Assistant can be shown', () => {
		expect(GALLERY_IMAGE_BYTES).toBeLessThanOrEqual(MAX_TOOL_IMAGE_BYTES);
	});
});
