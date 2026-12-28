// The page that asks where to write. The app replaces it once a choice works.
const bridge = /** @type {any} */ (window).codex;
const message = /** @type {HTMLElement} */ (document.getElementById('message'));
const address = /** @type {HTMLInputElement} */ (document.getElementById('address'));

const params = new URLSearchParams(location.search);
address.value = params.get('address') ?? '';
/** @param {string} text @param {boolean} error */
function say(text, error) {
	message.textContent = text;
	message.className = error ? 'error' : '';
}
say(params.get('error') ?? '', true);
if (params.has('opening')) {
	/** @type {NodeListOf<HTMLElement>} */
	const parts = document.querySelectorAll('h1, section');
	parts.forEach((part) => (part.hidden = true));
	say('Opening your library.', false);
}

/** @param {string} working @param {() => Promise<string | null>} choose */
async function choose(working, choose) {
	const buttons = document.querySelectorAll('button');
	buttons.forEach((button) => (button.disabled = true));
	say(working, false);
	// Empty when the writer changed their mind.
	const problem = await choose();
	if (problem === null) return;
	say(problem, true);
	buttons.forEach((button) => (button.disabled = false));
}

document
	.getElementById('computer')
	?.addEventListener('click', () => choose('Opening your library.', bridge.useComputer));
document
	.getElementById('file')
	?.addEventListener('click', () => choose('Opening the library file.', bridge.openFile));
document.getElementById('server')?.addEventListener('submit', (event) => {
	event.preventDefault();
	void choose('Connecting.', () => bridge.useServer(address.value));
});
