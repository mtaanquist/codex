import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { openLibrary } from './library.js';

const folder = mkdtempSync(join(tmpdir(), 'codex-library-'));
after(() => rmSync(folder, { recursive: true, force: true }));

const open = () =>
	openLibrary({
		folder,
		server: join(import.meta.dirname, '..'),
		writer: 'Mara',
		log: 'inherit',
		onCrash: (what) => assert.fail(`${what} crashed`)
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
	} finally {
		await second.close();
	}
});
