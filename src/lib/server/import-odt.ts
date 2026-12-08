// Reads the text of an OpenDocument text file (.odt, as LibreOffice and other
// office suites save it) into HTML, which import-document.ts then converts like
// the HTML of a Word document or EPUB. The file is untrusted, so its XML is read
// by a small reader of our own that expands no entities and follows no
// document type declaration, and that stops at a fixed nesting depth.

export class XmlError extends Error {}
export class XmlTooDeep extends Error {}
// An OpenDocument file that holds a spreadsheet, presentation or drawing.
export class OdtNotText extends Error {}

export type XmlElement = { name: string; attrs: Record<string, string>; children: XmlNode[] };
export type XmlNode = XmlElement | string;

// Far deeper than any document an office suite writes; past this, the
// converter's own recursion would be at risk.
const MAX_XML_DEPTH = 256;
// Each element that declares a namespace copies the ones in scope, so the
// number of declarations is capped to keep that copying small. An office file
// declares a few dozen, on its root element.
const MAX_NAMESPACE_DECLARATIONS = 2000;

// Names are rewritten to these prefixes by namespace, so a file that binds
// other prefixes reads the same.
const NAMESPACES: Record<string, string> = {
	'urn:oasis:names:tc:opendocument:xmlns:office:1.0': 'office',
	'urn:oasis:names:tc:opendocument:xmlns:style:1.0': 'style',
	'urn:oasis:names:tc:opendocument:xmlns:text:1.0': 'text',
	'urn:oasis:names:tc:opendocument:xmlns:table:1.0': 'table',
	'urn:oasis:names:tc:opendocument:xmlns:drawing:1.0': 'draw',
	'urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0': 'fo',
	'urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0': 'svg',
	'urn:oasis:names:tc:opendocument:xmlns:meta:1.0': 'meta',
	'http://www.w3.org/1999/xlink': 'xlink',
	'http://purl.org/dc/elements/1.1/': 'dc',
	'http://www.w3.org/XML/1998/namespace': 'xml'
};

const XML_ENTITIES: Record<string, string> = {
	lt: '<',
	gt: '>',
	amp: '&',
	quot: '"',
	apos: "'"
};

// The five XML entities and character references; anything else is left as
// written.
function decodeXml(text: string): string {
	if (!text.includes('&')) return text;
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
		if (ref[0] !== '#') return Object.hasOwn(XML_ENTITIES, ref) ? XML_ENTITIES[ref] : whole;
		const code =
			ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
		return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
			? '�'
			: String.fromCodePoint(code);
	});
}

type Frame = { element: XmlElement; rawName: string; ns: Map<string, string> };

const WHITESPACE = new Set([' ', '\t', '\n', '\r']);

// Reads well-formed XML into a tree. Linear in the input: every scan moves
// forward with indexOf or a single character step.
export function parseXml(xml: string): XmlElement {
	let root: XmlElement | null = null;
	const stack: Frame[] = [];
	const rootNs = new Map([['xml', 'http://www.w3.org/XML/1998/namespace']]);
	let i = 0;
	if (xml.charCodeAt(0) === 0xfeff) i = 1;
	const n = xml.length;
	let declarations = 0;

	const until = (marker: string, from: number) => {
		const at = xml.indexOf(marker, from);
		if (at === -1) throw new XmlError('Unterminated markup');
		return at;
	};

	while (i < n) {
		const lt = xml.indexOf('<', i);
		const textEnd = lt === -1 ? n : lt;
		if (textEnd > i) {
			const top = stack[stack.length - 1];
			if (top) top.element.children.push(decodeXml(xml.slice(i, textEnd)));
			else if (xml.slice(i, textEnd).trim() !== '') throw new XmlError('Text outside the root');
		}
		if (lt === -1) break;
		i = lt;
		if (xml.startsWith('<?', i)) {
			i = until('?>', i + 2) + 2;
		} else if (xml.startsWith('<!--', i)) {
			i = until('-->', i + 4) + 3;
		} else if (xml.startsWith('<![CDATA[', i)) {
			const end = until(']]>', i + 9);
			const top = stack[stack.length - 1];
			if (!top) throw new XmlError('CDATA outside the root');
			top.element.children.push(xml.slice(i + 9, end));
			i = end + 3;
		} else if (xml.startsWith('<!', i)) {
			// A document type declaration can define entities; an office file
			// never carries one.
			throw new XmlError('Declarations are not read');
		} else if (xml.startsWith('</', i)) {
			const end = until('>', i + 2);
			const name = xml.slice(i + 2, end).trim();
			const top = stack.pop();
			if (!top || top.rawName !== name) throw new XmlError('Mismatched end tag');
			i = end + 1;
		} else {
			i = readStartTag(i + 1);
		}
	}
	if (stack.length > 0 || !root) throw new XmlError('Unclosed element');
	return root;

	function readStartTag(from: number): number {
		let j = from;
		while (j < n && !WHITESPACE.has(xml[j]) && xml[j] !== '>' && xml[j] !== '/') j++;
		const rawName = xml.slice(from, j);
		if (rawName === '' || rawName.includes('<')) throw new XmlError('Bad tag name');
		const rawAttrs: [string, string][] = [];
		let selfClosing = false;
		for (;;) {
			while (j < n && WHITESPACE.has(xml[j])) j++;
			if (j >= n) throw new XmlError('Unterminated tag');
			if (xml[j] === '>') {
				j++;
				break;
			}
			if (xml.startsWith('/>', j)) {
				selfClosing = true;
				j += 2;
				break;
			}
			const nameStart = j;
			while (j < n && !WHITESPACE.has(xml[j]) && !'=<>/'.includes(xml[j])) j++;
			const attrName = xml.slice(nameStart, j);
			while (j < n && WHITESPACE.has(xml[j])) j++;
			if (attrName === '' || xml[j] !== '=') throw new XmlError('Bad attribute');
			j++;
			while (j < n && WHITESPACE.has(xml[j])) j++;
			const quote = xml[j];
			if (quote !== '"' && quote !== "'") throw new XmlError('Unquoted attribute');
			const end = until(quote, j + 1);
			const value = xml.slice(j + 1, end);
			if (value.includes('<')) throw new XmlError('Bad attribute value');
			// An XML parser reads tabs and line breaks in an attribute as spaces.
			rawAttrs.push([attrName, decodeXml(value.replace(/[\t\n\r]/g, ' '))]);
			j = end + 1;
		}

		const parent = stack[stack.length - 1];
		if (!parent && root) throw new XmlError('A second root element');
		let ns = parent ? parent.ns : rootNs;
		for (const [name, value] of rawAttrs) {
			if (name === 'xmlns' || name.startsWith('xmlns:')) {
				if (++declarations > MAX_NAMESPACE_DECLARATIONS) {
					throw new XmlError('Too many namespace declarations');
				}
				if (ns === (parent ? parent.ns : rootNs)) ns = new Map(ns);
				ns.set(name === 'xmlns' ? '' : name.slice(6), value);
			}
		}
		const element: XmlElement = {
			name: qualify(rawName, ns, true),
			attrs: Object.create(null),
			children: []
		};
		for (const [name, value] of rawAttrs) {
			if (name === 'xmlns' || name.startsWith('xmlns:')) continue;
			element.attrs[qualify(name, ns, false)] = value;
		}
		if (parent) parent.element.children.push(element);
		else root = element;
		if (!selfClosing) {
			if (stack.length >= MAX_XML_DEPTH) throw new XmlTooDeep();
			stack.push({ element, rawName, ns });
		}
		return j;
	}
}

// "p:local" with p bound to a known namespace becomes "<known prefix>:local".
// An unprefixed attribute has no namespace and keeps its bare name; an
// unprefixed element takes the default namespace.
function qualify(name: string, ns: Map<string, string>, isElement: boolean): string {
	const colon = name.indexOf(':');
	if (colon === -1 && !isElement) return name;
	const prefix = colon === -1 ? '' : name.slice(0, colon);
	const local = name.slice(colon + 1);
	const uri = ns.get(prefix);
	if (uri === undefined) return colon === -1 ? local : `?${prefix}:${local}`;
	return Object.hasOwn(NAMESPACES, uri) ? `${NAMESPACES[uri]}:${local}` : `{${uri}}${local}`;
}

// --- conversion ---

type Format = { bold: boolean; italic: boolean };
type StyleProps = { bold?: boolean; italic?: boolean; hidden?: boolean };
type StyleDef = StyleProps & { parent: string | null };
// A style with what it inherits filled in.
type Resolved = StyleProps & { divider: boolean };
type ListKind = 'ul' | 'ol';
type ListContext = { listStyle: string | undefined; listLevel: number };

// Elements whose content is not the writer's prose: comments, text deleted
// under tracked changes, generated indexes and contents pages, and the label
// an office suite writes in front of a numbered heading or list item.
const SKIP = new Set([
	'office:annotation',
	'office:annotation-end',
	'text:tracked-changes',
	'text:table-of-content',
	'text:illustration-index',
	'text:table-index',
	'text:object-index',
	'text:user-index',
	'text:alphabetical-index',
	'text:bibliography',
	'text:number',
	'text:sequence-decls',
	'text:variable-decls',
	'text:user-field-decls',
	'text:dde-connection-decls',
	'office:forms',
	'table:table-columns',
	'table:table-column',
	'table:table-column-group',
	'table:table-header-columns',
	'table:covered-table-cell',
	'draw:object',
	'draw:object-ole'
]);

// The name LibreOffice gives its "Horizontal Line" paragraph style.
const DIVIDER_STYLE = 'Horizontal_20_Line';

// The pictures LibreOffice keeps for an embedded formula, chart or other
// object are in a format browsers cannot show.
const OBJECT_REPLACEMENT = /(^|\/)ObjectReplacements\//i;

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

function elementChildren(element: XmlElement): XmlElement[] {
	return element.children.filter((child): child is XmlElement => typeof child !== 'string');
}

function child(element: XmlElement | undefined, name: string): XmlElement | undefined {
	return element ? elementChildren(element).find((c) => c.name === name) : undefined;
}

function fontWeightBold(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	if (value === 'bold') return true;
	const weight = Number(value);
	return Number.isFinite(weight) ? weight >= 600 : false;
}

function fontStyleItalic(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	return value === 'italic' || value === 'oblique';
}

class Styles {
	private styles = new Map<string, StyleDef>();
	private resolved = new Map<string, Resolved>();
	private lists = new Map<string, Map<number, ListKind>>();

	// Later containers win over earlier ones, as content.xml's automatic
	// styles are read after styles.xml.
	add(container: XmlElement | undefined) {
		if (!container) return;
		for (const el of elementChildren(container)) {
			if (el.name === 'style:style') {
				const family = el.attrs['style:family'];
				const name = el.attrs['style:name'];
				if (!family || !name) continue;
				const props = child(el, 'style:text-properties');
				const display = props?.attrs['text:display'];
				this.styles.set(`${family}|${name}`, {
					parent: el.attrs['style:parent-style-name'] ?? null,
					bold: fontWeightBold(props?.attrs['fo:font-weight']),
					italic: fontStyleItalic(props?.attrs['fo:font-style']),
					hidden: display === undefined ? undefined : display === 'none'
				});
			} else if (el.name === 'text:list-style') {
				const name = el.attrs['style:name'];
				if (!name) continue;
				const levels = new Map<number, ListKind>();
				for (const level of elementChildren(el)) {
					const at = Number(level.attrs['text:level']);
					if (!Number.isInteger(at)) continue;
					if (level.name === 'text:list-level-style-number') levels.set(at, 'ol');
					else if (level.name.startsWith('text:list-level-style-')) levels.set(at, 'ul');
				}
				this.lists.set(name, levels);
			}
		}
	}

	// Resolves each style once, walking up only to the nearest style already
	// resolved, so a long chain of styles costs its length once rather than
	// once per use. A loop of parent styles ends where it repeats.
	resolve(family: string, name: string | undefined): Resolved {
		let above: Resolved = { divider: false };
		if (!name) return above;
		const chain: string[] = [];
		const inChain = new Set<string>();
		let current: string | null = name;
		while (current !== null) {
			const key = `${family}|${current}`;
			const known = this.resolved.get(key);
			if (known) {
				above = known;
				break;
			}
			const def = this.styles.get(key);
			if (!def) {
				// A style used but never defined can still be the divider by name.
				above = { divider: current === DIVIDER_STYLE };
				break;
			}
			if (inChain.has(current)) break;
			inChain.add(current);
			chain.push(current);
			current = def.parent;
		}
		for (let k = chain.length - 1; k >= 0; k--) {
			const def = this.styles.get(`${family}|${chain[k]}`)!;
			above = {
				bold: def.bold ?? above.bold,
				italic: def.italic ?? above.italic,
				hidden: def.hidden ?? above.hidden,
				divider: chain[k] === DIVIDER_STYLE || above.divider
			};
			this.resolved.set(`${family}|${chain[k]}`, above);
		}
		return above;
	}

	format(family: string, name: string | undefined, base: Format): Format {
		const style = this.resolve(family, name);
		return { bold: style.bold ?? base.bold, italic: style.italic ?? base.italic };
	}

	// A list's own style may define fewer levels than the list is nested
	// (pandoc gives each nested list a style of its own), so the nearest level
	// it does define applies.
	listKind(name: string | undefined, level: number): ListKind {
		const levels = name ? this.lists.get(name) : undefined;
		if (levels) {
			for (let at = level; at >= 1; at--) {
				const kind = levels.get(at);
				if (kind) return kind;
			}
		}
		return 'ul';
	}
}

type Run =
	| { kind: 'text'; text: string; bold: boolean; italic: boolean; href: string | null }
	| { kind: 'html'; html: string };

type ImageResolver = (path: string) => string | null;

// What one list has open while its items are written.
type ListState = { open: ListKind | null; itemOpen: boolean };

// Whether a list item holds a heading, directly or in a list inside it. Word
// documents number their headings through a list, which LibreOffice keeps.
// Remembered per item, since every level of a nested list asks about the
// items under it.
const heldHeadings = new WeakMap<XmlElement, boolean>();

function holdsHeading(item: XmlElement): boolean {
	let held = heldHeadings.get(item);
	if (held === undefined) {
		held = elementChildren(item).some(
			(c) =>
				c.name === 'text:h' ||
				(c.name === 'text:list' &&
					elementChildren(c).some(
						(i) => (i.name === 'text:list-item' || i.name === 'text:list-header') && holdsHeading(i)
					))
		);
		heldHeadings.set(item, held);
	}
	return held;
}

// A paragraph holding nothing but an empty full-width rectangle: the drawn
// line Word saves for a horizontal rule, as LibreOffice reads it.
function drawnRule(paragraph: XmlElement): boolean {
	const kids = elementChildren(paragraph);
	return (
		kids.length === 1 &&
		kids[0].name === 'draw:rect' &&
		kids[0].attrs['style:rel-width'] === '100%' &&
		textContent(kids[0]) === '' &&
		paragraph.children.every((c) => typeof c !== 'string' || c.trim() === '')
	);
}

// Elements that hold paragraphs of their own wherever they sit, such as the
// text inside a drawn shape.
const BLOCKS = new Set(['text:p', 'text:h', 'text:list', 'table:table', 'text:section']);

// Whether a list item holds nothing but a list nested in it.
function onlyNestedList(item: XmlElement): boolean {
	const kids = elementChildren(item).filter((c) => !SKIP.has(c.name));
	return (
		kids.length > 0 &&
		kids.every((c) => c.name === 'text:list') &&
		item.children.every((c) => typeof c !== 'string' || c.trim() === '')
	);
}

class Converter {
	private notes: string[] = [];
	// Pictures and embedded objects that could not be brought in.
	missedPictures = 0;
	// Plain fields, not parameter properties: the import worker runs this file
	// through Node's type stripping, which does not support them.
	private styles: Styles;
	private resolveImage: ImageResolver;

	constructor(styles: Styles, resolveImage: ImageResolver) {
		this.styles = styles;
		this.resolveImage = resolveImage;
	}

	document(body: XmlElement): string {
		const out: string[] = [];
		this.blocks(body, out, { listStyle: undefined, listLevel: 0 });
		if (this.notes.length > 0) {
			out.push('<ol>', ...this.notes.map((note) => `<li>${note}</li>`), '</ol>');
		}
		return out.join('');
	}

	private blocks(element: XmlElement, out: string[], list: ListContext) {
		for (const node of element.children) {
			if (typeof node === 'string') {
				if (node.trim() !== '') out.push(`<p>${escapeHtml(node)}</p>`);
				continue;
			}
			this.block(node, out, list);
		}
	}

	private block(el: XmlElement, out: string[], list: ListContext) {
		if (SKIP.has(el.name)) return;
		switch (el.name) {
			case 'text:h': {
				const level = Math.min(6, Math.max(1, Number(el.attrs['text:outline-level']) || 1));
				const after: string[] = [];
				const html = this.inline(el, null, after);
				out.push(`<h${level}>${html}</h${level}>`, ...after);
				return;
			}
			case 'text:p': {
				const style = this.styles.resolve('paragraph', el.attrs['text:style-name']);
				if (style.hidden) return;
				if (drawnRule(el)) {
					out.push('<hr>');
					return;
				}
				const after: string[] = [];
				const html = this.inline(
					el,
					{ bold: style.bold ?? false, italic: style.italic ?? false },
					after
				);
				// An empty paragraph in the "Horizontal Line" style is a divider,
				// which manuscripts use as a scene break, as is a drawn line.
				out.push(style.divider && html === '' ? '<hr>' : `<p>${html}</p>`, ...after);
				return;
			}
			case 'text:list': {
				const state: ListState = { open: null, itemOpen: false };
				this.listItems(el, out, this.nested(el, list), state);
				this.closeList(out, state);
				return;
			}
			case 'table:table': {
				out.push('<table>');
				this.tableRows(el, out);
				out.push('</table>');
				return;
			}
			case 'draw:frame':
			case 'draw:a': {
				// A frame anchored to the page rather than to a paragraph.
				const after: string[] = [];
				const html = this.inline({ ...el, children: [el] }, null, after);
				if (html.trim() !== '') out.push(`<p>${html}</p>`);
				out.push(...after);
				return;
			}
			default:
				this.blocks(el, out, list);
		}
	}

	private nested(list: XmlElement, outer: ListContext): ListContext {
		return {
			listStyle: list.attrs['text:style-name'] ?? outer.listStyle,
			listLevel: outer.listLevel + 1
		};
	}

	private closeList(out: string[], state: ListState) {
		if (state.itemOpen) out.push('</li>');
		if (state.open) out.push(`</${state.open}>`);
		state.itemOpen = false;
		state.open = null;
	}

	// Writes a list's items into the list `state` has open. A numbered
	// heading comes out of the list, so it still reads as a heading. An item
	// holding only a nested list continues the item before it, as it shows on
	// the page; with no item before it, its items join this list.
	private listItems(el: XmlElement, out: string[], list: ListContext, state: ListState) {
		for (const item of elementChildren(el)) {
			if (item.name !== 'text:list-item' && item.name !== 'text:list-header') continue;
			if (holdsHeading(item)) {
				this.closeList(out, state);
				this.blocks(item, out, list);
				continue;
			}
			if (onlyNestedList(item)) {
				for (const inner of elementChildren(item)) {
					if (inner.name !== 'text:list') continue;
					if (state.itemOpen) this.block(inner, out, list);
					else this.listItems(inner, out, this.nested(inner, list), state);
				}
				continue;
			}
			if (!state.open) {
				state.open = this.styles.listKind(list.listStyle, list.listLevel);
				out.push(`<${state.open}>`);
			}
			if (state.itemOpen) out.push('</li>');
			out.push('<li>');
			state.itemOpen = true;
			this.blocks(item, out, list);
		}
	}

	private tableRows(el: XmlElement, out: string[]) {
		for (const node of elementChildren(el)) {
			if (SKIP.has(node.name)) continue;
			if (node.name === 'table:table-row') {
				out.push('<tr>');
				for (const cell of elementChildren(node)) {
					if (cell.name !== 'table:table-cell') continue;
					out.push('<td>');
					this.blocks(cell, out, { listStyle: undefined, listLevel: 0 });
					out.push('</td>');
				}
				out.push('</tr>');
			} else {
				// Header rows, row groups and the like hold rows.
				this.tableRows(node, out);
			}
		}
	}

	// A paragraph's content as HTML. Blocks found inside (a text box) go to
	// `after`, to follow the paragraph. A null base marks a heading: it starts
	// plain, and a line break in it becomes a space, so it stays one line.
	private inline(el: XmlElement, base: Format | null, after: string[]): string {
		const runs: Run[] = [];
		const heading = base === null;
		const text = (value: string, format: Format, href: string | null) =>
			runs.push({ kind: 'text', text: value, ...format, href });
		const walk = (node: XmlNode, format: Format, href: string | null) => {
			if (typeof node === 'string') {
				text(node, format, href);
				return;
			}
			if (SKIP.has(node.name)) return;
			// Paragraphs inside a paragraph (in a shape or caption) follow it.
			if (BLOCKS.has(node.name)) {
				this.block(node, after, { listStyle: undefined, listLevel: 0 });
				return;
			}
			switch (node.name) {
				case 'text:span': {
					const style = this.styles.resolve('text', node.attrs['text:style-name']);
					if (style.hidden) return;
					const next = {
						bold: style.bold ?? format.bold,
						italic: style.italic ?? format.italic
					};
					for (const c of node.children) walk(c, next, href);
					return;
				}
				case 'text:a': {
					const target = node.attrs['xlink:href'] ?? '';
					const next = /^(https?:|mailto:)/i.test(target) ? target : href;
					for (const c of node.children) walk(c, format, next);
					return;
				}
				case 'text:s':
				case 'text:tab':
					text(' ', format, href);
					return;
				case 'text:line-break':
					if (heading) text(' ', format, href);
					else runs.push({ kind: 'html', html: '<br>' });
					return;
				case 'text:ruby-text':
					// The reading aid printed above the base text, kept beside it.
					text(' (', format, href);
					for (const c of node.children) walk(c, format, href);
					text(')', format, href);
					return;
				case 'text:note': {
					const body = child(node, 'text:note-body');
					const noteHtml: string[] = [];
					if (body) this.blocks(body, noteHtml, { listStyle: undefined, listLevel: 0 });
					this.notes.push(noteHtml.join(''));
					runs.push({ kind: 'html', html: `<sup>[${this.notes.length}]</sup>` });
					return;
				}
				case 'draw:frame': {
					const image = this.image(node);
					if (image) runs.push({ kind: 'html', html: image });
					for (const box of elementChildren(node)) {
						if (box.name === 'draw:text-box') {
							this.blocks(box, after, { listStyle: undefined, listLevel: 0 });
						}
					}
					return;
				}
				default:
					for (const c of node.children) walk(c, format, href);
			}
		};
		const start = base ?? { bold: false, italic: false };
		for (const c of el.children) walk(c, start, null);
		return joinRuns(runs);
	}

	private image(frame: XmlElement): string | null {
		const kids = elementChildren(frame);
		const alt = textContent(child(frame, 'svg:title')) || textContent(child(frame, 'svg:desc'));
		// A frame can hold the same picture in several formats; a bitmap is
		// preferred over a vector copy.
		const candidates = kids
			.filter((c) => c.name === 'draw:image' && c.attrs['xlink:href'])
			.map((c) => c.attrs['xlink:href'])
			.filter((href) => !OBJECT_REPLACEMENT.test(href))
			.sort((a, b) => Number(/\.svgz?$/i.test(a)) - Number(/\.svgz?$/i.test(b)));
		for (const href of candidates) {
			const src = this.resolveImage(href);
			if (src) return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}">`;
		}
		const hasPicture = kids.some(
			(c) => c.name === 'draw:image' || c.name === 'draw:object' || c.name === 'draw:object-ole'
		);
		if (hasPicture) this.missedPictures++;
		return null;
	}
}

function textContent(el: XmlElement | undefined): string {
	if (!el) return '';
	let text = '';
	const pending: XmlNode[] = [el];
	while (pending.length > 0) {
		const node = pending.pop()!;
		if (typeof node === 'string') text += node;
		else for (let k = node.children.length - 1; k >= 0; k--) pending.push(node.children[k]);
	}
	return text.replace(/\s+/g, ' ').trim();
}

type Tag = 'a' | 'em' | 'strong';
const TAG_ORDER: Tag[] = ['a', 'em', 'strong'];

// Joins runs into HTML. Office suites split text into many spans that look
// the same, so the formatting is followed as a set of open tags rather than
// wrapped run by run: a tag stays open while the text keeps it, and bold
// inside italic nests inside the italic. "*a**b*" or "*She* ***never****.*"
// would not read back as the writer's emphasis.
function joinRuns(runs: Run[]): string {
	let html = '';
	const open: { tag: Tag; href: string | null }[] = [];
	const close = (depth: number) => {
		while (open.length > depth) html += `</${open.pop()!.tag}>`;
	};
	for (const run of runs) {
		if (run.kind === 'html') {
			html += run.html;
			continue;
		}
		// Text that is only spaces changes no formatting.
		if (run.text.trim() !== '') {
			const wanted = (tag: Tag, href: string | null) =>
				tag === 'a'
					? run.href !== null && run.href === href
					: run[tag === 'em' ? 'italic' : 'bold'];
			const keep = open.findIndex((o) => !wanted(o.tag, o.href));
			if (keep !== -1) close(keep);
			for (const tag of TAG_ORDER) {
				if (open.some((o) => o.tag === tag) || !wanted(tag, run.href)) continue;
				html += tag === 'a' ? `<a href="${escapeHtml(run.href!)}">` : `<${tag}>`;
				open.push({ tag, href: tag === 'a' ? run.href : null });
			}
		}
		html += escapeHtml(run.text);
	}
	close(0);
	return html;
}

// The body of an OpenDocument text file as HTML, with the number of pictures
// and embedded objects it could not bring in. styles.xml, when present, holds
// the named styles that automatic styles in content.xml build on.
export function odtToHtml(
	contentXml: string,
	stylesXml: string | null,
	resolveImage: ImageResolver
): { html: string; missedPictures: number } {
	const content = parseXml(contentXml);
	const body = child(content, 'office:body');
	if (content.name !== 'office:document-content' || !body) {
		throw new XmlError('Not an OpenDocument file');
	}
	const text = child(body, 'office:text');
	if (!text) throw new OdtNotText();
	const styles = new Styles();
	if (stylesXml !== null) {
		const named = parseXml(stylesXml);
		styles.add(child(named, 'office:styles'));
		styles.add(child(named, 'office:automatic-styles'));
	}
	styles.add(child(content, 'office:automatic-styles'));
	const converter = new Converter(styles, resolveImage);
	const html = converter.document(text);
	return { html, missedPictures: converter.missedPictures };
}

// Title and author from meta.xml.
export function odtMetadata(metaXml: string): { title: string | null; author: string | null } {
	const meta = child(parseXml(metaXml), 'office:meta');
	const value = (name: string) => textContent(child(meta, name)) || null;
	return { title: value('dc:title'), author: value('dc:creator') ?? value('meta:initial-creator') };
}
