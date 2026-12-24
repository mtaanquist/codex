import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, eq, isNull } from 'drizzle-orm';
import pg from 'pg';
import { MIN_PASSWORD } from '../../src/lib/password';
import * as schema from '../../src/lib/server/db/schema';
import { sessions, users, userTotp } from '../../src/lib/server/db/schema';
import {
	changePassword,
	claimHandle,
	confirmEmailChange,
	enableOwnPublishing,
	listSessions,
	requestEmailChange,
	setAccountPassword,
	revokeOtherSessions,
	revokeOwnSession,
	saveIdentity,
	saveProfile,
	setPenNameIfUnset,
	verifyAccountPassword
} from '../../src/lib/server/account';
import { armToken } from '../../src/lib/server/tokens';
import { consumeTotpChallenge, issueTotpChallenge } from '../../src/lib/server/two-factor';
import { sentToken } from './token-helpers';
import { hashPassword, verifyPassword } from '../../src/lib/server/password';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

process.env.APP_SECRET = process.env.APP_SECRET || 'account-test-secret';

let pool: pg.Pool;
let db: Database;
let userId: string;

async function newSession() {
	const [row] = await db
		.insert(sessions)
		.values({ userId, tokenHash: crypto.randomUUID(), expiresAt: new Date(Date.now() + 60_000) })
		.returning({ id: sessions.id });
	return row.id;
}

function liveSessions() {
	return db
		.select()
		.from(sessions)
		.where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
}

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query('truncate table sessions, users cascade');
	const [user] = await db
		.insert(users)
		.values({
			email: 'acct@example.com',
			displayName: 'Old Name',
			passwordHash: await hashPassword('current-password'),
			role: 'user',
			emailVerifiedAt: new Date(),
			approvedAt: new Date()
		})
		.returning({ id: users.id });
	userId = user.id;
});

afterAll(async () => {
	await pool.end();
});

describe('verifyAccountPassword', () => {
	it('accepts the current password and rejects a wrong one or an unknown user', async () => {
		expect(await verifyAccountPassword(db, userId, 'current-password')).toBe(true);
		expect(await verifyAccountPassword(db, userId, 'wrong-password')).toBe(false);
		expect(
			await verifyAccountPassword(db, '00000000-0000-0000-0000-000000000000', 'current-password')
		).toBe(false);
	});
});

describe('saveIdentity', () => {
	it('trims the display name, saves the pen name, and rejects an empty name', async () => {
		expect(
			(await saveIdentity(db, userId, { displayName: '  New Name  ', penName: '  Quill  ' })).ok
		).toBe(true);
		let [row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.displayName).toBe('New Name');
		expect(row.penName).toBe('Quill');

		// A blank pen name clears it; an empty display name is refused.
		await saveIdentity(db, userId, { displayName: 'Keep', penName: '   ' });
		[row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.penName).toBeNull();
		expect((await saveIdentity(db, userId, { displayName: '   ', penName: '' })).ok).toBe(false);
	});
});

describe('setPenNameIfUnset', () => {
	it('records the publish-time choice once, never overwriting', async () => {
		// Blank input records nothing.
		await setPenNameIfUnset(db, userId, '   ');
		let [row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.penName).toBeNull();

		await setPenNameIfUnset(db, userId, '  Quill  ');
		[row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.penName).toBe('Quill');

		// A pen name already set stays; the prompt only ever fills a blank.
		await setPenNameIfUnset(db, userId, 'Other');
		[row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.penName).toBe('Quill');
	});
});

describe('saveProfile', () => {
	it('saves the bio, links, commissions, and public flag, nulling blanks', async () => {
		expect(
			(
				await saveProfile(db, userId, {
					bioMd: '  Hello.  ',
					profilePublic: true,
					links: [{ label: 'Site', url: 'https://example.com' }],
					commissionsOpen: true,
					commissionsMd: '  Short fiction.  '
				})
			).ok
		).toBe(true);
		let [row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.bioMd).toBe('Hello.');
		expect(row.profilePublic).toBe(true);
		expect(row.links).toEqual([{ label: 'Site', url: 'https://example.com' }]);
		expect(row.commissionsOpen).toBe(true);
		expect(row.commissionsMd).toBe('Short fiction.');

		await saveProfile(db, userId, {
			bioMd: '   ',
			profilePublic: false,
			links: [],
			commissionsOpen: false,
			commissionsMd: '   '
		});
		[row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.bioMd).toBeNull();
		expect(row.profilePublic).toBe(false);
		expect(row.links).toEqual([]);
		expect(row.commissionsOpen).toBe(false);
		expect(row.commissionsMd).toBeNull();
	});
});

describe('claimHandle', () => {
	it('claims a valid handle once and refuses to change it', async () => {
		expect((await claimHandle(db, userId, '  Mads-T  ')).ok).toBe(true);
		const [row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.handle).toBe('mads-t');

		const second = await claimHandle(db, userId, 'something-else');
		expect(second.ok).toBe(false);
	});

	it('rejects malformed handles', async () => {
		expect((await claimHandle(db, userId, 'ab')).ok).toBe(false);
		expect((await claimHandle(db, userId, '-leading')).ok).toBe(false);
		expect((await claimHandle(db, userId, 'has space')).ok).toBe(false);
	});

	it('reports a handle already taken by someone else', async () => {
		const [other] = await db
			.insert(users)
			.values({
				email: 'other@example.com',
				displayName: 'Other',
				passwordHash: 'x',
				role: 'user'
			})
			.returning({ id: users.id });
		expect((await claimHandle(db, other.id, 'shared')).ok).toBe(true);
		const result = await claimHandle(db, userId, 'shared');
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toMatch(/taken/i);
	});
});

describe('enableOwnPublishing', () => {
	it('lets an admin turn on their own publishing', async () => {
		const [admin] = await db
			.insert(users)
			.values({
				email: 'admin@example.com',
				displayName: 'Admin',
				passwordHash: 'x',
				role: 'admin'
			})
			.returning({ id: users.id });
		const result = await enableOwnPublishing(db, { id: admin.id, role: 'admin' });
		expect(result.ok).toBe(true);
		const [row] = await db.select().from(users).where(eq(users.id, admin.id));
		expect(row.publicArchiveEnabled).toBe(true);
	});

	it('refuses a regular user and leaves the flag off', async () => {
		const result = await enableOwnPublishing(db, { id: userId, role: 'user' });
		expect(result.ok).toBe(false);
		const [row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.publicArchiveEnabled).toBe(false);
	});
});

describe('changePassword', () => {
	it('changes the password and revokes other sessions, keeping the current one', async () => {
		const current = await newSession();
		const other = await newSession();

		const result = await changePassword(db, userId, current, 'current-password', 'a-new-password');
		expect(result.ok).toBe(true);

		const [row] = await db.select().from(users).where(eq(users.id, userId));
		expect(await verifyPassword(row.passwordHash, 'a-new-password')).toBe(true);

		const live = (await liveSessions()).map((s) => s.id);
		expect(live).toContain(current);
		expect(live).not.toContain(other);
	});

	it('ends a sign-in waiting for its two-factor code', async () => {
		await db.insert(userTotp).values({ userId, secret: 'x', confirmedAt: new Date() });
		const challenge = await issueTotpChallenge(db, userId);
		await setAccountPassword(db, userId, await newSession(), 'a-new-password');
		expect(await consumeTotpChallenge(db, challenge)).toBeNull();
	});

	it('rejects a wrong current password and a too-short new one', async () => {
		const current = await newSession();
		expect((await changePassword(db, userId, current, 'wrong', 'a-new-password')).ok).toBe(false);
		expect((await changePassword(db, userId, current, 'current-password', 'short')).ok).toBe(false);
		const oneShort = 'x'.repeat(MIN_PASSWORD - 1);
		expect((await changePassword(db, userId, current, 'current-password', oneShort)).ok).toBe(
			false
		);
		// Unchanged.
		const [row] = await db.select().from(users).where(eq(users.id, userId));
		expect(await verifyPassword(row.passwordHash, 'current-password')).toBe(true);
	});

	it('ends an in-flight email change along with the password', async () => {
		const current = await newSession();
		const change = await requestEmailChange(db, userId, 'current-password', 'new@example.com');
		expect(change.ok).toBe(true);
		if (!change.ok) return;
		const link = await sentToken(db, change.tokenId);

		expect(
			(await changePassword(db, userId, current, 'current-password', 'a-new-password')).ok
		).toBe(true);
		const [row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.pendingEmail).toBeNull();
		expect((await confirmEmailChange(db, link)).ok).toBe(false);
		// A send still queued for the revoked token is skipped.
		expect(await armToken(db, change.tokenId)).toEqual({ ok: false, reason: 'revoked' });
	});
});

describe('email change', () => {
	it('records a pending address and swaps it in on confirmation', async () => {
		const result = await requestEmailChange(db, userId, 'current-password', '  New@Example.com ');
		expect(result.ok).toBe(true);
		let [row] = await db.select().from(users).where(eq(users.id, userId));
		// The live email is unchanged until confirmation.
		expect(row.email).toBe('acct@example.com');
		expect(row.pendingEmail).toBe('new@example.com');

		if (!result.ok) throw new Error('unreachable');
		expect((await confirmEmailChange(db, await sentToken(db, result.tokenId))).ok).toBe(true);
		[row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.email).toBe('new@example.com');
		expect(row.pendingEmail).toBeNull();
		expect(row.emailVerifiedAt).not.toBeNull();
	});

	it('rejects a wrong password and an invalid address', async () => {
		expect((await requestEmailChange(db, userId, 'wrong', 'fine@example.com')).ok).toBe(false);
		expect((await requestEmailChange(db, userId, 'current-password', 'nope')).ok).toBe(false);
		const long = `${'a'.repeat(300)}@example.com`;
		expect((await requestEmailChange(db, userId, 'current-password', long)).ok).toBe(false);
		const [row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.pendingEmail).toBeNull();
	});

	it('does not reveal a taken address at request time; the collision fails on confirm', async () => {
		await db.insert(users).values({
			email: 'taken@example.com',
			displayName: 'T',
			passwordHash: 'x',
			role: 'user'
		});
		// No enumeration oracle: a taken address is accepted like any other, so
		// the form cannot be used to probe which emails have accounts.
		const result = await requestEmailChange(db, userId, 'current-password', 'taken@example.com');
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error('unreachable');
		const [pending] = await db.select().from(users).where(eq(users.id, userId));
		expect(pending.pendingEmail).toBe('taken@example.com');
		// Confirmation catches the unique violation and clears the pending address.
		expect((await confirmEmailChange(db, await sentToken(db, result.tokenId))).ok).toBe(false);
		const [row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.email).toBe('acct@example.com');
		expect(row.pendingEmail).toBeNull();
	});

	it('invalidates an earlier link when a new change is requested', async () => {
		const first = await requestEmailChange(db, userId, 'current-password', 'first@example.com');
		if (!first.ok) throw new Error('unreachable');
		const firstLink = await sentToken(db, first.tokenId);
		const second = await requestEmailChange(db, userId, 'current-password', 'second@example.com');
		if (!second.ok) throw new Error('unreachable');

		// The stale link cannot confirm the now-current pending address.
		expect((await confirmEmailChange(db, firstLink)).ok).toBe(false);
		let [row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.email).toBe('acct@example.com');
		expect(row.pendingEmail).toBe('second@example.com');

		// The current link still works.
		expect((await confirmEmailChange(db, await sentToken(db, second.tokenId))).ok).toBe(true);
		[row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row.email).toBe('second@example.com');
	});

	it('waits for a newer change under way, and then refuses the older link', async () => {
		const first = await requestEmailChange(db, userId, 'current-password', 'first@example.com');
		if (!first.ok) throw new Error('unreachable');
		const firstLink = await sentToken(db, first.tokenId);

		const newer = await pool.connect();
		try {
			const { rows } = await newer.query('select pg_backend_pid() as pid');
			await newer.query('begin');
			await newer.query('select 1 from users where id = $1 for no key update', [userId]);
			const confirming = confirmEmailChange(db, firstLink);
			await vi.waitFor(async () => {
				const blocked = await pool.query(
					'select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))',
					[rows[0].pid]
				);
				expect(blocked.rowCount).toBe(1);
			});
			await newer.query('update auth_tokens set consumed_at = now() where id = $1', [
				first.tokenId
			]);
			await newer.query("update users set pending_email = 'second@example.com' where id = $1", [
				userId
			]);
			await newer.query('commit');
			expect((await confirming).ok).toBe(false);
		} finally {
			newer.release();
		}
		const [row] = await db.select().from(users).where(eq(users.id, userId));
		expect(row).toMatchObject({ email: 'acct@example.com', pendingEmail: 'second@example.com' });
	});

	it('refuses an unknown confirmation token', async () => {
		expect((await confirmEmailChange(db, 'not-a-real-token')).ok).toBe(false);
	});
});

describe('sessions', () => {
	it('lists live sessions with the current one flagged', async () => {
		const current = await newSession();
		await newSession();
		const list = await listSessions(db, userId, current);
		expect(list).toHaveLength(2);
		expect(list.find((s) => s.current)?.id).toBe(current);
	});

	it('revokes one of the user own sessions only', async () => {
		const a = await newSession();
		expect(await revokeOwnSession(db, userId, a)).toBe(true);
		expect(await revokeOwnSession(db, userId, a)).toBe(false); // already revoked
		expect(await revokeOwnSession(db, userId, '00000000-0000-0000-0000-000000000000')).toBe(false);
	});

	it('signs out everywhere else', async () => {
		const current = await newSession();
		await newSession();
		await newSession();
		await revokeOtherSessions(db, userId, current);
		const live = (await liveSessions()).map((s) => s.id);
		expect(live).toEqual([current]);
	});
});
