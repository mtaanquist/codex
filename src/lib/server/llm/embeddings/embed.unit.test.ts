import { describe, it, expect, vi } from 'vitest';
import type { Database } from '../../auth.ts';

// The two reads embed() makes before it sends anything, stubbed so that
// settings saved between them can be shown.
const reads = vi.hoisted(() => ({
	settings: { ready: true, model: 'm', server: 's' },
	resolved: { ready: true, model: 'm', server: 's', endpoint: 'http://e/v1', apiKey: '' }
}));

vi.mock('./config.ts', () => ({
	embeddingsSettings: async () => reads.settings,
	resolveEmbeddings: async () => reads.resolved,
	storyMuted: async () => false,
	saveEmbeddingsDimensions: async () => {}
}));

const { embed, EmbeddingsDisabledError } = await import('./embed.ts');

describe('embed', () => {
	it('sends nothing when the second read finds embeddings turned off (#1986)', async () => {
		reads.resolved = { ...reads.resolved, ready: false };
		const provider = { embed: vi.fn() };
		await expect(
			embed({} as Database, 'u', ['a'], {}, { provider, http: vi.fn() })
		).rejects.toBeInstanceOf(EmbeddingsDisabledError);
		expect(provider.embed).not.toHaveBeenCalled();
	});
});
