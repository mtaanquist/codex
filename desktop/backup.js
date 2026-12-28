// When the library on this computer is backed up, and which old backups go.
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const DAY = 86_400_000;
const KEPT = 14;
// Only files with exactly this name are ever deleted.
const NAME = /^codex-library-\d{4}-\d{2}-\d{2}-\d{6}\.zip$/;

/**
 * @typedef {{ folder?: string, savedAt?: number, askedAt?: number, failedAt?: number }} BackupState
 * `savedAt` is the last backup, `askedAt` when the writer was last asked for a
 * folder, `failedAt` when they were last told of a failure since
 */

/** @param {BackupState} state */
export const isDue = ({ folder, savedAt = 0 }, now = Date.now()) =>
	// A clock set back would otherwise put backups off until it catches up.
	folder !== undefined && Math.abs(now - savedAt) >= DAY;

/** Once a week, until there is a folder. @param {BackupState} state */
export const shouldAsk = ({ folder, askedAt = 0 }, now = Date.now()) =>
	folder === undefined && Math.abs(now - askedAt) >= 7 * DAY;

/** The time in UTC, so names sort by age. */
export const backupName = (now = new Date()) =>
	`codex-library-${now.toISOString().slice(0, 19).replace('T', '-').replaceAll(':', '')}.zip`;

/** Deletes all but the newest backups. @param {string} folder */
export function deleteOldBackups(folder) {
	const backups = readdirSync(folder).filter((name) => NAME.test(name));
	for (const name of backups.sort().slice(0, -KEPT)) rmSync(join(folder, name));
}
