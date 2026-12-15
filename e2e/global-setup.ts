import { spawn } from 'node:child_process';
import { openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { hash } from '@node-rs/argon2';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { ensureBuiltInRelationTypes, ensureTestDatabase } from '../tests/integration/test-db';
import { checkoutId } from '../tests/checkout-id';
import { e2eDatabaseUrl } from './database';

// Named for this checkout: two worktrees running at once would otherwise
// overwrite each other's pid file (so teardown kills the wrong worker) and
// share the log the readiness check reads, letting one run start on the other's
// ready line.
export const WORKER_PID_FILE = join(tmpdir(), `codex-e2e-worker-${checkoutId()}.pid`);
export const WORKER_LOG_FILE = join(tmpdir(), `codex-e2e-worker-${checkoutId()}.log`);
// The shared account's seeded connection (see below).
export const E2E_CONNECTION_ID = '0e2e0000-0000-4000-8000-00000000c0de';

// The worker logs this event once pg-boss has started and the queues are
// registered.
const WORKER_READY_MARKER = '"event":"worker.started"';
const WORKER_READY_TIMEOUT_MS = 30_000;

function workerIsReady(): boolean {
	try {
		return readFileSync(WORKER_LOG_FILE, 'utf8').includes(WORKER_READY_MARKER);
	} catch {
		return false; // log file not written yet
	}
}

function workerLogTail(lines = 40): string {
	try {
		return readFileSync(WORKER_LOG_FILE, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
	} catch {
		return '(no log written)';
	}
}

// Migrates the database the preview server uses, seeds the user the e2e tests
// sign in with, and starts the worker so the mention index actually builds.
// Idempotent, so repeated local runs are fine.
export default async function globalSetup() {
	const databaseUrl = e2eDatabaseUrl();
	await ensureTestDatabase(databaseUrl);
	const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
	await migrate(drizzle(pool), { migrationsFolder: 'drizzle' });

	// Start from an empty workspace. The specs do not clean up after themselves,
	// and the cost of that only shows up much later, as a slow dashboard and
	// assertions that miss their timeout. Cascading takes the built-in relation
	// types with it (they hang off universes by a nullable key), so put them
	// back; the accounts below are untouched, nothing points users at universes.
	await pool.query('truncate universes cascade');
	await ensureBuiltInRelationTypes(pool);
	const passwordHash = await hash('e2e-password', {
		memoryCost: 19456,
		timeCost: 2,
		parallelism: 1
	});
	await pool.query(
		`insert into users (email, display_name, password_hash, role, email_verified_at, approved_at, handle, public_archive_enabled, invite_allowance)
		 values ($1, 'E2E Tester', $2, 'user', now(), now(), 'e2e-tester', true, 5)
		 on conflict (email) do update set password_hash = excluded.password_hash,
		   handle = excluded.handle, public_archive_enabled = excluded.public_archive_enabled,
		   invite_allowance = excluded.invite_allowance`,
		['e2e@example.com', passwordHash]
	);
	// The account-invites spec spends and revokes invites; clearing the unused
	// ones keeps repeated runs at the same starting point.
	await pool.query(
		`delete from invite_codes where used_count = 0
		 and created_by = (select id from users where email = 'e2e@example.com')`
	);
	// A separate account for the two-factor journey, so toggling 2FA there never
	// trips the password-only sign-ins the other specs rely on.
	await pool.query(
		`insert into users (email, display_name, password_hash, role, email_verified_at, approved_at)
		 values ($1, '2FA Tester', $2, 'user', now(), now())
		 on conflict (email) do update set password_hash = excluded.password_hash`,
		['tfa-e2e@example.com', passwordHash]
	);
	// A separate account for the library spec, whose assertions depend on how
	// many stories the library holds and which view it is set to; the truncate
	// above empties it and its preferences reset each run.
	await pool.query(
		`insert into users (email, display_name, password_hash, role, email_verified_at, approved_at)
		 values ($1, 'Library Tester', $2, 'user', now(), now())
		 on conflict (email) do update set password_hash = excluded.password_hash, preferences = '{}'`,
		['library-e2e@example.com', passwordHash]
	);
	// A separate account for the core-flow journey, which changes editor
	// preferences mid-run; on the shared account that raced the other specs.
	// It publishes to a public shelf, so it needs a handle like the e2e user.
	await pool.query(
		`insert into users (email, display_name, password_hash, role, email_verified_at, approved_at, handle, public_archive_enabled)
		 values ($1, 'Core Flow Tester', $2, 'user', now(), now(), 'core-flow-tester', true)
		 on conflict (email) do update set password_hash = excluded.password_hash,
		   handle = excluded.handle, public_archive_enabled = excluded.public_archive_enabled,
		   preferences = '{}'`,
		['core-flow-e2e@example.com', passwordHash]
	);
	// An admin and a moderator for the admin area's role checks.
	for (const [email, name, role] of [
		['admin-e2e@example.com', 'Admin Tester', 'admin'],
		['moderator-e2e@example.com', 'Moderator Tester', 'moderator']
	]) {
		await pool.query(
			`insert into users (email, display_name, password_hash, role, email_verified_at, approved_at)
			 values ($1, $2, $3, $4, now(), now())
			 on conflict (email) do update set password_hash = excluded.password_hash, role = excluded.role`,
			[email, name, passwordHash, role]
		);
	}
	// A separate account for the connected-apps journey, which starts with
	// access for other apps off and nothing connected.
	await pool.query(
		`insert into users (email, display_name, password_hash, role, email_verified_at, approved_at)
		 values ($1, 'Apps Tester', $2, 'user', now(), now())
		 on conflict (email) do update set password_hash = excluded.password_hash, mcp_enabled = false`,
		['apps-e2e@example.com', passwordHash]
	);
	await pool.query(
		`delete from oauth_grants where user_id = (select id from users where email = $1)`,
		['apps-e2e@example.com']
	);
	// A separate account for the passkey journey, kept clean of credentials so
	// the register-then-sign-in flow starts fresh every run.
	await pool.query(
		`insert into users (email, display_name, password_hash, role, email_verified_at, approved_at)
		 values ($1, 'Passkey Tester', $2, 'user', now(), now())
		 on conflict (email) do update set password_hash = excluded.password_hash`,
		['passkey-e2e@example.com', passwordHash]
	);
	await pool.query(
		`delete from webauthn_credentials where user_id = (select id from users where email = $1)`,
		['passkey-e2e@example.com']
	);
	// A separate account for the sign-in provider journey, which signs out and
	// back in through the fake provider; it starts with nothing connected.
	await pool.query(
		`insert into users (email, display_name, password_hash, role, email_verified_at, approved_at)
		 values ($1, 'Provider Tester', $2, 'user', now(), now())
		 on conflict (email) do update set password_hash = excluded.password_hash`,
		['oidc-e2e@example.com', passwordHash]
	);
	await pool.query(
		`delete from user_identities where user_id = (select id from users where email = $1)`,
		['oidc-e2e@example.com']
	);
	// A separate account with the Assistant switched on (pointed at an endpoint
	// nothing listens on), for the chat list journey; the Assistant tab would
	// change the layout the other specs see on the shared account.
	await pool.query(
		`insert into users (email, display_name, password_hash, role, email_verified_at, approved_at, llm_config)
		 values ($1, 'Assistant Tester', $2, 'user', now(), now(), $3)
		 on conflict (email) do update set password_hash = excluded.password_hash,
		   llm_config = excluded.llm_config`,
		[
			'assistant-e2e@example.com',
			passwordHash,
			JSON.stringify({ enabled: true, endpoint: 'http://127.0.0.1:9/v1' })
		]
	);
	// An account with the Assistant on for the prices journey, which rewrites
	// its endpoint, prices and usage rows; the spec seeds each test itself.
	await pool.query(
		`insert into users (email, display_name, password_hash, role, email_verified_at, approved_at, llm_config)
		 values ($1, 'Prices Tester', $2, 'user', now(), now(), $3)
		 on conflict (email) do update set password_hash = excluded.password_hash,
		   llm_config = excluded.llm_config`,
		[
			'prices-e2e@example.com',
			passwordHash,
			JSON.stringify({ enabled: true, endpoint: 'http://127.0.0.1:9/v1' })
		]
	);
	// An account for the Voice settings journey, which connects a voice service:
	// on the shared account, the listening and palette specs running alongside
	// would see a service voice. Starts with no voice settings each run.
	await pool.query(
		`insert into users (email, display_name, password_hash, role, email_verified_at, approved_at)
		 values ($1, 'Voice Tester', $2, 'user', now(), now())
		 on conflict (email) do update set password_hash = excluded.password_hash,
		   voice_config = '{}'::jsonb`,
		['voice-e2e@example.com', passwordHash]
	);
	// An account for the Connections journey, which adds connection profiles;
	// starts with none each run.
	await pool.query(
		`insert into users (email, display_name, password_hash, role, email_verified_at, approved_at)
		 values ($1, 'Connections Tester', $2, 'user', now(), now())
		 on conflict (email) do update set password_hash = excluded.password_hash`,
		['connections-e2e@example.com', passwordHash]
	);
	await pool.query(
		`delete from connection_profiles where user_id = (select id from users where email = $1)`,
		['connections-e2e@example.com']
	);
	// One connection on the shared account, in use and with typed model
	// settings, so the accessibility pass sees a profile page's models table
	// and its "Use instead" select. Read only by the Connections page.
	await pool.query(
		`delete from connection_profiles where user_id = (select id from users where email = $1)`,
		['e2e@example.com']
	);
	await pool.query(
		`insert into connection_profiles (id, type, user_id, name, provider, endpoint, models)
		 select $1, 'assistant', id, 'Axe server', 'custom', 'http://127.0.0.1:9/v1', $2
		 from users where email = $3`,
		[
			E2E_CONNECTION_ID,
			JSON.stringify({ chat: { priceManual: { prompt: 1e-6, completion: 2e-6 }, vision: true } }),
			'e2e@example.com'
		]
	);
	await pool.query(`update users set assistant_profile_id = $1 where email = $2`, [
		E2E_CONNECTION_ID,
		'e2e@example.com'
	]);
	// A standing invite code for the invited sign-up journey; resetting the use
	// count keeps repeated runs valid.
	await pool.query(
		`insert into invite_codes (code, label, max_uses, used_count)
		 values ('E2EI-NVIT-CODE', 'e2e tests', 5, 0)
		 on conflict (code) do update set used_count = 0, max_uses = 5, expires_at = null`
	);
	// Clear any two-factor left over from a previous run so the journey starts
	// from "off" every time.
	await pool.query(
		`delete from totp_recovery_codes where user_id = (select id from users where email = $1)`,
		['tfa-e2e@example.com']
	);
	await pool.query(
		`delete from user_totp where user_id = (select id from users where email = $1)`,
		['tfa-e2e@example.com']
	);
	await pool.end();

	// Start the worker only now that its database exists and is migrated. Started
	// earlier, it races the database's creation and on losing exits for good.
	// Its output goes to a file so we can wait for it to come up and print the
	// tail if it does not.
	const log = openSync(WORKER_LOG_FILE, 'w');
	// Start the worker the same way the app does (see package.json) so the
	// module resolution hook is active; the worker imports app modules that use
	// the #lib alias and extensionless paths.
	const worker = spawn(
		process.execPath,
		['--import', './src/worker/register.js', 'src/worker/index.ts'],
		{
			stdio: ['ignore', log, log],
			detached: true,
			// The worker has its own default database; point it at the suite's, or
			// it processes the jobs of whatever else is running.
			env: { ...process.env, DATABASE_URL: databaseUrl }
		}
	);
	worker.unref();
	writeFileSync(WORKER_PID_FILE, String(worker.pid));

	// Do not start the tests until the worker is actually processing jobs.
	// Otherwise a slow worker start on a loaded runner looks like a missing
	// mention index and fails the find-usages assertions intermittently.
	// Without a worker the run would go on to fail specs for unrelated-looking
	// reasons (no cast list, no export link), so stop here and say why.
	const exited = () => worker.exitCode !== null || worker.signalCode !== null;
	const deadline = Date.now() + WORKER_READY_TIMEOUT_MS;
	while (!workerIsReady() && !exited() && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	if (!workerIsReady()) {
		const reason = exited()
			? `exited (${worker.exitCode ?? worker.signalCode}) before reporting ready`
			: `did not report ready within ${WORKER_READY_TIMEOUT_MS}ms`;
		if (!exited()) worker.kill();
		throw new Error(`E2E worker ${reason}. Last lines of ${WORKER_LOG_FILE}:\n${workerLogTail()}`);
	}
}
