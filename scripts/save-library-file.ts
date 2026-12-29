import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from '../src/lib/server/db/schema.ts';
import { bucketAssetLoader } from '../src/lib/server/export.ts';
import { withLibraryEntries } from '../src/lib/server/library-file.ts';
import { zipChunks } from '../src/lib/server/zip-stream.ts';

// Run by the desktop app to back the local library up into the file named by
// the argument, which appears there only once it is whole. Prints how many images
// are missing from the disk, and so from the file.
const path = process.argv[2];
const partial = `${path}.part`;
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle(pool, { schema });
try {
	const [writer] = await db.select({ id: schema.users.id }).from(schema.users);
	const load = bucketAssetLoader(db, writer.id);
	let missing = 0;
	await withLibraryEntries(
		db,
		writer.id,
		async (ids) => {
			const images = await load(ids);
			missing = ids.length - images.length;
			return images;
		},
		(entries) =>
			pipeline(zipChunks(entries), createWriteStream(partial, { flush: true, mode: 0o600 }))
	);
	await rename(partial, path);
	console.log(missing);
} catch (error) {
	console.error(error);
	console.log(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
	await rm(partial, { force: true });
}
await pool.end();
