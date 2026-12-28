// The desktop app: one window on a library on this computer, or on a Codex
// server, whichever the writer picked.
import { BrowserWindow, Menu, app, dialog, ipcMain, net, session, shell } from 'electron';
import { existsSync, openSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { openLibrary, saveJson } from './library.js';
import { serverOrigin } from './server-address.js';

/** @typedef {{ use: 'computer' } | { use: 'server', origin: string }} Choice */

const data = app.getPath('userData');
const choicePath = join(data, 'choice.json');
const libraryFolder = join(data, 'library');
const logPath = join(data, 'codex.log');

/** @type {BrowserWindow | null} */
let window = null;
/** @type {Awaited<ReturnType<typeof openLibrary>> | null} */
let library = null;
/** The origin the window belongs to; null on the start page. @type {string | null} */
let home = null;

/** @returns {Choice | null} */
function savedChoice() {
	return existsSync(choicePath) ? JSON.parse(readFileSync(choicePath, 'utf8')) : null;
}

/** @param {{ error?: string, address?: string, opening?: '1' }} [query] */
async function showStart(query = {}) {
	home = null;
	await window?.loadFile(join(import.meta.dirname, 'start.html'), { query });
}

async function useComputer() {
	library ??= await openLibrary({
		folder: libraryFolder,
		server: app.isPackaged
			? join(process.resourcesPath, 'server')
			: join(import.meta.dirname, '..'),
		version: app.isPackaged ? app.getVersion() : undefined,
		writer: userInfo().username,
		// Kept for one run, to look into a problem.
		log: openSync(logPath, 'w'),
		onCrash
	});
	home = library.origin;
	await openHome();
}

/** @param {string} origin */
async function useServer(origin) {
	home = origin;
	await openHome();
}

async function openHome() {
	// A load the page itself replaces rejects, though the page is there.
	await window?.loadURL(`${home}/`).catch(() => {});
}

/** @param {unknown} error */
const words = (error) => (error instanceof Error ? error.message : String(error));

/** @param {string} what */
async function onCrash(what) {
	const { response } = await dialog.showMessageBox({
		type: 'error',
		message: 'Codex has to start again.',
		detail: `The ${what} stopped. What you saved is safe.`,
		buttons: ['Start again', 'Quit'],
		defaultId: 0,
		cancelId: 1
	});
	if (response === 0) app.relaunch();
	app.quit();
}

ipcMain.handle('use-computer', async (event) => {
	if (!fromStart(event)) return null;
	try {
		await useComputer();
		saveJson(choicePath, { use: 'computer' });
		return null;
	} catch (error) {
		return `Your library did not open. ${words(error)} Details are in ${logPath}.`;
	}
});

ipcMain.handle('use-server', async (event, address) => {
	if (!fromStart(event)) return null;
	const origin = serverOrigin(String(address));
	if (!origin) return 'That is not a web address.';
	try {
		const answer = await net.fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(15_000) });
		if (!answer.headers.has('x-codex-app')) return `There is no Codex at ${origin}.`;
	} catch {
		return `${origin} did not answer. Check the address and your connection.`;
	}
	saveJson(choicePath, { use: 'server', origin });
	await useServer(origin);
	return null;
});

/** @param {import('electron').IpcMainInvokeEvent} event */
const fromStart = (event) => event.senderFrame?.url.startsWith('file:') ?? false;

/** @param {string} url */
function openOutside(url) {
	if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url);
}

/** @param {string} url */
const isHome = (url) => home !== null && URL.canParse(url) && new URL(url).origin === home;

const SAVE_WAIT_MS = 5_000;
/** When a window was first asked to close. @type {WeakMap<import('electron').WebContents, number>} */
const closingSince = new WeakMap();
app.on('browser-window-created', (_, created) => {
	const contents = created.webContents;
	created.on('close', () => {
		if (!closingSince.has(contents)) closingSince.set(contents, Date.now());
	});
});

// Every window: links that leave Codex open in the browser. A server may send
// the writer to another site to sign in and back, so a page that is already
// outside may go on.
app.on('web-contents-created', (_, contents) => {
	contents.setWindowOpenHandler(({ url }) => {
		if (isHome(url)) return { action: 'allow' };
		openOutside(url);
		return { action: 'deny' };
	});
	contents.on('will-navigate', (event) => {
		if (!isHome(contents.getURL()) || isHome(event.url)) return;
		event.preventDefault();
		openOutside(event.url);
	});
	contents.on('will-prevent-unload', (event) => {
		// Typed a moment ago: the save is on its way, so close when it is in. Only
		// a save that does not get through is worth a question.
		const closing = closingSince.get(contents);
		if (closing && Date.now() - closing < SAVE_WAIT_MS) {
			setTimeout(() => BrowserWindow.fromWebContents(contents)?.close(), 200);
			return;
		}
		closingSince.delete(contents);
		const leave = dialog.showMessageBoxSync({
			type: 'warning',
			message: 'Some of what you wrote is not saved yet.',
			detail: 'Wait a moment and try again, or leave without it.',
			buttons: ['Stay', 'Leave'],
			defaultId: 0,
			cancelId: 0
		});
		// Preventing this event is what lets the page go.
		if (leave === 1) event.preventDefault();
	});
	contents.on(
		'context-menu',
		(_event, { misspelledWord, dictionarySuggestions, isEditable, selectionText }) => {
			/** @type {import('electron').MenuItemConstructorOptions[]} */
			const items = dictionarySuggestions.map((word) => ({
				label: word,
				click: () => contents.replaceMisspelling(word)
			}));
			if (misspelledWord) {
				items.push(
					{
						label: 'Add to dictionary',
						click: () => contents.session.addWordToSpellCheckerDictionary(misspelledWord)
					},
					{ type: 'separator' }
				);
			}
			if (isEditable) items.push({ role: 'cut' });
			if (isEditable || selectionText) items.push({ role: 'copy' });
			if (isEditable) items.push({ role: 'paste' });
			if (items.length > 0) Menu.buildFromTemplate(items).popup();
		}
	);
});

/** What a page of Codex may ask for. Electron would grant everything to anyone. */
const PERMISSIONS = [
	'clipboard-read',
	'clipboard-sanitized-write',
	'fullscreen',
	'notifications',
	'persistent-storage'
];

let signedInAt = 0;

function openWindow() {
	window = new BrowserWindow({
		width: 1280,
		height: 860,
		minWidth: 480,
		minHeight: 480,
		title: 'Codex',
		webPreferences: { preload: join(import.meta.dirname, 'start-preload.cjs') }
	});
	window.on('closed', () => (window = null));
	const { webContents } = window;
	webContents.on('did-navigate', async (_, url, status) => {
		// The library has no sign-in page: it answers 401 and the app signs in.
		if (status !== 401 || !library || !isHome(url)) return;
		// Refused straight after signing in: again would not help.
		if (Date.now() - signedInAt < 5_000) return;
		signedInAt = Date.now();
		try {
			await session.defaultSession.cookies.set({
				url: library.origin,
				name: 'session',
				value: await library.signIn(),
				httpOnly: true,
				sameSite: 'lax',
				// The session itself runs out sooner, and answers 401 when it has.
				expirationDate: Date.now() / 1000 + 365 * 86_400
			});
			await webContents.loadURL(url).catch(() => {});
		} catch (error) {
			await showStart({ error: `Your library did not open. ${words(error)}` });
		}
	});
	webContents.on('did-fail-load', (_, code, description, url, isMainFrame) => {
		// -3 is a load that another one replaced.
		if (!isMainFrame || code === -3 || !isHome(url)) return;
		const address = home ?? '';
		void showStart({ address, error: `${address} did not answer (${description}).` });
	});
}

function setMenu() {
	const mac = process.platform === 'darwin';
	Menu.setApplicationMenu(
		Menu.buildFromTemplate([
			...(mac ? [{ role: /** @type {const} */ ('appMenu') }] : []),
			{
				label: 'File',
				submenu: [
					{ label: 'Change where you write', click: () => void showStart() },
					{
						label: 'Show the library folder',
						click: () => void shell.openPath(existsSync(libraryFolder) ? libraryFolder : data)
					},
					{ type: 'separator' },
					{ role: mac ? 'close' : 'quit' }
				]
			},
			{ role: 'editMenu' },
			{ role: 'viewMenu' },
			{ role: 'windowMenu' }
		])
	);
}

async function start() {
	setMenu();
	session.defaultSession.setPermissionRequestHandler((_, permission, answer, { requestingUrl }) =>
		answer(PERMISSIONS.includes(permission) && isHome(requestingUrl))
	);
	openWindow();
	const choice = savedChoice();
	try {
		if (choice?.use === 'computer') {
			await showStart({ opening: '1' });
			await useComputer();
		} else if (choice?.use === 'server') await useServer(choice.origin);
		else await showStart();
	} catch (error) {
		await showStart({
			error: `Your library did not open. ${words(error)} Details are in ${logPath}.`
		});
	}
}

// Two copies would open the same database twice.
if (app.requestSingleInstanceLock()) {
	app.on('second-instance', () => {
		if (window?.isMinimized()) window.restore();
		window?.focus();
	});
	app.on('window-all-closed', () => app.quit());
	// After the windows, so a page's last save reaches the server first.
	app.on('will-quit', (event) => {
		if (!library) return;
		event.preventDefault();
		const closing = library;
		library = null;
		void closing.close().finally(() => app.quit());
	});
	void app.whenReady().then(start);
} else {
	app.quit();
}
