import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_PROSE_CHARS } from './prose-limit';

const saveEntity = vi.hoisted(() => vi.fn());
vi.mock('./db', () => ({ db: {} }));
vi.mock('./jobs', () => ({ queueUniverseMentions: async () => {} }));
vi.mock('./write-guard', () => ({ rateLimitWrites: () => {} }));
vi.mock('./entity-save.ts', () => ({ ENTITY_TYPE: {}, saveEntity }));

const { handleEntityPut } = await import('./entity-put');

const status = async (fields: object) => {
	const request = new Request('http://localhost/api/characters/x', {
		method: 'PUT',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ name: 'Mira', bodyMd: 'Words.', ...fields })
	});
	try {
		return (await handleEntityPut('character', 'x', request, 'user')).status;
	} catch (thrown) {
		return (thrown as { status: number }).status;
	}
};

beforeEach(() => {
	saveEntity.mockReset().mockResolvedValue({ ok: true, universeId: 'u', mentionsAffected: false });
});

describe('entry save length', () => {
	it('refuses any text over the prose limit before saving', async () => {
		const long = 'x'.repeat(MAX_PROSE_CHARS + 1);
		for (const fields of [
			{ bodyMd: long },
			{ summaryMd: long },
			{ storyNotesMd: long },
			{ aliases: [long] }
		])
			expect(await status(fields)).toBe(413);
		expect(saveEntity).not.toHaveBeenCalled();
		expect(await status({ summaryMd: 'Short.', aliases: ['M'] })).toBe(200);
	});
});
