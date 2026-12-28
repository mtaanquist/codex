import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../src/lib/server/db/schema.ts';
import { openLocalSession } from '../src/lib/server/local-library.ts';

// Run by the desktop app to sign its window in to the local library. Prints
// the session token. The argument is the name a new writer starts with.
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const token = await openLocalSession(drizzle(pool, { schema }), process.argv[2] ?? '');
await pool.end();
console.log(token);
