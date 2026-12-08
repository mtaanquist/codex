// Reads the text of an OpenDocument text file (.odt, as LibreOffice and other
// office suites save it) into HTML, which import-document.ts then converts like
// the HTML of a Word document or EPUB. The file is untrusted, so its XML is read
// by a small reader of our own that expands no entities and follows no
// document type declaration, and that stops at a fixed nesting depth.

export class XmlError extends Error {}
export class XmlTooDeep extends Error {}

export type XmlElement = { name: string; attrs: Record<string, string>; children: XmlNode[] };
export type XmlNode = XmlElement | string;

// Far deeper than any document an office suite writes; past this, the
// converter's own recursion would be at risk.
const MAX_XML_DEPTH = 256;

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
		if (ref[0] !== '#') return XML_ENTITIES[ref] ?? whole;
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
	const known = NAMESPACES[uri];
	return known ? `${known}:${local}` : `{${uri}}${local}`;
}

// --- conversion ---

type Format = { bold: boolean; italic: boolean };
type StyleDef = { parent: string | null; bold?: boolean; italic?: boolean };
type ListKind = 'ul' | 'ol';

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
				this.styles.set(`${family}|${name}`, {
					parent: el.attrs['style:parent-style-name'] ?? null,
					bold: fontWeightBold(props?.attrs['fo:font-weight']),
					italic: fontStyleItalic(props?.attrs['fo:font-style'])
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

	format(family: string, name: string | undefined, base: Format): Format {
		let bold: boolean | undefined;
		let italic: boolean | undefined;
		const seen = new Set<string>();
		let current = name;
		while (current && !seen.has(current) && (bold === undefined || italic === undefined)) {
			seen.add(current);
			const def = this.styles.get(`${family}|${current}`);
			if (!def) break;
			bold ??= def.bold;
			italic ??= def.italic;
			current = def.parent ?? undefined;
		}
		return { bold: bold ?? base.bold, italic: italic ?? base.italic };
	}

	// Whether the style or one it builds on has this name.
	inherits(family: string, name: string | undefined, ancestor: string): boolean {
		const seen = new Set<string>();
		let current = name;
		while (current && !seen.has(current)) {
			if (current === ancestor) return true;
			seen.add(current);
			current = this.styles.get(`${family}|${current}`)?.parent ?? undefined;
		}
		return false;
	}

	listKind(name: string | undefined, level: number): ListKind {
		return (name && this.lists.get(name)?.get(level)) || 'ul';
	}
}

type Run =
	| { kind: 'text'; text: string; bold: boolean; italic: boolean; href: string | null }
	| { kind: 'html'; html: string };

type ImageResolver = (path: string) => string | null;

class Converter {
	private notes: string[] = [];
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

	private blocks(
		element: XmlElement,
		out: string[],
		list: { listStyle: string | undefined; listLevel: number }
	) {
		for (const node of element.children) {
			if (typeof node === 'string') {
				if (node.trim() !== '') out.push(`<p>${escapeHtml(node)}</p>`);
				continue;
			}
			this.block(node, out, list);
		}
	}

	private block(
		el: XmlElement,
		out: string[],
		list: { listStyle: string | undefined; listLevel: number }
	) {
		if (SKIP.has(el.name)) return;
		switch (el.name) {
			case 'text:h': {
				const level = Math.min(6, Math.max(1, Number(el.attrs['text:outline-level']) || 1));
				const after: string[] = [];
				// Formatting is left off headings, so their text reads as a title.
				const html = this.inline(el, null, after);
				out.push(`<h${level}>${html}</h${level}>`, ...after);
				return;
			}
			case 'text:p': {
				const after: string[] = [];
				const base = this.styles.format('paragraph', el.attrs['text:style-name'], {
					bold: false,
					italic: false
				});
				const html = this.inline(el, base, after);
				// An empty paragraph in the "Horizontal Line" style is a drawn
				// divider, which manuscripts use as a scene break.
				const divider =
					html === '' &&
					this.styles.inherits('paragraph', el.attrs['text:style-name'], 'Horizontal_20_Line');
				out.push(divider ? '<hr>' : `<p>${html}</p>`, ...after);
				return;
			}
			case 'text:list': {
				const listStyle = el.attrs['text:style-name'] ?? list.listStyle;
				const level = list.listLevel + 1;
				const tag = this.styles.listKind(listStyle, level);
				out.push(`<${tag}>`);
				for (const item of elementChildren(el)) {
					if (item.name !== 'text:list-item' && item.name !== 'text:list-header') continue;
					out.push('<li>');
					this.blocks(item, out, { listStyle, listLevel: level });
					out.push('</li>');
				}
				out.push(`</${tag}>`);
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

	// A paragraph's content as HTML. Runs that share formatting are joined
	// before wrapping, since office suites split text into many spans that
	// look the same, and "*a**b*" would not read back as one emphasis. Blocks
	// found inside (a text box) go to `after`, to follow the paragraph.
	// A null base leaves bold and italic off.
	private inline(el: XmlElement, base: Format | null, after: string[]): string {
		const runs: Run[] = [];
		const plain = base === null;
		const walk = (node: XmlNode, format: Format, href: string | null) => {
			if (typeof node === 'string') {
				runs.push({ kind: 'text', text: node, ...format, href });
				return;
			}
			if (SKIP.has(node.name)) return;
			switch (node.name) {
				case 'text:span': {
					const next = plain
						? format
						: this.styles.format('text', node.attrs['text:style-name'], format);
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
					runs.push({ kind: 'text', text: ' ', ...format, href });
					return;
				case 'text:line-break':
					runs.push({ kind: 'html', html: '<br>' });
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
		const alt = textContent(child(frame, 'svg:title')) || textContent(child(frame, 'svg:desc'));
		// A frame can hold the same picture in several formats; the first
		// bitmap is preferred over a vector copy.
		const candidates = elementChildren(frame)
			.filter((c) => c.name === 'draw:image' && c.attrs['xlink:href'])
			.map((c) => c.attrs['xlink:href'])
			.sort((a, b) => Number(/\.svgz?$/i.test(a)) - Number(/\.svgz?$/i.test(b)));
		for (const href of candidates) {
			const src = this.resolveImage(href);
			if (src) return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}">`;
		}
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

function joinRuns(runs: Run[]): string {
	let html = '';
	let k = 0;
	while (k < runs.length) {
		const run = runs[k];
		if (run.kind === 'html') {
			html += run.html;
			k++;
			continue;
		}
		let text = run.text;
		k++;
		for (;;) {
			const next = runs[k];
			if (
				next?.kind !== 'text' ||
				next.bold !== run.bold ||
				next.italic !== run.italic ||
				next.href !== run.href
			)
				break;
			text += next.text;
			k++;
		}
		let piece = escapeHtml(text);
		if (text.trim() !== '') {
			if (run.italic) piece = `<em>${piece}</em>`;
			if (run.bold) piece = `<strong>${piece}</strong>`;
			if (run.href) piece = `<a href="${escapeHtml(run.href)}">${piece}</a>`;
		}
		html += piece;
	}
	return html;
}

// The body of an OpenDocument text file as HTML. styles.xml, when present,
// holds the named styles that automatic styles in content.xml build on.
export function odtToHtml(
	contentXml: string,
	stylesXml: string | null,
	resolveImage: ImageResolver
): string {
	const content = parseXml(contentXml);
	const text = child(child(content, 'office:body'), 'office:text');
	if (content.name !== 'office:document-content' || !text) {
		throw new XmlError('Not an OpenDocument text');
	}
	const styles = new Styles();
	if (stylesXml !== null) {
		const named = parseXml(stylesXml);
		styles.add(child(named, 'office:styles'));
		styles.add(child(named, 'office:automatic-styles'));
	}
	styles.add(child(content, 'office:automatic-styles'));
	return new Converter(styles, resolveImage).document(text);
}

// Title and author from meta.xml.
export function odtMetadata(metaXml: string): { title: string | null; author: string | null } {
	const meta = child(parseXml(metaXml), 'office:meta');
	const value = (name: string) => textContent(child(meta, name)) || null;
	return { title: value('dc:title'), author: value('dc:creator') ?? value('meta:initial-creator') };
}
