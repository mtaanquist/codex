import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { WHITE_SPACE_CLASS } from '../../src/lib/server/white-space';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

// SQL trims chapter titles, tests scene text and counts words with
// WHITE_SPACE_CLASS. The unit test checks it against trim() in JavaScript;
// this checks that Postgres matches the same characters with it.

let pool: pg.Pool;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
});

afterAll(async () => {
	await pool.end();
});

describe('WHITE_SPACE_CLASS in Postgres', () => {
	it('matches every BMP character trim() strips, and no other', async () => {
		// chr() refuses 0 and the surrogates, which trim() keeps anyway.
		const { rows } = await pool.query<{ code: number }>(
			`select code from generate_series(1, 65535) as code
			where code not between 55296 and 57343 and chr(code) ~ $1
			order by code`,
			[`^[${WHITE_SPACE_CLASS}]$`]
		);
		const expected: number[] = [];
		for (let code = 1; code <= 0xffff; code += 1) {
			if (String.fromCharCode(code).trim() === '') expected.push(code);
		}
		expect(rows.map((row) => row.code)).toEqual(expected);
	});
});
