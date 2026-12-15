// Inline formatting shared by the document importers: runs of text joined
// into HTML whose bold and italic nest, so Turndown writes them back as the
// writer's emphasis.

export type Format = { bold: boolean; italic: boolean; href: string | null };

// An html run with a format carries text (a footnote mark, say), so the
// formatting around it opens for it as it would for text.
export type Run =
	({ kind: 'text'; text: string } & Format) | { kind: 'html'; html: string; format?: Format };

export function escapeHtml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

type Tag = 'a' | 'em' | 'strong';
const TAG_ORDER: Tag[] = ['a', 'em', 'strong'];

// Joins runs into HTML. Office suites split text into many spans that look
// the same, so the formatting is followed as a set of open tags rather than
// wrapped run by run: a tag stays open while the text keeps it, and bold
// inside italic nests inside the italic. "*a**b*" or "*She* ***never****.*"
// would not read back as the writer's emphasis. Runs that change no
// formatting (spaces, a line break, a picture) wait for the next run that
// does, so they land outside any tag that closes there: "*a  \n*b" would show
// its asterisks.
export function joinRuns(runs: Run[]): string {
	let html = '';
	let held = '';
	const open: { tag: Tag; href: string | null }[] = [];
	const close = (depth: number) => {
		while (open.length > depth) html += `</${open.pop()!.tag}>`;
	};
	for (const run of runs) {
		const format = run.kind === 'text' ? (run.text.trim() !== '' ? run : null) : run.format;
		const content = run.kind === 'text' ? escapeHtml(run.text) : run.html;
		if (!format) {
			held += content;
			continue;
		}
		const wanted = (tag: Tag, href: string | null) =>
			tag === 'a'
				? format.href !== null && format.href === href
				: format[tag === 'em' ? 'italic' : 'bold'];
		const keep = open.findIndex((o) => !wanted(o.tag, o.href));
		if (keep !== -1) close(keep);
		html += held;
		held = '';
		for (const tag of TAG_ORDER) {
			if (open.some((o) => o.tag === tag) || !wanted(tag, format.href)) continue;
			html += tag === 'a' ? `<a href="${escapeHtml(format.href!)}">` : `<${tag}>`;
			open.push({ tag, href: tag === 'a' ? format.href : null });
		}
		html += content;
	}
	close(0);
	return html + held;
}

const BLOCK = new Set([
	'ADDRESS',
	'ARTICLE',
	'ASIDE',
	'BLOCKQUOTE',
	'BODY',
	'CAPTION',
	'DD',
	'DETAILS',
	'DIV',
	'DL',
	'DT',
	'FIGCAPTION',
	'FIGURE',
	'FOOTER',
	'FORM',
	'H1',
	'H2',
	'H3',
	'H4',
	'H5',
	'H6',
	'HEADER',
	'HR',
	'LI',
	'MAIN',
	'NAV',
	'OL',
	'P',
	'PRE',
	'SECTION',
	'SUMMARY',
	'TABLE',
	'TBODY',
	'TD',
	'TFOOT',
	'TH',
	'THEAD',
	'TR',
	'UL'
]);
const HEADING = /^H[1-6]$/;
// Elements that only style their text, read through as if absent.
const TRANSPARENT = new Set(['SPAN', 'FONT', 'U', 'INS', 'SMALL', 'BIG', 'MARK']);

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;

function isBlockless(node: Node): boolean {
	if (node.nodeType !== ELEMENT_NODE) return true;
	const element = node as Element;
	if (BLOCK.has(element.tagName)) return false;
	for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
		if (!isBlockless(child)) return false;
	}
	return true;
}

// The kinds of emphasis an element applies, itself or inside it.
function emphasisKinds(element: Element): Set<string> {
	const kinds = new Set<string>();
	const add = (el: Element) => {
		if (/^(EM|I)$/.test(el.tagName)) kinds.add('italic');
		else if (/^(STRONG|B)$/.test(el.tagName)) kinds.add('bold');
	};
	add(element);
	for (const inner of Array.from(element.querySelectorAll('em, i, strong, b'))) add(inner);
	return kinds;
}

// Whether a stretch of inline nodes holds one kind of emphasis split across
// neighbouring elements, as runs wrapped one by one are. Markup that already
// nests is left as it is.
function needsRebuild(nodes: Node[]): boolean {
	let previous = new Set<string>();
	for (const node of nodes) {
		if (node.nodeType === TEXT_NODE) {
			if ((node.nodeValue ?? '').trim() !== '') previous = new Set();
			continue;
		}
		if (node.nodeType !== ELEMENT_NODE) continue;
		const kinds = emphasisKinds(node as Element);
		for (const kind of kinds) if (previous.has(kind)) return true;
		previous = kinds;
	}
	return false;
}

function collectRuns(node: Node, format: Format, runs: Run[]): void {
	if (node.nodeType === TEXT_NODE) {
		runs.push({ kind: 'text', text: node.nodeValue ?? '', ...format });
		return;
	}
	if (node.nodeType !== ELEMENT_NODE) return;
	const element = node as Element;
	const tag = element.tagName;
	let inner = format;
	if (tag === 'EM' || tag === 'I') inner = { ...format, italic: true };
	else if (tag === 'STRONG' || tag === 'B') inner = { ...format, bold: true };
	else if (tag === 'A' && element.getAttribute('href') !== null) {
		inner = { ...format, href: element.getAttribute('href') };
	} else if (tag === 'BR') {
		runs.push({ kind: 'html', html: '<br>' });
		return;
	} else if (tag !== 'A' && !TRANSPARENT.has(tag)) {
		// Markup holding text, or a picture inside a link, keeps the formatting
		// around it.
		const formatted = (element.textContent ?? '').trim() !== '' || format.href !== null;
		runs.push({ kind: 'html', html: element.outerHTML, format: formatted ? format : undefined });
		return;
	}
	for (let child = element.firstChild; child; child = child.nextSibling) {
		collectRuns(child, inner, runs);
	}
}

// Rewrites the inline formatting under root so it nests the way joinRuns
// writes it. Word (through mammoth) and many EPUBs wrap each run on its own,
// so bold inside italic comes out as sibling <em> and <strong> elements, which
// Turndown turns into stray asterisks. A line break in a heading becomes a
// space, or the heading would no longer read as one.
export function nestInlineFormatting(root: Element): void {
	const pending: Element[] = [root];
	while (pending.length > 0) {
		const element = pending.pop()!;
		if (HEADING.test(element.tagName)) {
			for (const br of Array.from(element.querySelectorAll('br'))) {
				br.parentNode!.replaceChild(element.ownerDocument.createTextNode(' '), br);
			}
		}
		let stretch: Node[] = [];
		const flush = () => {
			if (needsRebuild(stretch)) rebuild(element, stretch);
			stretch = [];
		};
		for (let child = element.firstChild; child; child = child.nextSibling) {
			if (isBlockless(child)) {
				stretch.push(child);
			} else {
				flush();
				pending.push(child as Element);
			}
		}
		flush();
	}
}

function rebuild(parent: Element, nodes: Node[]): void {
	const runs: Run[] = [];
	const none: Format = { bold: false, italic: false, href: null };
	for (const node of nodes) collectRuns(node, none, runs);
	const holder = parent.ownerDocument.createElement('div');
	holder.innerHTML = joinRuns(runs);
	const anchor = nodes[0];
	while (holder.firstChild) parent.insertBefore(holder.firstChild, anchor);
	for (const node of nodes) parent.removeChild(node);
}
