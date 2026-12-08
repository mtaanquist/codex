import { describe, it, expect } from 'vitest';
import { embeddingsReady, embeddingsServer, normaliseEmbeddings } from './config';

describe('normaliseEmbeddings', () => {
	it('is off and empty for an account that never set it up', () => {
		expect(normaliseEmbeddings(undefined)).toEqual({
			enabled: false,
			provider: 'custom',
			endpoint: '',
			apiKeyEnc: null,
			model: '',
			pricePerToken: undefined,
			dimensions: undefined,
			keyServer: undefined,
			lastServer: undefined,
			priceForNextServer: undefined,
			autoIndex: false
		});
	});

	it('reads automatic indexing as off unless it is stored as on', () => {
		expect(normaliseEmbeddings({ enabled: true }).autoIndex).toBe(false);
		expect(normaliseEmbeddings({ autoIndex: 'yes' }).autoIndex).toBe(false);
		expect(normaliseEmbeddings({ autoIndex: true }).autoIndex).toBe(true);
	});

	it('keeps a free price but drops a negative one and a bad size', () => {
		expect(normaliseEmbeddings({ pricePerToken: 0, dimensions: 768 })).toMatchObject({
			pricePerToken: 0,
			dimensions: 768
		});
		expect(normaliseEmbeddings({ pricePerToken: -1, dimensions: 1.5 })).toMatchObject({
			pricePerToken: undefined,
			dimensions: undefined
		});
	});
});

describe('embeddingsReady', () => {
	const set = normaliseEmbeddings({ enabled: true, endpoint: 'http://local/v1', model: 'm' });

	it('runs only when switched on, set up, and the Assistant is on', () => {
		expect(embeddingsReady(true, set)).toBe(true);
		// The Assistant's kill switch stops embeddings too.
		expect(embeddingsReady(false, set)).toBe(false);
		expect(embeddingsReady(true, { ...set, enabled: false })).toBe(false);
		expect(embeddingsReady(true, { ...set, endpoint: '' })).toBe(false);
		expect(embeddingsReady(true, { ...set, model: '' })).toBe(false);
		// A hosted provider needs a key; a custom server may need none.
		expect(embeddingsReady(true, { ...set, provider: 'openai' })).toBe(false);
		expect(embeddingsReady(true, { ...set, provider: 'openai', apiKeyEnc: 'enc' })).toBe(true);
		// A key saved for another provider is not used.
		expect(
			embeddingsReady(true, { ...set, provider: 'openai', apiKeyEnc: 'enc', keyServer: 'voyage' })
		).toBe(false);
	});
});

describe('embeddingsServer', () => {
	it('names a provider, or a custom server by its origin', () => {
		expect(embeddingsServer({ provider: 'openai', endpoint: 'https://api.openai.com/v1' })).toBe(
			'openai'
		);
		expect(embeddingsServer({ provider: 'custom', endpoint: 'http://Localhost:11434/v1/' })).toBe(
			'custom http://localhost:11434'
		);
		expect(
			embeddingsServer({ provider: 'custom', endpoint: 'http://127.0.0.1:11434/v1' })
		).not.toBe(embeddingsServer({ provider: 'custom', endpoint: 'http://localhost:11434/v1' }));
	});
});
