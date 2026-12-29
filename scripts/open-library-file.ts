import { assetConfig, assetStore } from '../src/lib/server/assets.ts';
import { openLibraryFile } from '../src/lib/server/library-file.ts';

// Run by the desktop app to fill a new library from a library file: its path is
// the argument. What went wrong is printed for the writer to read.
try {
	await openLibraryFile(process.argv[2], process.env.DATABASE_URL!, assetStore(assetConfig()!));
} catch (error) {
	console.error(error);
	console.log(error instanceof Error ? error.message : String(error));
	process.exit(1);
}
