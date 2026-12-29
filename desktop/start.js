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
/** @type {Element | null} */
let focused = null;
/** Only the spinner and what it is for, or the choices. @param {boolean} busy */
function wait(busy) {
	/** @type {NodeListOf<HTMLElement>} */
	const parts = document.querySelectorAll('h1, section, nav');
	if (busy) focused = document.activeElement;
	parts.forEach((part) => (part.hidden = busy));
	document.body.classList.toggle('busy', busy);
	// Hiding what had the focus dropped it.
	if (!busy && focused instanceof HTMLElement) focused.focus();
}
// Set when the writer came here from their library, which they can go back to.
const now = params.get('now');
if (now) {
	const title = /** @type {HTMLElement} */ (document.querySelector('h1'));
	title.textContent = 'Where should your library be stored?';
	/** @type {HTMLElement} */ (document.getElementById('back')).hidden = false;
	if (now === 'computer') document.getElementById('on-computer')?.remove();
	else {
		const current = /** @type {HTMLElement} */ (document.getElementById('current'));
		current.textContent = `You are on ${now} now. You can go to another one.`;
		current.hidden = false;
	}
}
if (params.has('opening')) {
	wait(true);
	say('Opening your library.', false);
}

/** @param {string} working @param {() => Promise<string | null>} choose */
async function choose(working, choose) {
	wait(true);
	say(working, false);
	// Empty when the writer changed their mind.
	const problem = await choose();
	if (problem === null) return;
	say(problem, true);
	wait(false);
}

document
	.getElementById('back')
	?.addEventListener('click', () => choose('Opening your library.', bridge.goBack));
document
	.getElementById('computer')
	?.addEventListener('click', () => choose('Setting up your library.', bridge.useComputer));
document
	.getElementById('file')
	?.addEventListener('click', () => choose('Opening the library file.', bridge.openFile));
document.getElementById('server')?.addEventListener('submit', (event) => {
	event.preventDefault();
	void choose('Connecting.', () => bridge.useServer(address.value));
});
