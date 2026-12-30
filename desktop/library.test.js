import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { openLibrary } from './library.js';

const folder = mkdtempSync(join(tmpdir(), 'codex-library-'));
after(() => rmSync(folder, { recursive: true, force: true }));

const root = join(import.meta.dirname, '..');
const open = (server = root, /** @type {number | undefined} */ newMs = undefined) =>
	openLibrary(
		{
			folder,
			server,
			writer: 'Mara',
			log: 'inherit',
			onCrash: (what) => assert.fail(`${what} crashed`)
		},
		newMs
	);

test('a process that cannot start is a failed start, not a wait without end', async () => {
	const { execPath } = process;
	process.execPath = join(folder, 'not-there');
	try {
		await assert.rejects(open(), { code: 'ENOENT' });
	} finally {
		process.execPath = execPath;
	}
});

test('one given up while its database starts has let go of the library', async () => {
	await assert.rejects(open(root, 500), /took too long to set up/);
	const lock = new DatabaseSync(join(folder, 'database.lock'));
	lock.exec('begin exclusive');
	lock.close();
});

// Before the test below, which goes on with what is left of it.
test('a new library that is never done is given up, and can be tried again', async () => {
	const server = join(folder, 'stuck');
	mkdirSync(join(server, 'scripts'), { recursive: true });
	cpSync(join(root, 'drizzle/meta'), join(server, 'drizzle/meta'), { recursive: true });
	writeFileSync(join(server, 'scripts/migrate.ts'), 'setInterval(() => {}, 1000);');
	await assert.rejects(open(server, 10_000), /took too long to set up/);
});

test('opens at the same address with the same writer the second time', async () => {
	const first = await open();
	const token = await first.signIn();
	await first.close();

	const second = await open();
	try {
		assert.equal(second.origin, first.origin);
		const signedIn = await fetch(second.origin, { headers: { cookie: `session=${token}` } });
		assert.equal(signedIn.status, 200);
		assert.match(await signedIn.text(), /Mara/);
		assert.equal((await fetch(second.origin)).status, 401);
		// The size of a very long scene. It is refused for its missing title only.
		const large = await fetch(`${second.origin}/?/createStandaloneStory`, {
			method: 'POST',
			headers: { origin: second.origin, cookie: `session=${token}`, accept: 'application/json' },
			body: new URLSearchParams({ body: 'a'.repeat(1_000_000) })
		});
		assert.match(await large.text(), /Give the story a title/);
	} finally {
		await second.close();
	}

	// The same when the settings file is damaged. Migrations other than the
	// app's run its own again.
	writeFileSync(join(folder, 'library.json'), '');
	const migrated = join(folder, 'database', 'codex-migrated.json');
	writeFileSync(migrated, '{}');
	const third = await open();
	await third.close();
	assert.match(readFileSync(migrated, 'utf8'), /"entries"/);
	assert.equal(third.origin, first.origin);
});
