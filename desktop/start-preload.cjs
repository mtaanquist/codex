// Electron loads a preload script as CommonJS.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { contextBridge, ipcRenderer } = require('electron');

// For the page that asks where to write, not for the pages of a server.
if (location.protocol === 'file:') {
	contextBridge.exposeInMainWorld('codex', {
		useComputer: () => ipcRenderer.invoke('use-computer'),
		openFile: () => ipcRenderer.invoke('open-file'),
		/** @param {string} address */
		useServer: (address) => ipcRenderer.invoke('use-server', address)
	});
}

// A library on this computer is there without a network, but its pages would
// take themselves for offline and keep new text apart from it.
if (location.hostname === '127.0.0.1') {
	contextBridge.executeInMainWorld({
		func: () => Object.defineProperty(Navigator.prototype, 'onLine', { get: () => true })
	});
}
