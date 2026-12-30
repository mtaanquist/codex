import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	truncateSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../src/lib/server/db/schema';
import { inMemoryAsset } from '../../src/lib/server/export';
import { runMigrations } from '../../src/lib/server/db/migrate';
import {
	openLibraryFile,
	removeLeftRows,
	withLibraryEntries
} from '../../src/lib/server/library-file';
import { LEFT_OUT, LIBRARY_TABLES } from '../../src/lib/server/library-tables';
import { zipBytes, type ZipEntry } from '../../src/lib/server/zip-stream';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

const NEW_LIBRARY_URL = `${TEST_DATABASE_URL}_library`;
const WRITER = '00000000-0000-4000-8000-00000000a001';
const OTHER = '00000000-0000-4000-8000-00000000b001';

let source: pg.Pool;
let target: pg.Pool;
let folder: string;
let file: string;

// A row in every table a library file holds, for one writer. U+2028 ends a
// line for some readers, and prose can hold it.
async function seed(writer: string, prefix: string, other: string) {
	const id = (n: number) =>
		`'00000000-0000-4000-8000-00000000${prefix}${String(n).padStart(3, '0')}'`;
	const w = `'${writer}'`;
	const [
		u,
		st,
		ch,
		sc,
		sc2,
		cat,
		cha,
		pl,
		lo,
		asset,
		inv,
		rev,
		rth,
		rsu,
		revi,
		chat,
		prof,
		tag,
		ser,
		tag2
	] = Array.from({ length: 20 }, (_, n) => id(n + 100));
	await source.query(`
		insert into connection_profiles (id, type, user_id, name, provider, endpoint, api_key_enc, key_server)
			values (${prof}, 'assistant', ${w}, 'Mine', 'custom', 'http://localhost:1234', 'sealed-key', 'http://localhost:1234');
		update users set assistant_profile_id = ${prof}, llm_config = '{"enabled":true,"apiKeyEnc":"sealed-key","embeddings":{"model":"m","apiKeyEnc":"sealed-key"}}' where id = ${w};
		insert into tags (id, kind, name, slug, merged_into_id) values
			(${tag2}, 'fandom', 'The Tides ${prefix}', 'the-tides-${prefix}', null),
			(${tag}, 'fandom', 'Tides ${prefix}', 'tides-${prefix}', ${tag2});
		insert into universes (id, owner_id, name, slug, fandom_id) values (${u}, ${w}, 'Harbour', 'harbour', ${tag});
		insert into series (id, universe_id, owner_id, title) values (${ser}, ${u}, ${w}, 'The Tides');
		insert into stories (id, universe_id, owner_id, title, slug, visibility, series_id, position_in_series, created_at)
			values (${st}, ${u}, ${w}, 'The Long Tide', 'the-long-tide', 'public', ${ser}, 1, '2024-02-29 12:34:56.123456+02');
		insert into story_tags (story_id, tag_id) values (${st}, ${tag});
		insert into slug_history (owner_id, kind, slug, story_id) values (${w}, 'story', 'old-tide', ${st});
		insert into chapters (id, story_id, position, title) values (${ch}, ${st}, 1, 'Arrival');
		insert into scenes (id, story_id, chapter_id, position_in_chapter, global_position, title, body_md)
			values (${sc}, ${st}, ${ch}, 1, 1, 'Quay', E'Mara reached "the quay".\\n\\n\\u2028Tides \\\\ and \\U0001F30A'),
				(${sc2}, ${st}, null, null, 2, 'Loose', '');
		insert into scene_markers (scene_id, owner_id) values (${sc}, ${w});
		insert into marker_remaps (scene_id, base_body, markers) values (${sc}, 'Mara', '[]');
		insert into assets (id, owner_id, universe_id, kind, filename, content_type, byte_size, storage_key)
			values (${asset}, ${w}, ${u}, 'inline', 'map.png', 'image/png', 3, 'elsewhere/' || ${asset});
		insert into entity_categories (id, universe_id, owner_id, name, sort_order) values (${cat}, ${u}, ${w}, 'Customs', 1);
		insert into characters (id, universe_id, owner_id, name, aliases, badge_asset_id)
			values (${cha}, ${u}, ${w}, 'Mara', '{"The Sailor","Quoted \\"one\\""}', ${asset});
		insert into places (id, universe_id, owner_id, name) values (${pl}, ${u}, ${w}, 'The Quay');
		insert into lore_entries (id, universe_id, owner_id, category_id, title) values (${lo}, ${u}, ${w}, ${cat}, 'Bells');
		insert into character_story_notes (character_id, story_id) values (${cha}, ${st});
		insert into character_book_arcs (character_id, story_id, arc_md, input, story_ids) values (${cha}, ${st}, 'Leaves', 'x', array[${st}]::uuid[]);
		insert into character_story_memberships (character_id, story_id) values (${cha}, ${st});
		insert into place_story_notes (place_id, story_id) values (${pl}, ${st});
		insert into place_story_memberships (place_id, story_id) values (${pl}, ${st});
		insert into lore_story_notes (lore_entry_id, story_id) values (${lo}, ${st});
		insert into entity_gallery_images (asset_id, owner_id, universe_id, entity_type, entity_id, position) values (${asset}, ${w}, ${u}, 'character', ${cha}, 0);
		insert into entity_mentions (source_type, source_id, target_type, target_id, position, surrounding_text) values ('scene', ${sc}, 'character', ${cha}, 0, 'Mara');
		insert into mention_pins (story_id, name, target_type, target_id) values (${st}, 'Mara', 'character', ${cha});
		insert into relation_types (universe_id, key, forward_label, from_type, to_type) values (${u}, 'owes', 'owes', 'character', 'character');
		insert into entity_relationships (universe_id, owner_id, from_type, from_id, to_type, to_id, relation_type_id)
			select ${u}, ${w}, 'character', ${cha}, 'place', ${pl}, id from relation_types where universe_id is null order by key limit 1;
		insert into notes (owner_id, scene_id, story_id) values (${w}, ${sc}, ${st});
		insert into story_drafts (story_id, owner_id, label, content) values (${st}, ${w}, 'First', '{"chapters":[]}');
		insert into revisions (id, entity_type, entity_id, body_md) values (${revi}, 'scene', ${sc}, 'Mara.');
		insert into refused_edits (owner_id, entity_type, entity_id, body_md) values (${w}, 'scene', ${sc}, 'Mara, again.');
		insert into activity_events (owner_id, actor, action, item_kind, item_id) values (${w}, 'writer', 'created', 'scene', ${sc});
		insert into review_invitations (id, story_id, created_by, token_hash, email) values (${inv}, ${st}, ${w}, 'hash-${prefix}', 'friend@example.com');
		insert into reviewers (id, invitation_id, user_id, display_name, email) values (${rev}, ${inv}, '${other}', 'A friend', 'friend@example.com');
		insert into review_threads (id, story_id, scene_id) values (${rth}, ${st}, ${sc});
		insert into review_comments (thread_id, body_md, author_reviewer_id) values (${rth}, 'Lovely.', ${rev});
		insert into review_suggestions (id, story_id, scene_id, base_revision_id, range_start, range_end, reviewer_id, pattern_thread_id)
			values (${rsu}, ${st}, ${sc}, ${revi}, 0, 4, ${rev}, ${rth});
		update review_threads set suggestion_id = ${rsu} where id = ${rth};
		insert into entity_suggestions (owner_id, entity_kind, entity_id, field, value) values (${w}, 'character', ${cha}, 'trade', 'fishing');
		insert into entity_proposals (owner_id, universe_id, kind, name) values (${w}, ${u}, 'character', 'Tam');
		insert into scene_split_proposals (owner_id, story_id, scene_id, before) values (${w}, ${st}, ${sc}, 'Tides');
		insert into scene_summary_proposals (owner_id, scene_id, summary_md, scene_updated_at) values (${w}, ${sc}, 'Mara fishes.', now());
		insert into assistant_drafts (user_id, story_id, scene_id, brief, target_words) values (${w}, ${st}, ${sc}, 'A storm', 200);
		insert into assistant_chats (id, user_id, story_id) values (${chat}, ${w}, ${st});
		insert into assistant_chat_messages (user_id, role, content, chat_id, story_id) values (${w}, 'user', 'Who is Mara?', ${chat}, ${st});
		insert into assistant_chat_summaries (user_id, summary, covered_digest, chat_id, story_id) values (${w}, 'About Mara', 'x', ${chat}, ${st});
		insert into assistant_usage (user_id, story_id, role, model, profile_id) values (${w}, ${st}, 'chat', 'm', ${prof});
		insert into speech_usage (user_id, scene_id, provider, model, voice_id, characters) values (${w}, ${sc}, 'p', 'm', 'v', 10);
	`);
}

const save = (
	writer: string,
	limits?: { entries: number; bytes: number },
	db = drizzle(source, { schema })
) =>
	withLibraryEntries(
		db,
		writer,
		async (ids) => ids.map((id) => inMemoryAsset(id, 'image/png', new Uint8Array([1, 2, 3]))),
		async (entries: ZipEntry[]) => zipBytes(entries, limits)
	);

const images = new Map<string, Buffer>();
const store = {
	upload: async (key: string, body: Readable) => void images.set(key, await buffer(body))
};

async function emptyLibrary() {
	await target?.end();
	const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
	await admin.connect();
	await admin.query(`drop database if exists "${new URL(NEW_LIBRARY_URL).pathname.slice(1)}"`);
	await admin.end();
	await ensureTestDatabase(NEW_LIBRARY_URL);
	target = new pg.Pool({ connectionString: NEW_LIBRARY_URL });
}

// The writer's rows, without the columns that are changed on the way out and
// the stamp each database makes for itself.
async function rowsOf(pool: pg.Pool, { name, where, set = {} }: (typeof LIBRARY_TABLES)[number]) {
	const { rows } = await pool.query(
		`select to_jsonb(t) - $1::text[] as row from "${name}" t
		 where ${where.replaceAll(':writer', `'${WRITER}'`)} order by to_jsonb(t)::text`,
		[[...Object.keys(set), 'sync_xid']]
	);
	return rows.map(({ row }) => JSON.stringify(row)).sort();
}

beforeAll(async () => {
	await ensureTestDatabase();
	await runMigrations(TEST_DATABASE_URL);
	source = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	await source.query('truncate table users, tags, revisions cascade');
	await source.query(`insert into tags (kind, name, slug) values ('genre', 'Fantasy', 'fantasy')`);
	await source.query(
		`insert into relation_types (key, forward_label, from_type, to_type) values ('lives-in', 'lives in', 'character', 'place')`
	);
	await source.query(
		`insert into users (id, email, display_name, password_hash, role, handle, preferences) values
			($1, 'mara@example.com', 'Mara', 'secret-hash', 'admin', 'mara', '{"theme":"dark"}'),
			($2, 'other@example.com', 'Other', 'other-hash', 'user', 'other', '{}')`,
		[WRITER, OTHER]
	);
	await seed(WRITER, 'a', OTHER);
	await seed(OTHER, 'b', WRITER);
	folder = mkdtempSync(join(tmpdir(), 'codex-library-test-'));
	file = join(folder, 'library.zip');
	writeFileSync(file, await save(WRITER));
	await emptyLibrary();
	await openLibraryFile(file, NEW_LIBRARY_URL, store);
	await runMigrations(NEW_LIBRARY_URL);
}, 120_000);

afterAll(async () => {
	await source?.end();
	await target?.end();
	if (folder) rmSync(folder, { recursive: true, force: true });
});

describe('a library file', () => {
	it('knows every table', async () => {
		const { rows } = await source.query(
			`select tablename from pg_tables where schemaname = 'public'`
		);
		const known = [...LIBRARY_TABLES.map((table) => table.name), ...LEFT_OUT];
		expect(known.sort()).toEqual(rows.map((row) => row.tablename).sort());
	});

	it.each(LIBRARY_TABLES)('carries $name over as it was', async (table) => {
		const before = await rowsOf(source, table);
		expect(before.length).toBeGreaterThan(0);
		expect(await rowsOf(target, table)).toEqual(before);
	});

	it('carries the images over', () => {
		expect([...images]).toEqual([
			['codex-assets/00000000-0000-4000-8000-00000000a109', Buffer.from([1, 2, 3])]
		]);
	});

	it('makes the writer the one local writer, with nothing of the account left', async () => {
		const { rows } = await target.query('select * from users');
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			id: WRITER,
			email: 'writer@localhost',
			display_name: 'Mara',
			password_hash: null,
			role: 'user',
			handle: null,
			llm_config: { enabled: true, embeddings: { model: 'm' } },
			preferences: { theme: 'dark' }
		});
	});

	it('holds no secret, address or other account', async () => {
		const text = await withLibraryEntries(
			drizzle(source, { schema }),
			WRITER,
			async () => [],
			async (entries) => {
				const parts = [];
				for (const { data } of entries) {
					parts.push(
						data instanceof Uint8Array
							? Buffer.from(data)
							: await buffer(Readable.from(await data()))
					);
				}
				return Buffer.concat(parts).toString();
			}
		);
		expect(text).toContain('Mara reached');
		for (const secret of ['sealed-key', 'secret-hash', 'hash-a', '@example.com', '00000000b']) {
			expect(text).not.toContain(secret);
		}
	});

	it('leaves the links between rows checked as before', async () => {
		const { rows } = await target.query(
			`select count(*)::int as loose from pg_constraint where contype = 'f' and condeferrable`
		);
		expect(rows[0].loose).toBe(0);
	});

	it('does not open into a library that has work in it', async () => {
		await expect(openLibraryFile(file, NEW_LIBRARY_URL, store)).rejects.toThrow('already has work');
	});

	it('opens a file with Zip64 records, as one over 4 GB has', async () => {
		await emptyLibrary();
		const large = join(folder, 'large.codex');
		writeFileSync(large, await save(WRITER, { entries: 5, bytes: 1000 }));
		await openLibraryFile(large, NEW_LIBRARY_URL, store);
		expect((await target.query('select title from stories')).rows).toHaveLength(1);
	}, 60_000);

	it('has the History of one moment, also when it changes while it is read', async () => {
		await emptyLibrary();
		// More of each than one read fetches.
		const entries = `insert into revisions (entity_type, entity_id, body_md)
			select 'scene', entity_id, unnest(array['Kept.', 'Changed.', 'Deleted.'])
			from revisions, generate_series(1, 11) where body_md = 'Mara.' and id::text like '%a114'`;
		await source.query(entries);
		// The History is read before the transaction that reads the rest.
		const db = drizzle(source, { schema });
		const transaction = db.transaction.bind(db);
		db.transaction = async (...args) => {
			await source.query(
				`update revisions set body_md = 'Changed since.' where body_md = 'Changed.'`
			);
			await source.query(`delete from revisions where body_md = 'Deleted.'`);
			await source.query(entries.replace(/array\[.*\]/, `array['New.']`));
			return transaction(...args);
		};
		const changing = join(folder, 'changing.codex');
		writeFileSync(changing, await save(WRITER, undefined, db));
		await openLibraryFile(changing, NEW_LIBRARY_URL, store);
		const history = LIBRARY_TABLES.find(({ name }) => name === 'revisions')!;
		const rows = await rowsOf(target, history);
		expect(rows).toEqual(await rowsOf(source, history));
		expect(rows.map((row) => JSON.parse(row).body_md).sort()).toEqual([
			...Array(11).fill('Changed since.'),
			...Array(11).fill('Kept.'),
			'Mara.',
			...Array(11).fill('New.')
		]);
	}, 60_000);

	it('refuses a file that is cut off, changed or something else, and leaves the library empty', async () => {
		await emptyLibrary();
		const bytes = readFileSync(file);
		const bad = join(folder, 'bad.zip');

		writeFileSync(bad, bytes);
		truncateSync(bad, bytes.length - 100);
		await expect(openLibraryFile(bad, NEW_LIBRARY_URL, store)).rejects.toThrow('damaged');

		writeFileSync(bad, 'Dear diary, this is not a library.');
		await expect(openLibraryFile(bad, NEW_LIBRARY_URL, store)).rejects.toThrow('not a Codex');

		// One byte of the stored image: the sizes still fit, the content does not.
		const changed = Buffer.from(bytes);
		const at = changed.indexOf(Buffer.from([1, 2, 3]), changed.indexOf('images/'));
		changed[at] = 9;
		writeFileSync(bad, changed);
		await expect(openLibraryFile(bad, NEW_LIBRARY_URL, store)).rejects.toThrow('damaged');

		// One letter of a table's name in the directory, which has no checksum.
		const renamed = Buffer.from(bytes);
		renamed[renamed.lastIndexOf('rows/notes.ndjson') + 5] ^= 1;
		writeFileSync(bad, renamed);
		await expect(openLibraryFile(bad, NEW_LIBRARY_URL, store)).rejects.toThrow('damaged');

		// Whole, but nobody's.
		writeFileSync(bad, await save('00000000-0000-4000-8000-00000000c001'));
		await expect(openLibraryFile(bad, NEW_LIBRARY_URL, store)).rejects.toThrow('damaged');
		expect((await target.query('select 1 from users')).rows).toHaveLength(0);

		// Made by hand, with a page in place of an image: it opens, not as a page.
		await source.query(`update assets set content_type = 'text/html' where owner_id = $1`, [
			WRITER
		]);
		writeFileSync(bad, await save(WRITER));
		await openLibraryFile(bad, NEW_LIBRARY_URL, store);
		const { rows } = await target.query('select distinct content_type from assets');
		expect(rows).toEqual([{ content_type: 'application/octet-stream' }]);
	}, 60_000);

	it('removes what a killed run left', async () => {
		const left = mkdtempSync(join(tmpdir(), 'codex-library-rows-'));
		await removeLeftRows();
		expect(existsSync(left)).toBe(false);
	});
});
