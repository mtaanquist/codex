// Puts the built app in desktop/server, for the installer to carry. Run after
// `npm run build`. Each program is packed into one file with all it imports: a
// start then opens a few dozen files instead of thousands, each of which a
// virus scanner may read first.
import { appendFileSync, cpSync, globSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { build } from 'vite';

const root = join(import.meta.dirname, '..');
const server = join(import.meta.dirname, 'server');
rmSync(server, { recursive: true, force: true });
for (const path of [
	'LICENSE',
	'package.json',
	'server.js',
	'build/client',
	'drizzle',
	// library.js starts the worker with it.
	'src/worker/register.js',
	'src/worker/loader.js',
	// The one package with a compiled part, which cannot be packed.
	...globSync('node_modules/@node-rs/argon2*', { cwd: root })
]) {
	cpSync(join(root, path), join(server, path), { recursive: true });
}

for (const path of [
	'build/index.js',
	'src/worker/index.ts',
	'src/lib/server/import-document-worker.ts',
	'scripts/migrate.ts',
	'scripts/open-library-file.ts',
	'scripts/open-local-session.ts',
	'scripts/save-library-file.ts'
]) {
	const folder = join(server, dirname(path));
	const packed = basename(path).replace(/\.ts$/, '.js');
	await build({
		root,
		configFile: false,
		logLevel: 'warn',
		publicDir: false,
		resolve: {
			// As src/worker/loader.js does.
			alias: {
				'#lib': join(root, 'src/lib'),
				'$app/env/private': join(root, 'src/worker/env-shim.js')
			}
		},
		ssr: { noExternal: true, external: ['@node-rs/argon2'] },
		build: {
			ssr: join(root, path),
			outDir: folder,
			emptyOutDir: false,
			rolldownOptions: { output: { entryFileNames: packed, codeSplitting: false } }
		}
	});
	// Under the name it has in the source, where everything looks for it.
	if (packed !== basename(path)) writeFileSync(join(server, path), `import './${packed}';\n`);
}

// The licences of the packages in it, whose own files are no longer there.
const { packages } = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
for (const [path, { dev, version }] of Object.entries(packages)) {
	if (!path || dev) continue;
	for (const file of globSync(`${path}/{LICENSE,LICENCE,License,license,licence,NOTICE,COPYING}*`, {
		cwd: root
	})) {
		appendFileSync(
			join(server, 'THIRD-PARTY-LICENSES.txt'),
			`${path.split('node_modules/').at(-1)} ${version}\n\n${readFileSync(join(root, file), 'utf8')}\n\n`
		);
	}
}
