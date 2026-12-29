import { runMigrations } from '../src/lib/server/db/migrate.ts';

// Applies pending migrations from ./drizzle. Run by both the app and the worker
// container on start; drizzle-kit stays a dev dependency and out of the image.
const connectionString = process.env.DATABASE_URL ?? 'postgres://codex:codex@localhost:5432/codex';

try {
	await runMigrations(connectionString, 'drizzle');
} catch (error) {
	console.error(error);
	// The desktop app shows the last line of the output.
	console.log(error instanceof Error ? error.message : String(error));
	process.exit(1);
}
console.log('Migrations applied.');
