import { eq, sql } from 'drizzle-orm';
// Relative imports with extensions: the backup scripts load this file under
// plain node, which cannot resolve an extensionless #lib path.
import type { Database } from './auth.ts';
import { appSettings } from './db/schema.ts';
import { decryptSecret, encryptSecret, secretsAvailable } from './crypto.ts';
import { SIGNUP_MODES, type SignupMode } from '../signup-mode.ts';
import { parseInstanceType, type InstanceType } from '../instance-type.ts';

const SMTP_KEY = 'smtp';
const SIGNUP_KEY = 'signup';
const INSTANCE_TYPE_KEY = 'instance_type';
const BROWSE_KEY = 'browse';

// Generic accessors for one app_settings row; the callers shape the value.
export async function readSetting<T>(db: Database, key: string): Promise<T | null> {
	const [row] = await db.select().from(appSettings).where(eq(appSettings.key, key));
	return row ? (row.value as T) : null;
}

export async function writeSetting(db: Database, key: string, value: unknown): Promise<void> {
	await db
		.insert(appSettings)
		.values({ key, value })
		.onConflictDoUpdate({
			target: appSettings.key,
			set: { value, updatedAt: sql`now()` }
		});
}

export async function clearSetting(db: Database, key: string): Promise<void> {
	await db.delete(appSettings).where(eq(appSettings.key, key));
}

// ============ S3 storage settings (backups and assets) ============
// Same resolution as SMTP: a saved row wins, the environment is the seed,
// and the secret key is stored encrypted.

export type StoredS3 = {
	endpoint: string;
	region: string;
	bucket: string;
	prefix: string;
	accessKeyId: string;
	secretAccessKeyEnc: string | null;
};

// What the admin panel shows: never the secret itself.
export type S3SettingsView = {
	source: 'database' | 'environment' | 'none';
	endpoint: string;
	region: string;
	bucket: string;
	prefix: string;
	accessKeyId: string;
	hasSecret: boolean;
};

export type SaveS3Result = { ok: true } | { ok: false; reason: string };

export type SaveS3Input = {
	endpoint: string;
	region: string;
	bucket: string;
	prefix: string;
	accessKeyId: string;
	secretAccessKey: string;
};

// Whether a stored secret stays with submitted settings whose secret box is
// blank: only while the fields it was saved for are unchanged, so a stored
// secret is never signed for or sent to a host or account typed in since.
export function s3SecretCarriesOver(
	stored: { endpoint?: string; accessKeyId: string },
	input: { endpoint: string; accessKeyId: string }
): boolean {
	return (
		(stored.endpoint ?? '').trim() === input.endpoint.trim() &&
		stored.accessKeyId.trim() === input.accessKeyId.trim()
	);
}

export function smtpPasswordCarriesOver(
	stored: { host: string; user: string },
	input: { host: string; user: string }
): boolean {
	return stored.host.trim() === input.host.trim() && stored.user.trim() === input.user.trim();
}

// Validates and stores one S3 connection under the given key. A blank secret
// keeps the stored one while its endpoint and key id stay, like the SMTP password. Extra fields (retention
// numbers, say) ride along in the same row.
export async function saveS3Settings(
	db: Database,
	key: string,
	input: SaveS3Input,
	defaultPrefix: string,
	extra: Record<string, unknown> = {}
): Promise<SaveS3Result> {
	if (!input.bucket.trim()) return { ok: false, reason: 'Enter the bucket name.' };
	if (!input.accessKeyId.trim()) return { ok: false, reason: 'Enter the access key id.' };

	const existing = await readSetting<StoredS3>(db, key);
	const carried = existing !== null && s3SecretCarriesOver(existing, input);
	let secretAccessKeyEnc = carried ? existing.secretAccessKeyEnc : null;
	if (input.secretAccessKey) {
		if (!secretsAvailable()) {
			return { ok: false, reason: 'Set APP_SECRET on the server before storing a secret here.' };
		}
		secretAccessKeyEnc = encryptSecret(input.secretAccessKey);
	}
	if (!secretAccessKeyEnc) {
		return {
			ok: false,
			reason: existing?.secretAccessKeyEnc
				? 'Enter the secret access key again: the endpoint or access key id changed.'
				: 'Enter the secret access key.'
		};
	}

	const value: StoredS3 & Record<string, unknown> = {
		...extra,
		endpoint: input.endpoint.trim(),
		region: input.region.trim() || 'auto',
		bucket: input.bucket.trim(),
		prefix: (input.prefix.trim() || defaultPrefix).replace(/\/+$/, ''),
		accessKeyId: input.accessKeyId.trim(),
		secretAccessKeyEnc
	};
	await writeSetting(db, key, value);
	return { ok: true };
}

// The stored connection with its secret decrypted, for building a client.
export async function effectiveS3(
	db: Database,
	key: string
): Promise<(StoredS3 & { secretAccessKey: string }) | null> {
	const stored = await readSetting<StoredS3>(db, key);
	if (!stored) return null;
	return {
		...stored,
		secretAccessKey: stored.secretAccessKeyEnc ? decryptSecret(stored.secretAccessKeyEnc) : ''
	};
}

export async function s3SettingsView(
	db: Database,
	key: string,
	env: {
		endpoint: string | undefined;
		region: string;
		bucket: string;
		prefix: string;
		accessKeyId: string;
	} | null
): Promise<S3SettingsView> {
	const stored = await readSetting<StoredS3>(db, key);
	if (stored) {
		return {
			source: 'database',
			endpoint: stored.endpoint,
			region: stored.region,
			bucket: stored.bucket,
			prefix: stored.prefix,
			accessKeyId: stored.accessKeyId,
			hasSecret: Boolean(stored.secretAccessKeyEnc)
		};
	}
	if (env) {
		return {
			source: 'environment',
			endpoint: env.endpoint ?? '',
			region: env.region,
			bucket: env.bucket,
			prefix: env.prefix,
			accessKeyId: env.accessKeyId,
			hasSecret: true
		};
	}
	return {
		source: 'none',
		endpoint: '',
		region: '',
		bucket: '',
		prefix: '',
		accessKeyId: '',
		hasSecret: false
	};
}

// Who can create an account. The list and the type are shared with the browser
// (the landing and sign-in pages render from the mode), so they live in
// #lib/signup-mode.ts; reading and writing the setting stays here.
export { SIGNUP_MODES, type SignupMode };

export async function signupMode(db: Database): Promise<SignupMode> {
	const [row] = await db.select().from(appSettings).where(eq(appSettings.key, SIGNUP_KEY));
	const mode = (row?.value as { mode?: string } | undefined)?.mode;
	return SIGNUP_MODES.includes(mode as SignupMode) ? (mode as SignupMode) : 'approval';
}

export async function saveSignupMode(db: Database, mode: SignupMode): Promise<void> {
	await writeSetting(db, SIGNUP_KEY, { mode });
}

// Personal or service; a Codex that never saved one is personal.
export async function instanceType(db: Database): Promise<InstanceType> {
	return parseInstanceType(await readSetting(db, INSTANCE_TYPE_KEY));
}

export async function saveInstanceType(db: Database, type: InstanceType): Promise<void> {
	await writeSetting(db, INSTANCE_TYPE_KEY, { type });
}

// Whether the public Browse page is on. Off unless an admin turns it on.
// The root layout asks on every page, so it is cached in process for a
// minute, like the asset storage settings. A save clears this process's copy
// at once; another web process keeps its copy until it expires, so pages
// there can show or hide Browse for up to a minute after a change. Code that
// stores something based on the setting, or shows it to an admin, passes
// `fresh` so it never acts on a stale copy.
const BROWSE_CACHE_MS = 60_000;
let cachedBrowse: { value: boolean; at: number } | null = null;
// Bumped on every clear, so a read that started before a save and finishes
// after it does not put the old value back in the cache.
let browseGeneration = 0;

export function clearBrowseCache(): void {
	cachedBrowse = null;
	browseGeneration++;
}

export async function browseEnabled(
	db: Database,
	options: { fresh?: boolean } = {}
): Promise<boolean> {
	if (!options.fresh && cachedBrowse && Date.now() - cachedBrowse.at < BROWSE_CACHE_MS) {
		return cachedBrowse.value;
	}
	const generation = browseGeneration;
	const value = (await readSetting<{ enabled?: unknown }>(db, BROWSE_KEY))?.enabled === true;
	if (generation === browseGeneration) cachedBrowse = { value, at: Date.now() };
	return value;
}

export async function saveBrowseEnabled(db: Database, enabled: boolean): Promise<void> {
	await writeSetting(db, BROWSE_KEY, { enabled });
	clearBrowseCache();
}

export const SMTP_DEFAULT_FROM = 'Codex <no-reply@localhost>';

// What the worker needs to actually send: the password is decrypted here.
export type SmtpConfig = {
	host: string;
	port: number;
	secure: boolean;
	user: string;
	password: string;
	from: string;
};

// Stored shape in app_settings.value; the password is kept encrypted.
type StoredSmtp = {
	host: string;
	port: number;
	secure: boolean;
	user: string;
	from: string;
	passwordEnc: string | null;
};

// What the admin panel shows: never the password itself, only whether one is
// set and where the effective config comes from.
export type SmtpView = {
	source: 'database' | 'environment' | 'none';
	host: string;
	port: number;
	secure: boolean;
	user: string;
	from: string;
	hasPassword: boolean;
};

function fromEnv(): StoredSmtp | null {
	const host = process.env.SMTP_HOST;
	if (!host) return null;
	return {
		host,
		// compose.yaml passes unset variables through as empty strings.
		port: Number(process.env.SMTP_PORT || 587),
		secure: process.env.SMTP_SECURE === 'true',
		user: process.env.SMTP_USER ?? '',
		from: process.env.SMTP_FROM || SMTP_DEFAULT_FROM,
		// The env password is plaintext from the operator's environment; mark it
		// so resolution below uses it directly rather than trying to decrypt.
		passwordEnc: null
	};
}

async function storedSmtp(db: Database): Promise<StoredSmtp | null> {
	const [row] = await db.select().from(appSettings).where(eq(appSettings.key, SMTP_KEY));
	return row ? (row.value as StoredSmtp) : null;
}

// The effective config, with the password decrypted, for the worker to send
// with. Database settings win over environment; environment is the seed.
export async function effectiveSmtp(db: Database): Promise<SmtpConfig | null> {
	const stored = await storedSmtp(db);
	if (stored) {
		const password = stored.passwordEnc ? decryptSecret(stored.passwordEnc) : '';
		return { ...stored, password };
	}
	const env = fromEnv();
	if (env) return { ...env, password: process.env.SMTP_PASSWORD ?? '' };
	return null;
}

export async function smtpView(db: Database): Promise<SmtpView> {
	const stored = await storedSmtp(db);
	if (stored) {
		return {
			source: 'database',
			...stripPassword(stored),
			hasPassword: Boolean(stored.passwordEnc)
		};
	}
	const env = fromEnv();
	if (env) {
		return {
			source: 'environment',
			...stripPassword(env),
			hasPassword: Boolean(process.env.SMTP_PASSWORD)
		};
	}
	return {
		source: 'none',
		host: '',
		port: 587,
		secure: false,
		user: '',
		from: '',
		hasPassword: false
	};
}

function stripPassword(s: StoredSmtp) {
	return { host: s.host, port: s.port, secure: s.secure, user: s.user, from: s.from };
}

export type SaveSmtpResult = { ok: true } | { ok: false; reason: string };

// Saves the SMTP settings. A blank password leaves the stored one in place, so
// the admin can edit other fields without re-entering it. A new password is
// encrypted before storage and so requires APP_SECRET to be set.
export async function saveSmtp(
	db: Database,
	input: {
		host: string;
		port: number;
		secure: boolean;
		user: string;
		from: string;
		password: string;
	}
): Promise<SaveSmtpResult> {
	if (!input.host.trim()) return { ok: false, reason: 'Enter the SMTP host.' };
	if (!Number.isFinite(input.port) || input.port <= 0) {
		return { ok: false, reason: 'Enter a valid port.' };
	}

	const existing = await storedSmtp(db);
	const carried = existing !== null && smtpPasswordCarriesOver(existing, input);
	let passwordEnc = carried ? existing.passwordEnc : null;
	if (!input.password && existing?.passwordEnc && !carried && input.user.trim()) {
		return {
			ok: false,
			reason: 'Enter the password again: the host or username changed.'
		};
	}
	if (input.password) {
		if (!secretsAvailable()) {
			return { ok: false, reason: 'Set APP_SECRET on the server before storing a password here.' };
		}
		passwordEnc = encryptSecret(input.password);
	}

	const value: StoredSmtp = {
		host: input.host.trim(),
		port: input.port,
		secure: input.secure,
		user: input.user.trim(),
		from: input.from.trim() || SMTP_DEFAULT_FROM,
		passwordEnc
	};
	await writeSetting(db, SMTP_KEY, value);
	return { ok: true };
}

// ============ Saved speech audio ============
// The most saved speech audio one writer may have, in bytes, set by the admin
// for every writer. Null (never set, or cleared) is no limit; 0 means audio is
// never saved. See tts/saved-audio.ts.
const SAVED_AUDIO_LIMIT_KEY = 'saved_audio_limit';

export async function savedAudioLimit(db: Database): Promise<number | null> {
	const bytes = (await readSetting<{ bytes?: unknown }>(db, SAVED_AUDIO_LIMIT_KEY))?.bytes;
	return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
}

export async function saveSavedAudioLimit(db: Database, bytes: number | null): Promise<void> {
	if (bytes === null) await clearSetting(db, SAVED_AUDIO_LIMIT_KEY);
	else await writeSetting(db, SAVED_AUDIO_LIMIT_KEY, { bytes });
}
