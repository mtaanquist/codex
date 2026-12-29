// Runs the database in a process of its own, since a query keeps its thread
// busy. Arguments: the data folder. The password comes in the environment.
import { openDatabase } from './database.js';

const database = await openDatabase(process.argv[2], process.env.DATABASE_PASSWORD ?? '');
process.on('SIGTERM', async () => {
	await database.close();
	process.exit(0);
});
process.send?.(database.url);
