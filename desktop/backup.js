// When the library on this computer is backed up, and which old backups go.
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const DAY = 86_400_000;
const KEPT = 14;
// Only files with exactly this name are ever deleted.
const NAME = /^codex-library-(\d{4}-\d{2}-\d{2})-\d{6}-([0-9a-f]{8})\.codex(\.part)?$/;

/**
 * @typedef {{ folder?: string, id?: string, atQuit?: { name: string, missing: number }, missing?: number, savedAt?: number, changed?: boolean, askedAt?: number, failedAt?: number }} BackupState
 * `id` tells this computer's backups from another's in the same folder, `atQuit` is
 * the last one made by quitting, `missing`
 * is how many images the last backup did not have, `savedAt` is the last backup,
 * `changed` whether the library changed since, `askedAt` when the writer was last asked for a
 * folder, `failedAt` when they were last told of a failure since
 */

/** @param {BackupState} state */
export const isDue = ({ folder, savedAt = 0 }, now = Date.now()) =>
	folder !== undefined && new Date(savedAt).toDateString() !== new Date(now).toDateString();

/** Once a week, until there is a folder. @param {BackupState} state */
export const shouldAsk = ({ folder, askedAt = 0 }, now = Date.now()) =>
	// A clock set back would otherwise put it off until it catches up.
	folder === undefined && Math.abs(now - askedAt) >= 7 * DAY;

/** The time in UTC, so names sort by age. */
export const stamp = (now = new Date()) =>
	now.toISOString().slice(0, 19).replace('T', '-').replaceAll(':', '');

/** @param {string} id */
export const backupName = (id, now = new Date()) => `codex-library-${stamp(now)}-${id}.codex`;

/**
 * Deletes this computer's backups from all but the newest days there are, and
 * those that were cut off.
 * @param {string} folder @param {string} id
 */
export function deleteOldBackups(folder, id) {
	const backups = readdirSync(folder)
		.map((name) => NAME.exec(name))
		.filter((match) => match !== null && match[2] === id);
	const days = new Set(backups.map((match) => (match?.[3] ? '' : match?.[1])));
	const kept = [...days].sort().slice(-KEPT);
	for (const match of backups) {
		if (match && (match[3] || !kept.includes(match[1]))) rmSync(join(folder, match[0]));
	}
}

/**
 * Of the backups that quitting makes in a day only the last stays, or an app
 * opened and closed all day would fill the folder.
 * @param {string} folder @param {string} before @param {string} made
 */
export function replaceAtQuit(folder, before, made) {
	const day = (/** @type {string} */ name) => NAME.exec(name)?.[1];
	if (before !== made && day(before) === day(made)) {
		rmSync(join(folder, before), { force: true });
	}
}
