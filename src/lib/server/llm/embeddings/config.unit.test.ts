import { describe, it, expect } from 'vitest';
import { embeddingsServer, readEmbeddings } from './config';

const profile = { id: 'p', provider: 'custom', endpoint: 'http://local/v1', hasKeyEnc: false };
const source = {
	assistantEnabled: true,
	use: { enabled: true },
	pick: { model: 'm' },
	profile
};

describe('readEmbeddings', () => {
	it('is off and empty for an account that never set it up', () => {
		expect(readEmbeddings(undefined)).toMatchObject({
			enabled: false,
			hasKey: false,
			firstSetup: true,
			settings: { ready: false, profileId: null, model: '', autoIndex: false }
		});
	});

	it('runs only when switched on, set up, and the Assistant is on', () => {
		const ready = (raw: object) => readEmbeddings(raw).settings.ready;
		expect(ready(source)).toBe(true);
		// The Assistant's kill switch stops embeddings too.
		expect(ready({ ...source, assistantEnabled: false })).toBe(false);
		expect(ready({ ...source, use: {} })).toBe(false);
		expect(ready({ ...source, profile: null })).toBe(false);
		expect(ready({ ...source, profile: { ...profile, endpoint: '' } })).toBe(false);
		expect(ready({ ...source, pick: null })).toBe(false);
		// A hosted provider needs a key; a custom server may need none.
		const openai = { ...profile, provider: 'openai', endpoint: 'https://api.openai.com/v1' };
		expect(ready({ ...source, profile: openai })).toBe(false);
		expect(ready({ ...source, profile: { ...openai, hasKeyEnc: true } })).toBe(true);
		// A key saved for another server is not used.
		expect(ready({ ...source, profile: { ...openai, hasKeyEnc: true, keyServer: 'voyage' } })).toBe(
			false
		);
	});

	it("takes the price and size of the picked model from the profile's models", () => {
		const models = { m: { pricePerToken: 0, dimensions: 768 }, n: { pricePerToken: -1 } };
		expect(readEmbeddings({ ...source, profile: { ...profile, models } }).settings).toMatchObject({
			price: { prompt: 0, completion: 0 },
			dimensions: 768
		});
		const other = readEmbeddings({
			...source,
			pick: { model: 'n' },
			profile: { ...profile, models }
		});
		expect(other.settings.price).toBeUndefined();
	});

	it('reads automatic indexing as off unless it is stored as on', () => {
		expect(readEmbeddings({ use: { autoIndex: 'yes' } }).settings.autoIndex).toBe(false);
		expect(readEmbeddings({ use: { autoIndex: true } }).settings.autoIndex).toBe(true);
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
