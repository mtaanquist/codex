import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { backupName, deleteOldBackups, isDue, replaceAtQuit, shouldAsk } from './backup.js';

const DAY = 86_400_000;
const now = Date.now();

test('backs up daily once there is a folder, and asks for one weekly', () => {
	assert.equal(isDue({}), false);
	assert.equal(isDue({ folder: '/b' }), true);
	const at = (/** @type {number} */ day, /** @type {number} */ hour) =>
		new Date(2026, 11, day, hour).getTime();
	assert.equal(isDue({ folder: '/b', savedAt: at(7, 8) }, at(7, 23)), false);
	// Less than a day, for someone who writes in the evening.
	assert.equal(isDue({ folder: '/b', savedAt: at(7, 21) }, at(8, 20)), true);
	assert.equal(isDue({ folder: '/b', savedAt: at(9, 8) }, at(7, 8)), true);
	assert.equal(shouldAsk({ folder: '/b' }), false);
	assert.equal(shouldAsk({ askedAt: now - 6 * DAY }, now), false);
	assert.equal(shouldAsk({ askedAt: now - 7 * DAY }, now), true);
});

test('keeps the newest backups, and every file that is not one', () => {
	const folder = mkdtempSync(join(tmpdir(), 'codex-backups-'));
	const backup = (/** @type {number} */ day, hour = 9, id = '0000000a') =>
		backupName(id, new Date(Date.UTC(2026, 11, day, hour, 30)));
	const names = Array.from({ length: 16 }, (_, day) => backup(day + 1));
	const others = [
		'codex-library-2026-12-01.codex',
		'novel.docx',
		// Another computer's, and more from a day that is kept.
		backup(1, 9, '0000000b'),
		`${backup(1, 9, '0000000b')}.part`,
		...Array.from({ length: 14 }, (_, hour) => backup(16, hour + 10))
	];
	const cutOff = `${names[15]}.part`;
	for (const name of [...names, ...others, cutOff]) writeFileSync(join(folder, name), '');
	// Quitting again the same day replaces the one before, not another day's.
	replaceAtQuit(folder, backup(16, 23), backup(16, 22));
	replaceAtQuit(folder, backup(15), backup(16, 22));
	replaceAtQuit(folder, undefined, backup(16, 22));
	others.splice(others.indexOf(backup(16, 23)), 1);
	deleteOldBackups(folder, '0000000a');
	assert.deepEqual(readdirSync(folder).sort(), [...names.slice(2), ...others].sort());
	rmSync(folder, { recursive: true });
});
