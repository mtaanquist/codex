// Puts the built app in desktop/server the way the Dockerfile puts it in the
// image, for the installer to carry. Run after `npm run build`.
import { execSync } from 'node:child_process';
import { cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const server = join(import.meta.dirname, 'server');
rmSync(server, { recursive: true, force: true });
for (const path of [
	'LICENSE',
	'package.json',
	'package-lock.json',
	'server.js',
	'build',
	'drizzle',
	'scripts',
	'src/worker',
	'src/lib'
]) {
	cpSync(join(root, path), join(server, path), {
		recursive: true,
		filter: (file) => !/\.test\.ts$/.test(file)
	});
}
execSync('npm ci --omit=dev --no-audit --no-fund', { cwd: server, stdio: 'inherit' });
