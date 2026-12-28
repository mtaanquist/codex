/**
 * The origin of the address a writer typed, or null when it is not one. Without
 * http:// in front it means https://.
 * @param {string} typed
 */
export function serverOrigin(typed) {
	const text = typed.trim();
	const address = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
	if (!URL.canParse(address)) return null;
	const { protocol, origin } = new URL(address);
	return protocol === 'https:' || protocol === 'http:' ? origin : null;
}
