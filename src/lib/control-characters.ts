// The characters XML 1.0 forbids: control characters other than tab and line
// breaks, lone surrogates and the two noncharacters. Postgres refuses the null
// among them, and one of any makes an EPUB chapter unreadable.
const FORBIDDEN =
	// eslint-disable-next-line no-control-regex
	/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

export function stripControlCharacters(text: string): string {
	return text.replace(FORBIDDEN, '');
}
