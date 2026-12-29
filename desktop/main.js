// The desktop app: one window on a library on this computer, or on a Codex
// server, whichever the writer picked.
import { BrowserWindow, Menu, app, dialog, ipcMain, net, session, shell } from 'electron';
import { existsSync, openSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { backupName, deleteOldBackups, isDue, replaceAtQuit, shouldAsk, stamp } from './backup.js';
import { fillLibrary, openLibrary, saveJson } from './library.js';
import { isInstallerFor, isNewer } from './new-version.js';
import { serverOrigin, serverPage } from './server-address.js';

/** @typedef {{ use: 'computer' } | { use: 'server', origin: string }} Choice */

const data = app.getPath('userData');
const choicePath = join(data, 'choice.json');
const backupPath = join(data, 'backup.json');
const libraryFolder = join(data, 'library');
// Filled from a library file, about to take the library's place.
const readyFolder = join(data, 'library.ready');
const logPath = join(data, 'codex.log');

/** @type {BrowserWindow | null} */
let window = null;
/** @type {Awaited<ReturnType<typeof openLibrary>> | null} */
let library = null;
const PRELOAD = join(import.meta.dirname, 'start-preload.cjs');
/** The origin the window belongs to; null on the start page. @type {string | null} */
let home = null;

/** @returns {Choice | null} */
function savedChoice() {
	return existsSync(choicePath) ? JSON.parse(readFileSync(choicePath, 'utf8')) : null;
}

/** @param {{ error?: string, address?: string, opening?: '1', now?: string }} [query] */
async function showStart(query = {}) {
	try {
		await window?.loadFile(join(import.meta.dirname, 'start.html'), { query });
	} catch {
		// The writer stayed on the page for words that are not saved yet.
		return;
	}
	if (window) leavingSince.delete(window.webContents);
	home = null;
	// They belong to what is left behind.
	for (const other of otherWindows()) other.close();
}

const otherWindows = () => BrowserWindow.getAllWindows().filter((other) => other !== window);

const librarySetup = () => ({
	server: app.isPackaged ? join(process.resourcesPath, 'server') : join(import.meta.dirname, '..'),
	version: app.isPackaged ? app.getVersion() : undefined,
	// Kept for one run, to look into a problem.
	log: openSync(logPath, 'w')
});

async function useComputer() {
	if (!library) takeFilledLibrary();
	library ??= await openLibrary({
		...librarySetup(),
		folder: libraryFolder,
		writer: userInfo().username,
		onCrash
	});
	const { origin } = library;
	const [kept] = await session.defaultSession.cookies.get({ url: origin, name: 'session' });
	// Out of date, or from before another library was opened from a file.
	const refused = !kept || (await ask(origin, ''))?.status === 401;
	// Good for another year from today.
	await keepSession(origin, refused ? await library.signIn() : kept.value);
	await Promise.all(PAGES.map((path) => ask(origin, path)));
	// Not before: the menu could leave for the start page meanwhile.
	home = origin;
	await openHome();
	void backUpIfDue(true);
}

/**
 * One of each kind. The server loads the code of a page when it is first asked
 * for, which a virus scanner makes slow, so the app asks while the writer still
 * waits. Nothing has to have the id x for that.
 */
const PAGES = [
	'',
	'account',
	'stories/x',
	'stories/x/plan',
	'universes/x',
	'universes/x/plan',
	'docs'
];

/** @param {string} origin @param {string} path */
const ask = (origin, path) =>
	net
		.fetch(`${origin}/${path}`, { credentials: 'include', signal: AbortSignal.timeout(30_000) })
		.catch(() => null);

/** @param {string} url @param {string} value */
const keepSession = (url, value) =>
	session.defaultSession.cookies.set({
		url,
		name: 'session',
		value,
		httpOnly: true,
		sameSite: 'lax',
		// Chromium keeps none for much longer.
		expirationDate: Date.now() / 1000 + 365 * 86_400
	});

/**
 * Makes a library file the library on this computer. The one there now is kept
 * beside it.
 * @param {string} file
 */
async function useFile(file) {
	const filled = `${libraryFolder}.new`;
	rmSync(filled, { recursive: true, force: true });
	try {
		await fillLibrary({ ...librarySetup(), folder: filled, file });
	} catch (error) {
		rmSync(filled, { recursive: true, force: true });
		throw error;
	}
	if (library) {
		const closing = library;
		library = null;
		await closing.close();
	}
	// Whole from here on: a start after a crash goes on from this name.
	rmSync(readyFolder, { recursive: true, force: true });
	renameSync(filled, readyFolder);
	// The new library gets a backup of its own today.
	saveJson(backupPath, {
		...backupState(),
		savedAt: undefined,
		atQuit: undefined
	});
	await useComputer();
}

function takeFilledLibrary() {
	if (!existsSync(readyFolder)) return;
	if (existsSync(libraryFolder)) {
		renameSync(libraryFolder, `${libraryFolder} until ${stamp()}`);
	}
	renameSync(readyFolder, libraryFolder);
}

/** @returns {import('./backup.js').BackupState} */
const backupState = () => {
	if (!existsSync(backupPath)) return {};
	try {
		return JSON.parse(readFileSync(backupPath, 'utf8'));
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		// Damaged: ask for the folder again at once, or the backups stop unseen.
		return { askedAt: 1 };
	}
};

let backingUp = false;
/** Whether the library changed since the last backup began. */
let written = false;
function noteChange() {
	if (written) return;
	written = true;
	keepChange();
}

/** For the next start, when the app ends without a backup. */
function keepChange() {
	try {
		const state = backupState();
		if (state.folder && !state.changed) saveJson(backupPath, { ...state, changed: true });
	} catch {
		// The backup at quitting does without it, and so does tomorrow's.
	}
}

/** @param {{ asked?: boolean, quitting?: boolean }} [why] */
async function backUp({ asked = false, quitting = false } = {}) {
	const { folder, id, failedAt = 0, missing: before, atQuit } = backupState();
	if (!library || !folder || !id || backingUp) return;
	const from = library;
	const name = backupName(id);
	/** @type {number} */
	let missing;
	backingUp = true;
	written = false;
	try {
		// First, so what a cut-off backup left cannot keep the disk full.
		// Not when quitting: a network folder that is gone would hold up the whole app.
		if (!quitting) deleteOldBackups(folder, id);
		missing = await library.save(join(folder, name));
		// Another library was opened meanwhile, which needs a backup of its own.
		if (library !== from) return;
		const lost = missing > 0 && missing !== before;
		saveJson(backupPath, {
			...backupState(),
			// The next backup says it when there is no window left to.
			missing: lost && !window ? before : missing,
			savedAt: Date.now(),
			failedAt: undefined,
			changed: written,
			...(quitting && { atQuit: { name, missing } })
		});
		// With more images missing, the one before may be the last to have them.
		if (quitting && atQuit && missing <= atQuit.missing) {
			replaceAtQuit(folder, atQuit.name, name);
		}
	} catch (error) {
		written = true;
		keepChange();
		// Closing the app stops a backup; the next start makes it. It is tried
		// every hour, and said once a day.
		if (!quitting && library === from && (asked || Date.now() - failedAt >= 86_400_000)) {
			saveJson(backupPath, { ...backupState(), failedAt: Date.now() });
			dialog.showErrorBox('Your library was not backed up.', `${words(error)}\n\n${folder}`);
		}
		return;
	} finally {
		backingUp = false;
	}
	if (missing > 0 && missing !== before && window) {
		await dialog.showMessageBox(window, {
			type: 'warning',
			message: 'Some images are not in the backup.',
			detail: `${missing} of your images are gone from ${join(libraryFolder, 'images')}. An older backup may still have them, so keep a copy of one.`
		});
	}
	return true;
}

// shortcut: a library that takes longer to back up than this gets its backup at
// the next start, raise it when that is too seldom. A computer shutting down
// does not wait much longer.
const QUIT_BACKUP_MS = 30_000;
let stopQuitBackup = () => {};
async function backUpAtQuit() {
	// The daily one may have begun before the last words.
	while (backingUp) await new Promise((resolve) => setTimeout(resolve, 100));
	await backUp({ quitting: true });
}

async function chooseBackupFolder() {
	if (!window) return;
	const { filePaths } = await dialog.showOpenDialog(window, {
		title: 'Choose a folder for backups',
		message: 'Best on another disk, or in a folder that is synced elsewhere.',
		properties: ['openDirectory', 'createDirectory']
	});
	if (filePaths.length === 0) return;
	saveJson(backupPath, {
		folder: filePaths[0],
		id: backupState().id ?? randomBytes(4).toString('hex')
	});
	await backUpNow();
}

const atLibrary = () => library !== null && home === library.origin;

async function backUpNow() {
	if (!window) return;
	if (!atLibrary()) {
		await dialog.showMessageBox(window, {
			message: 'Open the library on this computer first.',
			detail: 'Only that is backed up here, not what is on a server.'
		});
		return;
	}
	if (!backupState().folder) return chooseBackupFolder();
	if (await backUp({ asked: true })) {
		await dialog.showMessageBox(window, {
			message: 'Your library is backed up.',
			detail: `${backupState().folder}\n\nCodex makes a new backup there every day it is open.`
		});
	}
}

async function backUpIfDue(opened = false) {
	const state = backupState();
	if (isDue(state) || (opened && state.folder && state.changed)) return void (await backUp());
	if (!shouldAsk(state) || !window) return;
	saveJson(backupPath, { ...state, askedAt: Date.now() });
	// Nothing to lose on the first day.
	if (state.askedAt === undefined) return;
	const { response } = await dialog.showMessageBox(window, {
		type: 'warning',
		message: 'Your library is only on this computer.',
		detail: 'If the computer is lost or breaks, so is your writing. Choose a folder for backups.',
		buttons: ['Choose a folder', 'Later'],
		defaultId: 0,
		cancelId: 1
	});
	if (response === 0) await chooseBackupFolder();
}

/** @param {string} origin @param {string} [page] */
async function useServer(origin, page) {
	home = origin;
	await openHome(page);
}

async function openHome(page = '/') {
	// A load the page itself replaces rejects, though the page is there.
	await window?.loadURL(`${home}${page}`).catch(() => {});
}

/** @param {unknown} error */
const words = (error) => (error instanceof Error ? error.message : String(error));

/** An AppImage runs from a folder that is gone once it quits. */
const relaunch = () => app.relaunch({ execPath: process.env.APPIMAGE });

let crashed = false;
/** @param {string} what */
async function onCrash(what) {
	// One that stops can take the others with it.
	if (crashed) return;
	crashed = true;
	const { response } = await dialog.showMessageBox({
		type: 'error',
		message: 'Codex has to start again.',
		detail: `The ${what} stopped. What you saved is safe.`,
		buttons: ['Start again', 'Quit'],
		defaultId: 0,
		cancelId: 1
	});
	if (response === 0) relaunch();
	app.quit();
}

let choosing = false;
/**
 * One choice at a time: the start page can be loaded again while a library
 * opens, and a second choice would swap it under the writer.
 * @param {string} name
 * @param {(argument: unknown) => Promise<string | null>} choose returns what went wrong
 */
function handleChoice(name, choose) {
	ipcMain.handle(name, async (event, argument) => {
		if (!event.senderFrame?.url.startsWith('file:')) return null;
		if (choosing) return 'Codex is still busy with your last choice. Wait a moment.';
		choosing = true;
		try {
			return await choose(argument);
		} finally {
			choosing = false;
		}
	});
}

handleChoice('use-computer', async () => {
	try {
		await useComputer();
		saveJson(choicePath, { use: 'computer' });
		return null;
	} catch (error) {
		return `Your library did not open. ${words(error)} Details are in ${logPath}.`;
	}
});

handleChoice('go-back', async () => {
	home = new URL(leftPage).origin;
	await window?.loadURL(leftPage).catch(() => {});
	return null;
});

handleChoice('open-file', async () => {
	if (!window) return null;
	// One can stay open over words that are not saved yet.
	if (otherWindows().length > 0) return 'Close the other windows of Codex first.';
	const { filePaths } = await dialog.showOpenDialog(window, {
		title: 'Open a library file',
		filters: [{ name: 'Codex library', extensions: ['codex'] }],
		properties: ['openFile']
	});
	if (filePaths.length === 0) return '';
	if (existsSync(libraryFolder)) {
		const { response } = await dialog.showMessageBox(window, {
			type: 'question',
			message: 'Replace the library on this computer?',
			detail: `The library you have now is kept as a folder in ${data}, but Codex opens the one from the file.`,
			buttons: ['Replace', 'Cancel'],
			defaultId: 1,
			cancelId: 1
		});
		if (response !== 0) return '';
	}
	const before = library;
	try {
		await useFile(filePaths[0]);
		saveJson(choicePath, { use: 'computer' });
		return null;
	} catch (error) {
		if (library || !before) return words(error);
		// Closed for the new one: there is nothing to go back to.
		await showStart({ error: words(error) });
		return null;
	}
});

/**
 * The origin a Codex answers from: http may send us on to https, and a bare
 * domain to www. Null when what answers is not a Codex. Not net.fetch, whose
 * answer does not say where it came from.
 * @param {string} origin
 * @returns {Promise<string | null>}
 */
function findServer(origin) {
	return new Promise((resolve, reject) => {
		const request = net.request(`${origin}/healthz`);
		const timer = setTimeout(() => {
			request.abort();
			reject(new Error('No answer in time.'));
		}, 15_000);
		request.on('redirect', (_status, _method, url) => (origin = new URL(url).origin));
		request.on('response', ({ headers }) => {
			clearTimeout(timer);
			resolve('x-codex-app' in headers ? origin : null);
			request.abort();
		});
		request.on('error', (error) => {
			clearTimeout(timer);
			reject(error);
		});
		request.end();
	});
}

handleChoice('use-server', async (address) => {
	const typed = serverOrigin(String(address));
	if (!typed) return 'That is not a key or a web address.';
	let origin;
	try {
		origin = await findServer(typed);
		if (!origin) return `There is no Codex at ${typed}.`;
	} catch {
		return `${typed} did not answer. Check the address and your connection.`;
	}
	saveJson(choicePath, { use: 'server', origin });
	await useServer(origin, serverPage(String(address)));
	return null;
});

/** @param {string} url */
function openOutside(url) {
	if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url);
}

/** @param {string} url */
const isHome = (url) => home !== null && URL.canParse(url) && new URL(url).origin === home;

const SAVE_WAIT_MS = 5_000;
/**
 * When a window was first asked to leave its page, and how to ask again.
 * @type {WeakMap<import('electron').WebContents, { at: number, again: () => void, waiting?: boolean }>}
 */
const leavingSince = new WeakMap();
/** @param {import('electron').WebContents} contents @param {() => void} again */
function leaving(contents, again) {
	const left = leavingSince.get(contents);
	if (left) left.again = again;
	else leavingSince.set(contents, { at: Date.now(), again });
}
app.on('browser-window-created', (_, created) => {
	const contents = created.webContents;
	const again = () => created.close();
	created.on('close', () => leaving(contents, again));
	created.on('page-title-updated', (event, title) => {
		event.preventDefault();
		created.setTitle(title.replace(/\bCodex$/, 'Codex Writing'));
	});
});

// Every window: links that leave Codex open in the browser. A server may send
// the writer to another site to sign in and back, so a page that is already
// outside may go on.
app.on('web-contents-created', (_, contents) => {
	contents.setWindowOpenHandler(({ url }) => {
		if (isHome(url)) {
			return {
				action: 'allow',
				outlivesOpener: true,
				overrideBrowserWindowOptions: {
					autoHideMenuBar: true,
					webPreferences: { preload: PRELOAD }
				}
			};
		}
		openOutside(url);
		return { action: 'deny' };
	});
	contents.on('will-navigate', (event) => {
		if (!isHome(contents.getURL()) || isHome(event.url)) return;
		// These send the writer to their sign-in provider by script.
		if (/^\/(account|logout)(\/|$)/.test(new URL(contents.getURL()).pathname)) return;
		event.preventDefault();
		openOutside(event.url);
	});
	contents.on('will-prevent-unload', (event) => {
		// Nothing is left to save it. The page keeps it on this device, and sends it
		// after the start.
		if (crashed) return event.preventDefault();
		// Typed a moment ago: the save is on its way, so leave when it is in. Only
		// a save that does not get through is worth a question.
		const left = leavingSince.get(contents);
		if (left && Date.now() - left.at < SAVE_WAIT_MS) {
			// A quit is called off by this, but the last window to close ends the app.
			if (left.waiting) return;
			left.waiting = true;
			setTimeout(() => {
				left.waiting = false;
				// Not when they chose to stay meanwhile.
				if (!contents.isDestroyed() && leavingSince.get(contents) === left) left.again();
			}, 200);
			return;
		}
		leavingSince.delete(contents);
		const leave = dialog.showMessageBoxSync({
			type: 'warning',
			message: 'Some of what you wrote is not saved yet.',
			detail: 'Wait a moment and try again. If you leave now, the last words may be lost.',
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
	'clipboard-sanitized-write',
	'fullscreen',
	'notifications',
	'persistent-storage'
];

const toldPath = join(data, 'new-version.json');
const RELEASES = 'mtaanquist/codex/releases/latest';
/** Unsigned apps cannot update themselves on macOS, so the writer is told, once for each. */
async function lookForNewVersion() {
	if (!app.isPackaged || !window) return;
	/** @type {{ tag_name: string, assets: { name: string }[] }} */
	let release;
	try {
		const answer = await net.fetch(`https://api.github.com/repos/${RELEASES}`);
		if (!answer.ok) return;
		release = await answer.json();
	} catch {
		return; // No connection: the next look is tomorrow.
	}
	const tag = release.tag_name;
	if (!isNewer(tag, app.getVersion())) return;
	// The installers come some time after the release.
	if (!release.assets.some(({ name }) => isInstallerFor(name, process.platform, process.arch)))
		return;
	if (existsSync(toldPath) && JSON.parse(readFileSync(toldPath, 'utf8')).tag === tag) return;
	saveJson(toldPath, { tag });
	const { response } = await dialog.showMessageBox(window, {
		message: `Codex ${tag.slice(1)} is out.`,
		detail: `You have ${app.getVersion()}. Download the new one, quit Codex, and install it over this one. Your library stays.`,
		buttons: ['Open the download page', 'Later'],
		defaultId: 0,
		cancelId: 1
	});
	if (response === 0) openOutside(`https://github.com/${RELEASES}`);
}

let signedInAt = 0;

function openWindow() {
	useWindow(
		new BrowserWindow({
			width: 1280,
			height: 860,
			minWidth: 480,
			minHeight: 480,
			title: 'Codex Writing',
			// Alt shows it. The pages of an older server have no app options.
			autoHideMenuBar: true,
			webPreferences: { preload: PRELOAD }
		})
	);
}

/** The window for the start page and the questions. @param {BrowserWindow} next */
function useWindow(next) {
	window = next;
	window.on('closed', () => {
		window = null;
		const [other] = otherWindows();
		if (!other) return;
		// Null when the one that closed was on the start page.
		home ??= new URL(other.webContents.getURL()).origin;
		useWindow(other);
	});
	const { webContents } = window;
	webContents.on('did-navigate', async (_, url, status) => {
		// The library has no sign-in page: it answers 401 and the app signs in.
		if (status !== 401 || !library || !isHome(url)) return;
		// Refused straight after signing in: again would not help.
		if (Date.now() - signedInAt < 5_000) return;
		signedInAt = Date.now();
		try {
			await keepSession(library.origin, await library.signIn());
			await webContents.loadURL(url).catch(() => {});
		} catch (error) {
			await showStart({ error: `Your library did not open. ${words(error)}` });
		}
	});
	webContents.on('render-process-gone', (_, { reason }) => {
		if (reason === 'clean-exit') return;
		void showStart({ error: 'The page stopped working. What you saved is safe.' });
	});
	webContents.on('did-fail-load', (_, code, description, url, isMainFrame) => {
		// -3 is a load that another one replaced.
		if (!isMainFrame || code === -3 || !isHome(url)) return;
		const address = home ?? '';
		void showStart({ address, error: `${address} did not answer (${description}).` });
	});
}

/** The page the writer left for the start page. */
let leftPage = '';
function changePlace() {
	if (!home || !window) return;
	const url = window.webContents.getURL();
	// Not a sign-in provider's page.
	leftPage = isHome(url) ? url : `${home}/`;
	leaving(window.webContents, changePlace);
	void showStart({ now: atLibrary() ? 'computer' : home });
}
const showLibraryFolder = () =>
	void shell.openPath(existsSync(libraryFolder) ? libraryFolder : data);

/** @typedef {import('electron').WebContents} WebContents */
/** What a page of Codex can ask the app to do. @type {Record<string, (contents: WebContents) => unknown>} */
const COMMANDS = {
	'change-place': changePlace,
	'zoom-in': (contents) => contents.setZoomLevel(contents.getZoomLevel() + 0.5),
	'zoom-out': (contents) => contents.setZoomLevel(contents.getZoomLevel() - 0.5),
	'zoom-reset': (contents) => contents.setZoomLevel(0),
	'full-screen': (contents) => {
		const page = BrowserWindow.fromWebContents(contents);
		page?.setFullScreen(!page.isFullScreen());
	},
	quit: () => app.quit()
};
/** The same, only for the library on this computer. @type {Record<string, () => unknown>} */
const LIBRARY_COMMANDS = {
	'back-up': backUpNow,
	'backup-folder': chooseBackupFolder,
	'library-folder': showLibraryFolder
};

/**
 * Answers the pages of the library or the server the app is on, and not the
 * other sites a sign-in goes through.
 * @param {string} name
 * @param {(contents: WebContents, argument: unknown) => unknown} answer
 */
function handlePage(name, answer) {
	ipcMain.handle(name, (event, argument) =>
		isHome(event.senderFrame?.url ?? '') ? answer(event.sender, argument) : undefined
	);
}
handlePage('app-run', async (contents, name) => {
	const command = String(name);
	if (Object.hasOwn(COMMANDS, command)) await COMMANDS[command](contents);
	else if (atLibrary() && Object.hasOwn(LIBRARY_COMMANDS, command)) {
		await LIBRARY_COMMANDS[command]();
	}
});
handlePage('app-settings', (contents) => ({
	zoom: Math.round(contents.getZoomFactor() * 100),
	backupFolder: (atLibrary() && backupState().folder) || null
}));
// Chromium keeps it for each address.
handlePage('app-zoom', (contents, percent) => {
	const factor = Number(percent) / 100;
	if (factor >= 0.5 && factor <= 3) contents.setZoomFactor(factor);
});

function setMenu() {
	const mac = process.platform === 'darwin';
	Menu.setApplicationMenu(
		Menu.buildFromTemplate([
			...(mac ? [{ role: /** @type {const} */ ('appMenu') }] : []),
			{
				label: 'File',
				submenu: [
					{ label: 'Change where your library is stored', click: changePlace },
					{ type: 'separator' },
					{ label: 'Back up now', click: () => void backUpNow() },
					{ label: 'Choose the backup folder', click: () => void chooseBackupFolder() },
					{ label: 'Show the library folder', click: showLibraryFolder },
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
	// Also what a page may use without asking, which Electron allows by itself.
	session.defaultSession.setPermissionCheckHandler(
		(_, permission, origin) => PERMISSIONS.includes(permission) && isHome(origin)
	);
	// What the writer changes is sent this way, and the place they were last at.
	session.defaultSession.webRequest.onSendHeaders(({ method, url }) => {
		if (method === 'GET' || url.endsWith('/last-place')) return;
		if (library && new URL(url).origin === library.origin) noteChange();
	});
	openWindow();
	setInterval(() => library && void backUpIfDue(), 3_600_000);
	setInterval(() => void lookForNewVersion(), 86_400_000);
	try {
		// A copy of the writing, when opening a library file was cut off.
		rmSync(`${libraryFolder}.new`, { recursive: true, force: true });
	} catch {
		// The last run may still be letting go of it. The next start tries again.
	}
	try {
		const choice = savedChoice();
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
	void lookForNewVersion();
}

// Two copies would open the same database twice.
if (app.requestSingleInstanceLock()) {
	app.on('second-instance', () => {
		// Still closing the library.
		if (!window) {
			stopQuitBackup();
			return relaunch();
		}
		if (window.isMinimized()) window.restore();
		window.focus();
	});
	app.on('window-all-closed', () => app.quit());
	// After the windows, so a page's last save reaches the server first.
	let closing = false;
	app.on('will-quit', (event) => {
		if (!library && !closing) return;
		event.preventDefault();
		if (closing || !library) return;
		closing = true;
		const { close } = library;
		/** @type {Promise<void>} */
		const longEnough = new Promise((resolve) => {
			stopQuitBackup = resolve;
			setTimeout(resolve, QUIT_BACKUP_MS);
		});
		const backup = written && !crashed ? backUpAtQuit().catch(() => {}) : undefined;
		void Promise.race([backup, longEnough])
			.then(() => {
				library = null;
				return close();
			})
			.finally(() => {
				closing = false;
				app.quit();
			});
	});
	void app.whenReady().then(start);
} else {
	app.quit();
}
