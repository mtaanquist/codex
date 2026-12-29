// The app as a writer uses it, on a new computer. Needs the built server
// (npm run build in the repository root) and a display.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { _electron } from '@playwright/test';
import electron from 'electron';

const { CODEX_APP } = process.env;
const data = mkdtempSync(join(tmpdir(), 'codex-app-'));
after(() => rmSync(data, { recursive: true, force: true }));

/** @type {{ child: import('node:child_process').ChildProcess, page?: import('@playwright/test').Page }} */
let last;
// What the app showed and logged, since a runner is gone afterwards.
afterEach(async (/** @type {any} */ t) => {
	if (t.passed) return;
	const text = last.page?.locator('body').innerText({ timeout: 5_000 });
	console.log('Shown:', last.page?.url(), await text?.catch(String));
	const log = join(data, 'codex.log');
	if (existsSync(log)) console.log('Logged:', readFileSync(log, 'utf8'));
	// With the library's own processes, or they keep the run from ending.
	if (process.platform === 'win32') {
		execFileSync('taskkill', ['/pid', String(last.child.pid), '/t', '/f']);
	}
});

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
	last = { child };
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
	last.page = page;
	// Making a library takes half a minute on the slowest runners.
	page.setDefaultTimeout(120_000);
	return { app, page };
}

/** @typedef {import('@playwright/test').ElectronApplication} App */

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
	await app.close();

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
	await twice.app.close();

	const again = await launch();
	await again.page.getByRole('link', { name: 'Tides' }).first().click();
	await again.page.getByText('The tide came in. It went out.').first().waitFor();

	// The app's own options: in the settings, the search and the menu.
	const { app: running, page: open } = again;
	assert.match(
		await running.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle()),
		/ - Codex Writing$/
	);
	await open.getByRole('button', { name: 'App menu' }).click();
	await open.getByRole('menuitem', { name: 'App settings' }).click();
	await open.getByRole('link', { name: 'Appearance' }).click();
	await open.getByRole('link', { name: 'Desktop app' }).click();
	await open.getByLabel('Zoom').selectOption('125');
	const zoom = () =>
		open.evaluate(async () => (await /** @type {any} */ (window).codexApp.settings()).zoom);
	assert.equal(await zoom(), 125);
	await open.keyboard.press('ControlOrMeta+k');
	await open.keyboard.type('actual size');
	await open.keyboard.press('Enter');
	while ((await zoom()) !== 100) await open.waitForTimeout(100);

	// A document is read in a thread of its own, from a file of its own.
	await open.goto(new URL('/', open.url()).href);
	await open.locator('html[data-hydrated="true"]').waitFor({ state: 'attached' });
	await open.getByRole('button', { name: 'New', exact: true }).click();
	await open.getByRole('menuitem', { name: 'Import a story from a file...' }).click();
	await open.locator('input[name="archive"]').setInputFiles({
		name: 'broken.docx',
		mimeType: 'application/octet-stream',
		buffer: Buffer.from('not a document')
	});
	await open.getByText('could not be read as a Word document').waitFor();
	await open.keyboard.press('Escape');

	// Backed up from the menu, and opened again from the file.
	const backups = join(data, 'backups');
	mkdirSync(backups);
	await pickInDialogs(again.app, backups);
	await open.getByRole('button', { name: 'App menu' }).click();
	await open.getByRole('menuitem', { name: 'Back up now' }).click();
	const findBackup = () => readdirSync(backups).find((name) => name.endsWith('.codex'));
	while (!findBackup()) await again.page.waitForTimeout(100);
	await again.page.getByRole('link', { name: 'Codex, your library' }).click();
	await pickInDialogs(again.app, join(backups, findBackup() ?? ''));
	const left = open.url();
	await fromFileMenu(again.app, 'Change where your library is stored');
	await open.getByRole('button', { name: 'Choose a file' }).waitFor();
	// Only what is not in use already, and a way back.
	assert.equal(await open.getByRole('button', { name: 'Write on this computer' }).count(), 0);
	await open.getByRole('button', { name: 'Back to your library' }).click();
	await open.waitForURL(left);
	await fromFileMenu(again.app, 'Change where your library is stored');
	await again.page.getByRole('button', { name: 'Choose a file' }).click();
	await again.page.getByRole('link', { name: 'Tides' }).first().click();
	await again.page.getByText('The tide came in.').first().waitFor();
	assert.equal(readdirSync(data).filter((name) => name.startsWith('library until ')).length, 1);
	// Quitting saves what was written since.
	const saved = () => readdirSync(backups).filter((name) => name.endsWith('.codex')).length;
	// The library opened from the file gets its first one by itself.
	while (saved() < 2) await again.page.waitForTimeout(100);
	await again.page.locator('.cm-content').click();
	await again.page.keyboard.type('Later. ');
	// Leaving the library waits for the save, as closing does.
	await fromFileMenu(again.app, 'Change where your library is stored');
	await open.getByRole('button', { name: 'Back to your library' }).click();
	await open.getByText('Later.').first().waitFor();
	await again.app.close();
	assert.equal(saved(), 3);
	const { atQuit } = JSON.parse(readFileSync(join(data, 'backup.json'), 'utf8'));
	assert.ok(readdirSync(backups).includes(atQuit.name));
});

test('moves to a server, and says when an address is not one', async () => {
	/** @param {string} appHeader */
	const site = async (appHeader, movedTo = '') => {
		const server = createServer((request, response) => {
			if (movedTo) return response.writeHead(301, { Location: movedTo }).end();
			if (appHeader) response.setHeader('X-Codex-App', appHeader);
			response.setHeader('Content-Type', 'text/html');
			response.end(`<h1>Sign in</h1><p>${request.url}</p>`);
		}).listen(0, '127.0.0.1');
		await once(server, 'listening');
		after(() => server.close());
		const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
		return `http://127.0.0.1:${port}`;
	};
	const other = await site('');
	const codex = await site('1');
	const moved = await site('', codex);

	// The last run ended without the backup it owed: this start makes it.
	const backupPath = join(data, 'backup.json');
	const state = JSON.parse(readFileSync(backupPath, 'utf8'));
	assert.equal(state.changed, false);
	writeFileSync(backupPath, JSON.stringify({ ...state, changed: true }));
	const { app, page } = await launch();
	await page.getByRole('heading', { name: 'Your library' }).waitFor();
	const saved = () => readdirSync(state.folder).filter((name) => name.endsWith('.codex')).length;
	while (saved() < 4) await page.waitForTimeout(100);
	await fromFileMenu(app, 'Change where your library is stored');
	await page.getByLabel('Address').fill(other);
	await page.getByRole('button', { name: 'Connect' }).click();
	await page.getByText(`There is no Codex at ${other}.`).waitFor();
	await page.getByLabel('address').fill(`${moved}/login/link?token=a-key`);
	await page.getByRole('button', { name: 'Connect' }).click();
	await page.getByText('/login/link?token=a-key').waitFor();
	// The page of a server gets the harmless options, and no others.
	assert.equal(await page.evaluate(() => 'codex' in window), false);
	await pickInDialogs(app, data);
	const settings = () =>
		page.evaluate(async () => {
			const { codexApp } = /** @type {any} */ (window);
			await codexApp.setZoom(125);
			await codexApp.run('backup-folder');
			return codexApp.settings();
		});
	assert.deepEqual(await settings(), { zoom: 125, backupFolder: null });
	assert.equal(
		readFileSync(join(data, 'backup.json'), 'utf8').includes(JSON.stringify(data)),
		false
	);
	await app.close();

	const again = await launch();
	await again.page.getByRole('heading', { name: 'Sign in' }).waitFor();
	assert.equal(new URL(again.page.url()).origin, codex);
	// To confirm who they are, the account page sends the writer to their provider.
	await again.page.goto(`${codex}/account/security`);
	await again.page.evaluate((provider) => location.replace(provider), `${other}/authorize`);
	await again.page.waitForURL(`${other}/authorize`);
	// The provider's page gets no answer.
	assert.equal(
		await again.page.evaluate(() => /** @type {any} */ (window).codexApp.settings()),
		undefined
	);
	await again.app.close();
});
