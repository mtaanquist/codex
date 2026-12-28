import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';
import { users } from '../../src/lib/server/db/schema';
import { validateSession, type Database } from '../../src/lib/server/auth';
import { NOT_LOCAL_ACTIONS, openLocalSession } from '../../src/lib/server/local-library';
import { egressPolicy } from '../../src/lib/server/llm/egress';
import { ensureTestDatabase } from './test-db';

vi.mock('#lib/server/db', () => import('./mock-db'));

const { db, pool } = (await import('./mock-db')) as unknown as { db: Database; pool: pg.Pool };
const { securityActions } = await import('../../src/routes/account/[[section]]/security.server');

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
	await pool.query('truncate table users cascade');
});

afterAll(async () => {
	vi.unstubAllEnvs();
	await pool.end();
});

it('makes the one writer once and signs in as them each time', async () => {
	const first = await validateSession(db, await openLocalSession(db, 'Mara'));
	const second = await validateSession(db, await openLocalSession(db, 'Someone else'));
	expect(first?.user).toMatchObject({ displayName: 'Mara', role: 'user' });
	expect(second?.user.id).toBe(first?.user.id);
	expect(second?.user.displayName).toBe('Mara');
	expect(await db.$count(users)).toBe(1);
});

it('lets the Assistant reach a model on the same computer, only there', async () => {
	expect((await egressPolicy(db)).policy).toBe('block-private');
	vi.stubEnv('LOCAL_LIBRARY', '1');
	expect((await egressPolicy(db)).policy).toBe('open');
});

it('refuses every security form but those of connected apps', () => {
	const kept = ['setExternalAccess', 'revokeApp', 'createToken', 'revokePersonalToken'];
	expect([...NOT_LOCAL_ACTIONS, ...kept].sort()).toEqual(Object.keys(securityActions).sort());
});
