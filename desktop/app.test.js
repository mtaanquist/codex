// The app as a writer uses it, on a new computer. Needs the built server
// (npm run build in the repository root) and a display.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { _electron } from '@playwright/test';
import electron from 'electron';

const { CODEX_APP } = process.env;
const data = mkdtempSync(join(tmpdir(), 'codex-app-'));
after(() => rmSync(data, { recursive: true, force: true }));

async function launch() {
	const app = await _electron.launch({
		// CODEX_APP is a packaged app to test in place of the source.
		executablePath: CODEX_APP
			? resolve(CODEX_APP)
			: /** @type {string} */ (/** @type {unknown} */ (electron)),
		args: [
			...(CODEX_APP ? [] : [import.meta.dirname]),
			`--user-data-dir=${data}`,
			// Chromium's sandbox does not run as root in a container.
			...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])
		]
	});
	// One left open by a failed test would keep the run from ending.
	const child = app.process();
	after(() => child.kill('SIGKILL'));
	// A question while closing would wait for an answer for good.
	child.stdout?.pipe(process.stdout);
	await app.evaluate(({ dialog }) => {
		dialog.showMessageBoxSync = (/** @type {any} */ { message }) => {
			console.log('Asked:', message);
			return 1;
		};
	});
	const page = await app.firstWindow();
	// Making a library takes half a minute on the slowest runners.
	page.setDefaultTimeout(120_000);
	return { app, page };
}

/** @typedef {import('@playwright/test').ElectronApplication} App */

/** Quits the app, which may take its time but not for ever. @param {App} app */
async function quit(app) {
	const { pid } = app.process();
	const late = sleep(60_000, undefined, { ref: false }).then(() => {
		// What it is doing instead, which only a Mac can tell.
		if (process.platform === 'darwin') {
			spawnSync('ps', ['-axo', 'pid,ppid,stat,etime,command'], { stdio: 'inherit' });
			spawnSync('sample', [String(pid), '2', '-mayDie'], { stdio: 'inherit' });
		}
		throw new Error('The app did not quit.');
	});
	await Promise.race([app.close(), late]);
}

/** @param {App} app @param {string} label */
const fromFileMenu = (app, label) =>
	app.evaluate(({ Menu }, label) => {
		const file = Menu.getApplicationMenu()?.items.find((item) => item.label === 'File');
		file?.submenu?.items.find((item) => item.label === label)?.click();
	}, label);

/** Answers the system's dialogs, which a test cannot see. @param {App} app @param {string} path */
const pickInDialogs = (app, path) =>
	app.evaluate(({ dialog }, path) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
		dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
	}, path);

test('what was typed last is there after quitting and starting again', async () => {
	const { app, page } = await launch();
	await page.getByRole('button', { name: 'Write on this computer' }).click();
	// A click before the page is hydrated goes nowhere (see e2e/navigate.ts).
	await page.locator('html[data-hydrated="true"]').waitFor({ state: 'attached' });
	await page.getByRole('button', { name: 'New standalone story' }).click();
	await page.getByRole('menuitem', { name: 'New standalone story' }).click();
	await page.getByPlaceholder('Story title').fill('Tides');
	await page.getByRole('button', { name: 'Create story' }).click();
	await page.getByRole('button', { name: 'New chapter' }).click();
	await page.getByRole('button', { name: 'New scene' }).click();
	await page.locator('.cm-content').click();
	// Without a network the library is still there: no page of it is offline.
	const network = await page.context().newCDPSession(page);
	const offline = (/** @type {boolean} */ offline) =>
		network.send('Network.emulateNetworkConditions', {
			offline,
			latency: 0,
			downloadThroughput: -1,
			uploadThroughput: -1
		});
	await offline(true);
	assert.equal(await page.evaluate(() => navigator.onLine), true);
	await offline(false);
	await page.keyboard.type('The tide came in.');
	// Straight away, before the pause that autosave waits for.
	await quit(app);

	// The same in a second window.
	const twice = await launch();
	await twice.page.getByRole('link', { name: 'Tides' }).first().click();
	await twice.page.getByText('The tide came in.').first().waitFor();
	const opened = twice.app.waitForEvent('window');
	await twice.page.evaluate(() => void window.open(location.href));
	const second = await opened;
	await second.locator('html[data-hydrated="true"]').waitFor({ state: 'attached' });
	await second.context().setOffline(true);
	assert.equal(await second.evaluate(() => navigator.onLine), true);
	await second.context().setOffline(false);
	await second.locator('.cm-content').click();
	await second.keyboard.type(' It went out.');
	await quit(twice.app);

	const again = await launch();
	await again.page.getByRole('link', { name: 'Tides' }).first().click();
	await again.page.getByText('The tide came in. It went out.').first().waitFor();

	// Backed up from the menu, and opened again from the file.
	const backups = join(data, 'backups');
	mkdirSync(backups);
	await pickInDialogs(again.app, backups);
	await fromFileMenu(again.app, 'Back up now');
	const findBackup = () => readdirSync(backups).find((name) => name.endsWith('.codex'));
	while (!findBackup()) await again.page.waitForTimeout(100);
	await again.page.getByRole('link', { name: 'Codex, your library' }).click();
	await pickInDialogs(again.app, join(backups, findBackup() ?? ''));
	await fromFileMenu(again.app, 'Change where you write');
	await again.page.getByRole('button', { name: 'Choose a file' }).click();
	await again.page.getByRole('link', { name: 'Tides' }).first().click();
	await again.page.getByText('The tide came in.').first().waitFor();
	assert.equal(readdirSync(data).filter((name) => name.startsWith('library until ')).length, 1);
	await quit(again.app);
});

test('moves to a server, and says when an address is not one', async () => {
	/** @param {string} appHeader */
	const site = async (appHeader, movedTo = '') => {
		const server = createServer((_, response) => {
			if (movedTo) return response.writeHead(301, { Location: movedTo }).end();
			if (appHeader) response.setHeader('X-Codex-App', appHeader);
			response.setHeader('Content-Type', 'text/html');
			response.end('<h1>Sign in</h1>');
		}).listen(0, '127.0.0.1');
		await once(server, 'listening');
		after(() => server.close());
		const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
		return `http://127.0.0.1:${port}`;
	};
	const other = await site('');
	const codex = await site('1');
	const moved = await site('', codex);

	const { app, page } = await launch();
	await page.getByRole('heading', { name: 'Your library' }).waitFor();
	await fromFileMenu(app, 'Change where you write');
	await page.getByLabel('Address').fill(other);
	await page.getByRole('button', { name: 'Connect' }).click();
	await page.getByText(`There is no Codex at ${other}.`).waitFor();
	await page.getByLabel('Address').fill(moved);
	await page.getByRole('button', { name: 'Connect' }).click();
	await page.getByRole('heading', { name: 'Sign in' }).waitFor();
	// The page of a server gets nothing of the app's own.
	assert.equal(await page.evaluate(() => 'codex' in window), false);
	await quit(app);

	const again = await launch();
	await again.page.getByRole('heading', { name: 'Sign in' }).waitFor();
	assert.equal(new URL(again.page.url()).origin, codex);
	await quit(again.app);
});
