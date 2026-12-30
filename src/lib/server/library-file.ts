import { createReadStream, createWriteStream } from 'node:fs';
import { cp, mkdtemp, open, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createInflateRaw } from 'node:zlib';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import type { AssetObjectStore } from './assets.ts';
import type { Database } from './auth.ts';
import type { AssetLoader } from './export.ts';
import { readJournal, runMigrations } from './db/migrate.ts';
import { LIBRARY_TABLES, type LibraryTable } from './library-tables.ts';
import { WRITER_EMAIL } from './local-library.ts';
import { IMAGE_EXTENSIONS } from './media-types.ts';
import { isUuid } from '../slug.ts';
import { textEntry, type ZipEntry } from './zip-stream.ts';

// A library file: everything one writer owns, as rows, with their images. It
// moves a library from a web instance into the desktop app, and is the desktop
// app's backup. Unlike the markdown export it is for Codex to read, not people,
// and it opens only as a new library, never into one that has work in it.
//
//   codex-library.json    which migration the rows are from, and what else is in the file
//   rows/<table>.ndjson   a row per line
//   images/<asset id>

const HEADER = 'codex-library.json';
const FORMAT = 1;
type Header = { format: number; migration: string; exportedAt: string; entries: string[] };

const quoted = (name: string) => `"${name}"`;

// Runs a statement on the caller's transaction. No parameters: a cursor takes
// none, and what goes in is a table's name or an id checked to be one.
type Run = <T extends Record<string, unknown>>(text: string) => Promise<{ rows: T[] }>;

async function columnsOf(run: Run, table: string): Promise<string[]> {
	const { rows } = await run<{ name: string }>(
		`select attname as name from pg_attribute
		 where attrelid = '${table}'::regclass and attnum > 0 and not attisdropped and attgenerated = ''
		 order by attnum`
	);
	return rows.map((row) => row.name);
}

// Few, since a row can be a whole story: a saved draft is one.
const FETCH_ROWS = 10;

// Reads a table's rows as JSON text, and the columns in `also`.
async function rowsQuery(
	run: Run,
	{ name, where, set = {} }: LibraryTable,
	also = ''
): Promise<string> {
	const columns = await columnsOf(run, name);
	for (const column of Object.keys(set)) {
		if (!columns.includes(column)) throw new Error(`${name} has no column ${column}`);
	}
	const list = columns.map((column) => `${set[column] ?? quoted(column)} as ${quoted(column)}`);
	return `select ${also} to_jsonb(row)::text as row from (
		select ${list.join(', ')} from ${quoted(name)} where ${where}) row`;
}

const forWriter = (text: string, writer: string) => text.replaceAll(':writer', `'${writer}'::uuid`);

// One table's rows, a line each. A cursor, so a large table is not in memory at
// once.
async function writeRows(
	run: Run,
	table: LibraryTable,
	writer: string,
	file: string
): Promise<void> {
	const query = forWriter(await rowsQuery(run, table), writer);
	await run(`declare library_rows no scroll cursor for ${query}`);
	await pipeline(async function* () {
		while (true) {
			const { rows } = await run<{ row: string }>(`fetch ${FETCH_ROWS} from library_rows`);
			if (rows.length === 0) return;
			for (const { row } of rows) yield `${row}\n`;
		}
	}, createWriteStream(file));
	await run('close library_rows');
}

// Nearly all of a large library is its History. The desktop database runs one
// transaction at a time, so reading that inside the one for the whole file would
// hold up every save. It is read before, a few entries at a time, and inside
// only what changed since is read again.
const HISTORY = LIBRARY_TABLES.find(({ name }) => name === 'revisions')!;

/** The writer's entries, each with the transaction that wrote it last. */
async function historyVersions(run: Run, writer: string): Promise<Map<string, string>> {
	const { rows } = await run<{ id: string; version: string }>(
		forWriter(`select id, xmin::text as version from revisions where ${HISTORY.where}`, writer)
	);
	return new Map(rows.map(({ id, version }) => [id, version]));
}

/** Writes entries to the file, and returns their ids in the order of its lines. */
async function writeHistory(run: Run, ids: string[], file: string): Promise<string[]> {
	const written: string[] = [];
	const query = await rowsQuery(run, { ...HISTORY, where: 'id in (:some)' }, 'id,');
	await pipeline(async function* () {
		for (let at = 0; at < ids.length; at += FETCH_ROWS) {
			const some = ids.slice(at, at + FETCH_ROWS).map((id) => `'${id}'`);
			const { rows } = await run<{ id: string; row: string }>(query.replace(':some', some.join()));
			for (const { id, row } of rows) {
				written.push(id);
				yield `${row}\n`;
			}
		}
	}, createWriteStream(file));
	return written;
}

const ROWS_FOLDER = 'codex-library-rows-';

/** Removes the rows, as plain text, of runs that were killed. For a worker that starts. */
export async function removeLeftRows(): Promise<void> {
	for (const name of await readdir(tmpdir())) {
		if (name.startsWith(ROWS_FOLDER)) await rm(join(tmpdir(), name), { recursive: true });
	}
}

/**
 * Hands the entries of the writer's library file to `use`, and cleans up after
 * it. The rows are read first, as of one moment, so nothing waits on the images.
 */
export async function withLibraryEntries<T>(
	db: Database,
	writer: string,
	loadAssets: AssetLoader,
	use: (entries: ZipEntry[]) => Promise<T>
): Promise<T> {
	if (!isUuid(writer)) throw new Error('not an account id');
	const folder = await mkdtemp(join(tmpdir(), ROWS_FOLDER));
	const runOn =
		(on: Pick<Database, 'execute'>): Run =>
		async (text) => ({ rows: (await on.execute(sql.raw(text))).rows as never });
	const early = join(folder, 'early');
	const late = join(folder, 'late');
	try {
		// Before the entries, so one that changes meanwhile has another version below.
		const before = await historyVersions(runOn(db), writer);
		const written = await writeHistory(runOn(db), [...before.keys()], early);
		const { migration, imageIds, history } = await db.transaction(
			async (tx) => {
				const run = runOn(tx);
				const applied = await run<{ when: string }>(
					'select max(created_at)::text as when from drizzle.__drizzle_migrations'
				);
				const last = readJournal('drizzle').find(
					(entry) => entry.when === Number(applied.rows[0].when)
				);
				if (!last) throw new Error('The database is not at a migration of this version.');
				for (const table of LIBRARY_TABLES) {
					if (table !== HISTORY) await writeRows(run, table, writer, join(folder, table.name));
				}
				const history = await historyVersions(run, writer);
				const changed = [...history].filter(([id, version]) => before.get(id) !== version);
				await writeHistory(
					run,
					changed.map(([id]) => id),
					late
				);
				for (const [id] of changed) history.delete(id);
				const images = await run<{ id: string }>(
					`select id from assets where owner_id = '${writer}' order by id`
				);
				return { migration: last.tag, imageIds: images.rows.map((row) => row.id), history };
			},
			{ isolationLevel: 'repeatable read', accessMode: 'read only' }
		);
		async function* historyRows() {
			let line = 0;
			// Without those changed or deleted since they were read.
			for await (const row of linesOf(createReadStream(early))) {
				if (history.has(written[line++])) yield Buffer.from(`${row}\n`);
			}
			yield* createReadStream(late);
		}
		const entries = [
			...LIBRARY_TABLES.map(({ name }): ZipEntry => ({
				path: `rows/${name}.ndjson`,
				data: async () =>
					name === HISTORY.name
						? Readable.from(historyRows())
						: createReadStream(join(folder, name)),
				compress: true
			})),
			...(await loadAssets(imageIds)).map((image): ZipEntry => ({
				path: `images/${image.id}`,
				data: () => image.open()
			}))
		];
		const header: Header = {
			format: FORMAT,
			migration,
			exportedAt: new Date().toISOString(),
			entries: entries.map((entry) => entry.path)
		};
		return await use([textEntry(HEADER, JSON.stringify(header)), ...entries]);
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
}

const DAMAGED = 'This library file is damaged or not complete.';
const NOT_A_LIBRARY = 'This is not a Codex library file.';
const NEWER =
	'This library file is from a newer version of Codex. Update this app, then try again.';

type FileEntry = { path: string; offset: number; compressed: number; crc: number };

/** Reads the directory at the end of a zip that zip-stream.ts wrote. */
async function readDirectory(file: string): Promise<Map<string, FileEntry>> {
	const { size } = await stat(file);
	const handle = await open(file, 'r');
	const read = async (length: number, position: number) => {
		const buffer = Buffer.alloc(length);
		const { bytesRead } = await handle.read(buffer, 0, length, position);
		if (bytesRead !== length) throw new Error(DAMAGED);
		return buffer;
	};
	try {
		if (size < 22) throw new Error(NOT_A_LIBRARY);
		const end = await read(22, size - 22);
		if (end.readUInt32LE(0) !== 0x06054b50) {
			const start = await read(4, 0);
			throw new Error(start.readUInt32LE(0) === 0x04034b50 ? DAMAGED : NOT_A_LIBRARY);
		}
		let length = end.readUInt32LE(12);
		let start = end.readUInt32LE(16);
		// Zip64: over 4 GB, or very many images.
		const locator = size < 42 ? null : await read(20, size - 42);
		if (locator?.readUInt32LE(0) === 0x07064b50) {
			const large = await read(56, Number(locator.readBigUInt64LE(8)));
			if (large.readUInt32LE(0) !== 0x06064b50) throw new Error(DAMAGED);
			length = Number(large.readBigUInt64LE(40));
			start = Number(large.readBigUInt64LE(48));
		}
		if (start + length > size) throw new Error(DAMAGED);
		const directory = await read(length, start);
		const entries = new Map<string, FileEntry>();
		for (let at = 0; at < length;) {
			if (at + 46 > length || directory.readUInt32LE(at) !== 0x02014b50) throw new Error(DAMAGED);
			const nameLength = directory.readUInt16LE(at + 28);
			const path = directory.toString('utf8', at + 46, at + 46 + nameLength);
			// Those that do not fit follow the name, in this order.
			let next = at + 46 + nameLength + 4;
			const [, compressed, local] = [24, 20, 42].map((field) => {
				const value = directory.readUInt32LE(at + field);
				if (value !== 0xffffffff) return value;
				next += 8;
				return Number(directory.readBigUInt64LE(next - 8));
			});
			entries.set(path, {
				path,
				// The local record before the data has the name too, and no extra field.
				offset: local + 30 + nameLength,
				compressed,
				crc: directory.readUInt32LE(at + 16)
			});
			at += 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
		}
		return entries;
	} finally {
		await handle.close();
	}
}

/** An entry's content. It fails at the end when the content is not what was written. */
function openEntry(file: string, { offset, compressed, crc }: FileEntry): Readable {
	let found = 0;
	const checked = new Transform({
		transform(chunk, _, done) {
			found = crc32(chunk, found);
			done(null, chunk);
		},
		flush: (done) => done(found === crc ? null : new Error(DAMAGED))
	});
	// A failure anywhere ends `checked` with it, which its reader sees.
	pipeline(
		createReadStream(file, { start: offset, end: offset + compressed - 1 }),
		createInflateRaw(),
		checked
	).catch(() => {});
	return checked;
}

async function readText(stream: Readable): Promise<string> {
	const parts: Buffer[] = [];
	for await (const part of stream) parts.push(part);
	return Buffer.concat(parts).toString('utf8');
}

// Not readline, which also ends a line at U+2028, a character prose can hold.
async function* linesOf(stream: Readable): AsyncGenerator<string> {
	let rest: Buffer[] = [];
	for await (const chunk of stream as AsyncIterable<Buffer>) {
		let from = 0;
		for (let end; (end = chunk.indexOf(10, from)) !== -1; from = end + 1) {
			yield Buffer.concat([...rest, chunk.subarray(from, end)]).toString('utf8');
			rest = [];
		}
		if (from < chunk.length) rest.push(chunk.subarray(from));
	}
}

const INSERT_BYTES = 1_000_000;

async function insertRows(client: pg.ClientBase, table: string, rows: Readable): Promise<void> {
	const columns = (await columnsOf((text) => client.query(text), table)).map(quoted).join(', ');
	const insert = (lines: string[]) =>
		client.query(
			`insert into ${quoted(table)} (${columns})
			 select ${columns} from jsonb_populate_recordset(null::${quoted(table)}, $1::jsonb)`,
			[`[${lines.join(',')}]`]
		);
	let lines: string[] = [];
	let bytes = 0;
	for await (const line of linesOf(rows)) {
		lines.push(line);
		bytes += line.length;
		if (bytes < INSERT_BYTES) continue;
		await insert(lines);
		lines = [];
		bytes = 0;
	}
	if (lines.length > 0) await insert(lines);
}

/**
 * Fills an empty database and image store from a library file. The database is
 * left at the file's version; the usual migrations bring it up to date.
 */
export async function openLibraryFile(
	file: string,
	databaseUrl: string,
	store: Pick<AssetObjectStore, 'upload'>
): Promise<void> {
	const entries = await readDirectory(file);
	const headerEntry = entries.get(HEADER);
	if (!headerEntry) throw new Error(NOT_A_LIBRARY);
	const header = JSON.parse(await readText(openEntry(file, headerEntry))) as Header;
	const journal = readJournal('drizzle');
	const last = journal.findIndex((entry) => entry.tag === header.migration);
	if (header.format !== FORMAT || last === -1) throw new Error(NEWER);
	// The directory has no checksum of its own.
	if (!header.entries.every((path) => entries.has(path))) throw new Error(DAMAGED);

	// The migrations up to the file's own, so its rows fit the tables.
	const folder = await mkdtemp(join(tmpdir(), 'codex-migrations-'));
	try {
		await cp('drizzle', folder, { recursive: true });
		await writeFile(
			join(folder, 'meta', '_journal.json'),
			JSON.stringify({ entries: journal.slice(0, last + 1) })
		);
		await runMigrations(databaseUrl, folder);
	} finally {
		await rm(folder, { recursive: true, force: true });
	}

	const client = new pg.Client({ connectionString: databaseUrl });
	await client.connect();
	try {
		const { rows: writers } = await client.query('select 1 from users limit 1');
		if (writers.length > 0) throw new Error('This library already has work in it.');

		// Images first: without its rows the library is still empty, and the file
		// can be opened again.
		for (const entry of entries.values()) {
			const [kind, id] = entry.path.split('/');
			if (kind !== 'images' || !isUuid(id)) continue;
			await store.upload(`codex-assets/${id}`, openEntry(file, entry), 'application/octet-stream');
		}

		await client.query('begin');
		// The rows point at each other in circles, so the links are checked once
		// all are in.
		const { rows: links } = await client.query<{ table: string; name: string }>(
			`select conrelid::regclass::text as table, quote_ident(conname) as name
			 from pg_constraint where contype = 'f' and connamespace = 'public'::regnamespace`
		);
		for (const { table, name } of links) {
			await client.query(
				`alter table ${table} alter constraint ${name} deferrable initially deferred`
			);
		}
		// What every new database starts with; the file has its own.
		await client.query('delete from relation_types');
		await client.query('create temporary table new_tags (like tags) on commit drop');
		for (const { name } of LIBRARY_TABLES) {
			const entry = entries.get(`rows/${name}.ndjson`);
			// A table that came after the file.
			if (!entry) continue;
			if (name === 'tags') {
				await insertRows(client, 'new_tags', openEntry(file, entry));
				await client.query(
					`delete from tags using new_tags
					 where tags.kind = new_tags.kind and tags.slug = new_tags.slug`
				);
				await client.query('insert into tags select * from new_tags');
			} else {
				await insertRows(client, name, openEntry(file, entry));
			}
		}
		// Where a file is read from and what it is served as: a file made by hand
		// could name any file of the writer's, or a page with a script.
		await client.query(`update assets set storage_key = 'codex-assets/' || id`);
		await client.query(
			`update assets set content_type = 'application/octet-stream' where content_type <> all($1)`,
			[Object.keys(IMAGE_EXTENSIONS)]
		);
		const { rows: users } = await client.query<{ email: string }>('select email from users');
		if (users.length !== 1 || users[0].email !== WRITER_EMAIL) throw new Error(DAMAGED);
		await client.query('set constraints all immediate');
		for (const { table, name } of links) {
			await client.query(`alter table ${table} alter constraint ${name} not deferrable`);
		}
		await client.query('commit');
	} finally {
		// Also rolls back what was not committed.
		await client.end();
	}
}
