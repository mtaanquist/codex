// Text with every line break as a plain newline, the way the editor reads it:
// CodeMirror treats \r\n and a lone \r as one line break each.
export function toLf(text: string): string {
	return text.replace(/\r\n?/g, '\n');
}

// Whether an editor showing doc shows the stored body, which may still hold
// Windows line breaks the editor reads as plain newlines.
export function showsText(doc: string, body: string): boolean {
	return doc === toLf(body);
}

// Where an offset in `text` lands in toLf(text). An offset between \r and \n
// lands on the newline that replaces them.
export function lfOffset(text: string, offset: number): number {
	let dropped = 0;
	for (let i = 0; i < offset && i < text.length; i++) {
		if (text[i] === '\r' && text[i + 1] === '\n') dropped++;
	}
	return offset - dropped;
}

// Where an offset in toLf(text) lands in text: the inverse of lfOffset. A
// newline that stands for \r\n lands on the \r.
export function storedOffset(text: string, offset: number): number {
	let i = 0;
	let dropped = 0;
	while (i < text.length && i - dropped < offset) {
		if (text[i] === '\r' && text[i + 1] === '\n') dropped++;
		i++;
	}
	return i;
}

// A file's body without the blank lines around it. The first line keeps its
// indent: four leading spaces make a code block. The end is trimmed with a
// loop, since an unanchored-start regex like /[ \t\n]+$/ is quadratic on a
// long whitespace run inside the body.
export function bodyText(body: string): string {
	const text = body.replace(/^(?:[ \t]*\n)+/, '');
	let end = text.length;
	while (end > 0 && ' \t\n'.includes(text[end - 1])) end--;
	return text.slice(0, end);
}
