import { describe, it, expect } from 'vitest';
import { isTransientDbError, isUniqueViolation } from './db-errors';

const clash = (constraint: string) => ({ cause: { code: '23505', constraint } });

describe('isUniqueViolation', () => {
	it('matches any unique violation without a constraint name', () => {
		expect(isUniqueViolation(clash('stories_owner_slug_idx'))).toBe(true);
		expect(isUniqueViolation({ cause: { code: '23503' } })).toBe(false);
		expect(isUniqueViolation(new Error('plain'))).toBe(false);
	});

	it('matches only the named constraint when one is given', () => {
		expect(isUniqueViolation(clash('stories_owner_slug_idx'), 'stories_owner_slug_idx')).toBe(true);
		expect(isUniqueViolation(clash('character_story_notes_unique'), 'stories_owner_slug_idx')).toBe(
			false
		);
	});
});

describe('isTransientDbError', () => {
	const server = (code: string) => ({ cause: { severity: 'ERROR', code } });

	it('counts the connection, resources and clashes as passing', () => {
		for (const code of ['08006', '40001', '40P01', '53300', '57P01', '58030', '55P03'])
			expect(isTransientDbError(server(code))).toBe(true);
		expect(
			isTransientDbError({ cause: Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }) })
		).toBe(true);
		expect(isTransientDbError(new Error('Connection terminated unexpectedly'))).toBe(true);
	});

	it('does not count the work itself failing', () => {
		expect(isTransientDbError(server('23505'))).toBe(false);
		expect(isTransientDbError(server('22P02'))).toBe(false);
		expect(isTransientDbError(new TypeError('a bug'))).toBe(false);
		expect(
			isTransientDbError(Object.assign(new TypeError('bad'), { code: 'ERR_INVALID_ARG_TYPE' }))
		).toBe(false);
	});
});
