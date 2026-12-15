import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

// Migration 0159 carries the tool profile into the picks kept for the
// Assistant profile in use, and tags chat model picks with that profile
// (#2415). Runs on a database of its own, migrated up to 0158, seeded, then
// taken through 0159.

const url = new URL(TEST_DATABASE_URL);
url.pathname = `${url.pathname}_profile_picks_mig`;
const DATABASE_URL = url.toString();

let pool: pg.Pool;
let oldFolder: string;

async function resetDatabase() {
	const admin = new URL(DATABASE_URL);
	const name = admin.pathname.slice(1);
	admin.pathname = '/postgres';
	const client = new pg.Client({ connectionString: admin.toString() });
	await client.connect();
	try {
		await client.query(`drop database if exists "${name}" with (force)`);
	} finally {
		await client.end();
	}
	await ensureTestDatabase(DATABASE_URL);
}

beforeAll(async () => {
	await resetDatabase();
	pool = new pg.Pool({ connectionString: DATABASE_URL });
	oldFolder = mkdtempSync(join(tmpdir(), 'codex-mig-'));
	cpSync('drizzle', oldFolder, { recursive: true });
	const journalPath = join(oldFolder, 'meta', '_journal.json');
	const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
	journal.entries = journal.entries.filter((e: { idx: number }) => e.idx < 159);
	writeFileSync(journalPath, JSON.stringify(journal));
	await migrate(drizzle(pool), { migrationsFolder: oldFolder });
}, 60_000);

afterAll(async () => {
	await pool?.end();
	if (oldFolder) rmSync(oldFolder, { recursive: true, force: true });
});

describe('migration 0159 (Assistant picks per profile)', () => {
	it('carries the tool profile and tags chat picks for the profile in use, and nothing else', async () => {
		const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
		const user = async (email: string, llmConfig: unknown) =>
			(
				await q(
					`insert into users (email, display_name, password_hash, role, llm_config)
					 values ($1, 'W', 'x', 'user', $2) returning id`,
					[email, llmConfig]
				)
			)[0].id as string;
		const profile = async (userId: string) => {
			const [{ id }] = await q(
				`insert into connection_profiles (type, user_id, name, provider, endpoint)
				 values ('assistant', $1, 'A', 'custom', 'https://llm.example.com/v1') returning id`,
				[userId]
			);
			await q(`update users set assistant_profile_id = $2 where id = $1`, [userId, id]);
			return id as string;
		};
		const chat = async (userId: string, settings: unknown) => {
			const [{ id: universeId }] = await q(
				`insert into universes (owner_id, name) values ($1, 'U') returning id`,
				[userId]
			);
			return (
				await q(
					`insert into assistant_chats (universe_id, user_id, settings) values ($1, $2, $3) returning id`,
					[universeId, userId, settings]
				)
			)[0].id as string;
		};

		// With a profile and picks for it already, with a profile and none yet,
		// and with no profile at all.
		const picked = await user('a@example.com', { toolProfile: 'minimal' });
		const pickedProfile = await profile(picked);
		await q(
			`update users set llm_config = llm_config || jsonb_build_object('byProfile',
			   jsonb_build_object($2::text, '{"models":{"chat":"m"}}'::jsonb,
			     'other-profile', '{"model":"embed"}'::jsonb)) where id = $1`,
			[picked, pickedProfile]
		);
		const bare = await user('b@example.com', { toolProfile: 'full' });
		const bareProfile = await profile(bare);
		const none = await user('c@example.com', { toolProfile: 'minimal' });
		const pickedChat = await chat(picked, { model: 'x' });
		const plainChat = await chat(picked, { thinking: true });
		const noneChat = await chat(none, { model: 'y' });

		await migrate(drizzle(pool), { migrationsFolder: 'drizzle' });

		const config = async (id: string) =>
			(await q(`select llm_config from users where id = $1`, [id]))[0].llm_config;
		const settings = async (id: string) =>
			(await q(`select settings from assistant_chats where id = $1`, [id]))[0].settings;
		expect(await config(picked)).toEqual({
			toolProfile: 'minimal',
			byProfile: {
				[pickedProfile]: { models: { chat: 'm' }, toolProfile: 'minimal' },
				'other-profile': { model: 'embed' }
			}
		});
		expect(await config(bare)).toEqual({
			toolProfile: 'full',
			byProfile: { [bareProfile]: { toolProfile: 'full' } }
		});
		expect(await config(none)).toEqual({ toolProfile: 'minimal' });
		expect(await settings(pickedChat)).toEqual({ model: 'x', profileId: pickedProfile });
		expect(await settings(plainChat)).toEqual({ thinking: true });
		expect(await settings(noneChat)).toEqual({ model: 'y' });

		// A second run changes nothing.
		const everything = async () => ({
			users: await q(`select id, llm_config from users order by id`),
			chats: await q(`select id, settings from assistant_chats order by id`)
		});
		const once = await everything();
		const sql = readFileSync('drizzle/0159_assistant-profile-picks.sql', 'utf8');
		for (const statement of sql.split('--> statement-breakpoint')) await q(statement);
		expect(await everything()).toEqual(once);
	});
});
