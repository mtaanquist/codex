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
// would not read back as the writer's emphasis.
export function joinRuns(runs: Run[]): string {
	let html = '';
	const open: { tag: Tag; href: string | null }[] = [];
	const close = (depth: number) => {
		while (open.length > depth) html += `</${open.pop()!.tag}>`;
	};
	for (const run of runs) {
		const format = run.kind === 'text' ? (run.text.trim() !== '' ? run : null) : run.format;
		// Text that is only spaces, and markup holding no text, change no formatting.
		if (format) {
			const wanted = (tag: Tag, href: string | null) =>
				tag === 'a'
					? format.href !== null && format.href === href
					: format[tag === 'em' ? 'italic' : 'bold'];
			const keep = open.findIndex((o) => !wanted(o.tag, o.href));
			if (keep !== -1) close(keep);
			for (const tag of TAG_ORDER) {
				if (open.some((o) => o.tag === tag) || !wanted(tag, format.href)) continue;
				html += tag === 'a' ? `<a href="${escapeHtml(format.href!)}">` : `<${tag}>`;
				open.push({ tag, href: tag === 'a' ? format.href : null });
			}
		}
		html += run.kind === 'text' ? escapeHtml(run.text) : run.html;
	}
	close(0);
	return html;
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

// Whether rebuilding a stretch of inline nodes changes anything: it holds
// emphasis, or a line break that a heading would otherwise keep.
function needsRebuild(nodes: Node[], heading: boolean): boolean {
	const formatting = heading ? /^(EM|I|STRONG|B|BR)$/ : /^(EM|I|STRONG|B)$/;
	for (const node of nodes) {
		if (node.nodeType !== ELEMENT_NODE) continue;
		const element = node as Element;
		if (formatting.test(element.tagName)) return true;
		if (element.querySelector(heading ? 'em, i, strong, b, br' : 'em, i, strong, b')) return true;
	}
	return false;
}

function collectRuns(node: Node, format: Format, heading: boolean, runs: Run[]): void {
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
		runs.push(heading ? { kind: 'text', text: ' ', ...format } : { kind: 'html', html: '<br>' });
		return;
	} else if (tag !== 'A' && !TRANSPARENT.has(tag)) {
		const hasText = (element.textContent ?? '').trim() !== '';
		runs.push({ kind: 'html', html: element.outerHTML, format: hasText ? format : undefined });
		return;
	}
	for (let child = element.firstChild; child; child = child.nextSibling) {
		collectRuns(child, inner, heading, runs);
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
		const heading = HEADING.test(element.tagName);
		let stretch: Node[] = [];
		const flush = () => {
			if (stretch.length > 0 && needsRebuild(stretch, heading)) rebuild(element, stretch, heading);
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

function rebuild(parent: Element, nodes: Node[], heading: boolean): void {
	const runs: Run[] = [];
	const none: Format = { bold: false, italic: false, href: null };
	for (const node of nodes) collectRuns(node, none, heading, runs);
	const holder = parent.ownerDocument.createElement('div');
	holder.innerHTML = joinRuns(runs);
	const anchor = nodes[0];
	while (holder.firstChild) parent.insertBefore(holder.firstChild, anchor);
	for (const node of nodes) parent.removeChild(node);
}
