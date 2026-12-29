import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { afterAll, describe, expect, it } from 'vitest';
import { assetStore, getObjectOrNull } from './assets';

const directory = mkdtempSync(join(tmpdir(), 'codex-disk-store-'));
const store = assetStore({
	endpoint: undefined,
	region: '',
	bucket: '',
	prefix: 'p',
	accessKeyId: '',
	secretAccessKey: '',
	directory
});

afterAll(() => rmSync(directory, { recursive: true }));

describe('files in a folder', () => {
	it('keeps, replaces and removes a file', async () => {
		await store.put('p/a/one', Buffer.from('first'), 'text/plain');
		await store.upload('p/a/one', Readable.from(['sec', 'ond']), 'text/plain');
		expect(await store.has('p/a/one')).toBe(true);
		expect((await buffer(await store.get('p/a/one'))).toString()).toBe('second');

		await store.remove('p/a/one');
		await store.remove('p/a/one');
		expect(await store.has('p/a/one')).toBe(false);
		expect(await getObjectOrNull(store, 'p/a/one')).toBeNull();
	});

	it('does not leave the folder', async () => {
		await expect(store.get('../outside')).rejects.toThrow('outside the folder');
		await expect(store.remove('p/../../outside')).rejects.toThrow('outside the folder');
	});

	it('leaves the old file, and nothing half written, when an upload fails', async () => {
		await store.put('p/b/two', Buffer.from('kept'), 'text/plain');
		const failing = Readable.from(
			(async function* () {
				yield 'half';
				throw new Error('cut off');
			})()
		);
		await expect(store.upload('p/b/two', failing, 'text/plain')).rejects.toThrow('cut off');
		expect((await buffer(await store.get('p/b/two'))).toString()).toBe('kept');
		expect(readdirSync(join(directory, 'p/b'))).toEqual(['two']);
		expect(readdirSync(join(directory, 'partial'))).toEqual([]);
	});
});
