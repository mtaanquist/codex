import { describe, it, expect } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { advisoryLock } from './row-locks';

async function lockQuery(...parts: string[]) {
	let query: SQL | undefined;
	await advisoryLock({ execute: async (q: SQL) => ((query = q), {}) } as never, ...parts);
	return new PgDialect().sqlToQuery(query!);
}

describe('advisoryLock', () => {
	it('takes the transaction lock on the key the sites built by hand', async () => {
		const { sql, params } = await lockQuery('scene', 'id-1');
		expect(sql).toBe('select pg_advisory_xact_lock(hashtext($1))');
		expect(params).toEqual(['scene:id-1']);
		expect((await lockQuery('draft-restore', 's', 'c')).params).toEqual(['draft-restore:s:c']);
		expect((await lockQuery('mcp-staging:u')).params).toEqual(['mcp-staging:u']);
	});
});
