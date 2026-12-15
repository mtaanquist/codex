import { describe, it, expect } from 'vitest';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { decodeXml, odtToHtml as convert, parseXml, XmlError, XmlTooDeep } from './import-odt';
import { parseDocument, parseDocumentInWorker } from './import-document';

const odtToHtml = (...args: Parameters<typeof convert>) => convert(...args).html;

const PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
	'base64'
);

const NS = [
	'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"',
	'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"',
	'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"',
	'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"',
	'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"',
	'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"',
	'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"',
	'xmlns:xlink="http://www.w3.org/1999/xlink"',
	'xmlns:dc="http://purl.org/dc/elements/1.1/"',
	'xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0"'
].join(' ');

function content(body: string, automaticStyles = ''): string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content ${NS} office:version="1.3"><office:automatic-styles>${automaticStyles}</office:automatic-styles><office:body><office:text>${body}</office:text></office:body></office:document-content>`;
}

function buildOdt(
	body: string,
	opts: {
		automaticStyles?: string;
		styles?: string;
		title?: string;
		author?: string;
		extra?: Record<string, string | Uint8Array>;
	} = {}
): Uint8Array {
	const files: Record<string, string | Uint8Array> = {
		mimetype: 'application/vnd.oasis.opendocument.text',
		'META-INF/manifest.xml': `<?xml version="1.0"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/></manifest:manifest>`,
		'content.xml': content(body, opts.automaticStyles),
		'meta.xml': `<?xml version="1.0"?><office:document-meta ${NS}><office:meta>${
			opts.title ? `<dc:title>${opts.title}</dc:title>` : ''
		}${opts.author ? `<meta:initial-creator>${opts.author}</meta:initial-creator>` : ''}</office:meta></office:document-meta>`,
		...opts.extra
	};
	if (opts.styles) {
		files['styles.xml'] =
			`<?xml version="1.0"?><office:document-styles ${NS}><office:styles>${opts.styles}</office:styles></office:document-styles>`;
	}
	const entries: Zippable = {};
	for (const [path, data] of Object.entries(files)) {
		entries[path] = typeof data === 'string' ? strToU8(data) : data;
	}
	return zipSync(entries);
}

const p = (text: string, style?: string) =>
	`<text:p${style ? ` text:style-name="${style}"` : ''}>${text}</text:p>`;
const h = (text: string, level = 1) => `<text:h text:outline-level="${level}">${text}</text:h>`;

function bodyOf(plan: Awaited<ReturnType<typeof parseDocument>>): string {
	return plan.chapters
		.flatMap((c) => c.scenes)
		.map((s) => s.bodyMd)
		.join('\n\n');
}

describe('decodeXml', () => {
	it('decodes character references and reads impossible code points as U+FFFD', () => {
		expect(decodeXml('&#x41;&#66;&#x1F600;')).toBe('AB\u{1F600}');
		expect(decodeXml('&#x110000;&#xD800;&#57343;&#0;&#99999999999999999999;')).toBe(
			'\ufffd'.repeat(5)
		);
	});

	it('decodes only the named entities it is given, once', () => {
		expect(decodeXml('&lt;&amp;lt;&nbsp;')).toBe('<&lt;&nbsp;');
		expect(decodeXml('&nbsp;&lt;', { nbsp: ' ' })).toBe(' &lt;');
	});
});

describe('parseXml', () => {
	it('reads elements, attributes, text, CDATA and the XML entities', () => {
		const root = parseXml(
			`<?xml version="1.0"?><!-- note --><a x='1 &amp; 2'>one &lt;b&gt; &#65;&#x42;<![CDATA[<raw>]]><b/></a>`
		);
		expect(root.name).toBe('a');
		expect(root.attrs.x).toBe('1 & 2');
		expect(root.children).toEqual(['one <b> AB', '<raw>', { name: 'b', attrs: {}, children: [] }]);
	});

	it('leaves unknown entities as written and expands nothing', () => {
		expect(parseXml('<a>&nbsp;&bomb;&constructor;&toString;</a>').children).toEqual([
			'&nbsp;&bomb;&constructor;&toString;'
		]);
	});

	it('refuses a document type declaration, so no entity can be defined', () => {
		expect(() =>
			parseXml('<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>')
		).toThrow(XmlError);
	});

	it('names elements by namespace, whatever prefix the file binds', () => {
		const root = parseXml(
			'<w:p xmlns:w="urn:oasis:names:tc:opendocument:xmlns:text:1.0" w:style-name="S"><span xmlns="urn:oasis:names:tc:opendocument:xmlns:text:1.0">x</span></w:p>'
		);
		expect(root.name).toBe('text:p');
		expect(root.attrs['text:style-name']).toBe('S');
		expect((root.children[0] as { name: string }).name).toBe('text:span');
	});

	it('refuses malformed markup', () => {
		for (const xml of ['<a><b></a>', '<a', '<a x=1></a>', '<a></a><b></b>', 'text', '<a>']) {
			expect(() => parseXml(xml), xml).toThrow(XmlError);
		}
	});

	it('refuses nesting deeper than the limit', () => {
		expect(() => parseXml('<a>'.repeat(300) + '</a>'.repeat(300))).toThrow(XmlTooDeep);
		expect(() => parseXml('<a>'.repeat(200) + '</a>'.repeat(200))).not.toThrow();
	});

	it('reads junk in linear time', () => {
		const started = Date.now();
		expect(() => parseXml('<a>' + '<b x="'.repeat(200_000))).toThrow(XmlError);
		expect(() => parseXml('<a ' + ' '.repeat(500_000))).toThrow(XmlError);
		expect(Date.now() - started).toBeLessThan(2000);
	});
});

describe('odtToHtml', () => {
	const none = () => null;

	it('joins spans that look the same before adding emphasis', () => {
		const html = odtToHtml(
			content(
				p(
					'Plain <text:span text:style-name="T1">ita</text:span><text:span text:style-name="T2">lic</text:span> and <text:span text:style-name="T3">bold</text:span>.'
				),
				`<style:style style:name="T1" style:family="text"><style:text-properties fo:font-style="italic"/></style:style>
				<style:style style:name="T2" style:family="text"><style:text-properties fo:font-style="italic"/></style:style>
				<style:style style:name="T3" style:family="text"><style:text-properties fo:font-weight="700"/></style:style>`
			),
			null,
			none
		);
		expect(html).toBe('<p>Plain <em>italic</em> and <strong>bold</strong>.</p>');
	});

	it('reads formatting from named styles in styles.xml and from paragraph styles', () => {
		const html = odtToHtml(
			content(
				p('Quoted <text:span text:style-name="T1">emphasis</text:span>', 'P1'),
				`<style:style style:name="P1" style:family="paragraph" style:parent-style-name="Quote"/>
				<style:style style:name="T1" style:family="text" style:parent-style-name="Strong"/>`
			),
			`<office:document-styles ${NS}><office:styles>
				<style:style style:name="Quote" style:family="paragraph"><style:text-properties fo:font-style="italic"/></style:style>
				<style:style style:name="Strong" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>
			</office:styles></office:document-styles>`,
			none
		);
		expect(html).toBe('<p><em>Quoted <strong>emphasis</strong></em></p>');
	});

	it('survives a loop of parent styles', () => {
		const html = odtToHtml(
			content(
				p('<text:span text:style-name="A">x</text:span>'),
				`<style:style style:name="A" style:family="text" style:parent-style-name="B"/>
				<style:style style:name="B" style:family="text" style:parent-style-name="A"/>`
			),
			null,
			none
		);
		expect(html).toBe('<p>x</p>');
	});

	it('leaves out comments, deleted text, contents pages and heading numbers', () => {
		const html = odtToHtml(
			content(
				`<text:tracked-changes><text:changed-region><text:deletion>${p('Deleted words')}</text:deletion></text:changed-region></text:tracked-changes>` +
					`<text:table-of-content><text:index-body>${p('Chapter 1 ..... 3')}</text:index-body></text:table-of-content>` +
					`<text:h text:outline-level="2"><text:number>1.</text:number>Arrival</text:h>` +
					p(
						'Kept<office:annotation><dc:creator>Ed</dc:creator>' +
							p('A comment') +
							'</office:annotation> text.'
					)
			),
			null,
			none
		);
		expect(html).toBe('<h2>Arrival</h2><p>Kept text.</p>');
	});

	it('keeps footnotes, lists, tables, line breaks, links and text boxes', () => {
		const html = odtToHtml(
			content(
				p(
					'See<text:note text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body>' +
						p('A note.') +
						'</text:note-body></text:note> <text:a xlink:href="https://example.com/">this</text:a> and <text:a xlink:href="javascript:alert(1)">that</text:a>.<text:line-break/>Next line.'
				) +
					`<text:list text:style-name="L1"><text:list-item>${p('One')}<text:list><text:list-item>${p('Inner')}</text:list-item></text:list></text:list-item></text:list>` +
					`<table:table><table:table-column table:number-columns-repeated="1000"/><table:table-header-rows><table:table-row><table:table-cell>${p('Head')}</table:table-cell></table:table-row></table:table-header-rows><table:table-row><table:table-cell>${p('Cell')}</table:table-cell><table:covered-table-cell/></table:table-row></table:table>` +
					p(
						`Before<draw:frame><draw:text-box>${p('Boxed words')}</draw:text-box></draw:frame> after`
					),
				`<text:list-style style:name="L1"><text:list-level-style-number text:level="1"/><text:list-level-style-bullet text:level="2"/></text:list-style>`
			),
			null,
			none
		);
		expect(html).toBe(
			'<p>See<sup>[1]</sup> <a href="https://example.com/">this</a> and that.<br>Next line.</p>' +
				'<ol><li><p>One</p><ul><li><p>Inner</p></li></ul></li></ol>' +
				'<table><tr><td><p>Head</p></td></tr><tr><td><p>Cell</p></td></tr></table>' +
				'<p>Before after</p><p>Boxed words</p>' +
				'<ol><li><p>A note.</p></li></ol>'
		);
	});

	it('reads an empty paragraph in the horizontal line style as a divider', () => {
		const html = odtToHtml(
			content(
				p('', 'P1') + p('', 'Horizontal_20_Line') + p('Text', 'Horizontal_20_Line'),
				`<style:style style:name="P1" style:family="paragraph" style:parent-style-name="Horizontal_20_Line"/>`
			),
			null,
			none
		);
		expect(html).toBe('<hr><hr><p>Text</p>');
	});

	it('writes a space for each run of spaces however many it claims', () => {
		const html = odtToHtml(content(p('a<text:s text:c="1000000000"/>b<text:tab/>c')), null, none);
		expect(html).toBe('<p>a b c</p>');
	});

	it('prefers a bitmap copy of a picture and escapes its alt text', () => {
		const seen: string[] = [];
		const html = odtToHtml(
			content(
				p(
					'<draw:frame><draw:image xlink:href="Pictures/a.svg"/><draw:image xlink:href="Pictures/a.png"/><svg:title>A "map"</svg:title></draw:frame>'
				)
			),
			null,
			(href) => {
				seen.push(href);
				return `assets/${href}`;
			}
		);
		expect(seen).toEqual(['Pictures/a.png']);
		expect(html).toBe('<p><img src="assets/Pictures/a.png" alt="A &quot;map&quot;"></p>');
	});

	it('keeps the link around a picture', () => {
		const html = odtToHtml(
			content(
				p(
					'<text:a xlink:href="https://example.com/"><draw:frame><draw:image xlink:href="Pictures/a.png"/></draw:frame></text:a> after'
				)
			),
			null,
			(href) => `assets/${href}`
		);
		expect(html).toBe(
			'<p><a href="https://example.com/"><img src="assets/Pictures/a.png" alt=""></a> after</p>'
		);
	});

	it('takes headings numbered through a list out of the list', () => {
		// As LibreOffice saves a Word document whose headings are numbered.
		const html = odtToHtml(
			content(
				`<text:list text:style-name="WWNum5"><text:list-item><text:h text:outline-level="1"><text:number>1.</text:number>The Storm</text:h></text:list-item></text:list>` +
					p('Rain.') +
					`<text:list text:style-name="WWNum5"><text:list-item><text:list><text:list-item><text:h text:outline-level="2">A Part</text:h></text:list-item></text:list></text:list-item><text:list-item>${p('After')}</text:list-item></text:list>`,
				`<text:list-style style:name="WWNum5"><text:list-level-style-number text:level="1"/></text:list-style>`
			),
			null,
			none
		);
		expect(html).toBe(
			'<h1>The Storm</h1><p>Rain.</p><h2>A Part</h2><ol><li><p>After</p></li></ol>'
		);
	});

	it('nests a list given an item of its own under the item before it', () => {
		const html = odtToHtml(
			content(
				`<text:list><text:list-item>${p('One')}</text:list-item><text:list-item><text:list><text:list-item>${p('Inner')}</text:list-item></text:list></text:list-item><text:list-item>${p('Two')}</text:list-item></text:list>` +
					`<text:list><text:list-item><text:list><text:list-item>${p('Continued')}</text:list-item></text:list></text:list-item></text:list>`
			),
			null,
			none
		);
		expect(html).toBe(
			'<ul><li><p>One</p><ul><li><p>Inner</p></li></ul></li><li><p>Two</p></li></ul>' +
				'<ul><li><p>Continued</p></li></ul>'
		);
	});

	it('numbers a nested list by its own style when that style defines only the first level', () => {
		const html = odtToHtml(
			content(
				`<text:list text:style-name="L1"><text:list-item>${p('One')}<text:list text:style-name="L2"><text:list-item>${p('Inner')}</text:list-item></text:list></text:list-item></text:list>`,
				`<text:list-style style:name="L1"><text:list-level-style-bullet text:level="1"/></text:list-style>
				<text:list-style style:name="L2"><text:list-level-style-number text:level="1"/></text:list-style>`
			),
			null,
			none
		);
		expect(html).toBe('<ul><li><p>One</p><ol><li><p>Inner</p></li></ol></li></ul>');
	});

	it('nests bold inside italic instead of closing and reopening the italic', () => {
		const html = odtToHtml(
			content(
				p(
					'<text:span text:style-name="I">She <text:span text:style-name="B">never</text:span>.</text:span> <text:span text:style-name="B">Bold <text:span text:style-name="I">both</text:span></text:span>'
				),
				`<style:style style:name="I" style:family="text"><style:text-properties fo:font-style="italic"/></style:style>
				<style:style style:name="B" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>`
			),
			null,
			none
		);
		expect(html).toBe(
			'<p><em>She <strong>never</strong>.</em> <strong>Bold <em>both</em></strong></p>'
		);
	});

	it('keeps a heading on one line and its italics', () => {
		const html = odtToHtml(
			content(
				'<text:h text:outline-level="1">Chapter One<text:line-break/>Reading <text:span text:style-name="I">Ulysses</text:span></text:h>',
				`<style:style style:name="I" style:family="text"><style:text-properties fo:font-style="italic"/></style:style>`
			),
			null,
			none
		);
		expect(html).toBe('<h1>Chapter One Reading <em>Ulysses</em></h1>');
	});

	it('leaves out hidden text and keeps a reading aid beside its base text', () => {
		const html = odtToHtml(
			content(
				p(
					'Seen<text:span text:style-name="H"> SECRET</text:span>. <text:ruby><text:ruby-base>漢字</text:ruby-base><text:ruby-text>かんじ</text:ruby-text></text:ruby>'
				),
				`<style:style style:name="H" style:family="text"><style:text-properties text:display="none"/></style:style>`
			),
			null,
			none
		);
		expect(html).toBe('<p>Seen. 漢字 (かんじ)</p>');
	});

	it('counts embedded objects and pictures it cannot bring in', () => {
		const seen: string[] = [];
		const result = convert(
			content(
				p(
					'<draw:frame><draw:object xlink:href="./Object 1"/><draw:image xlink:href="./ObjectReplacements/Object 1"/></draw:frame>'
				) + p('<draw:frame><draw:image xlink:href="Pictures/x.svm"/></draw:frame>')
			),
			null,
			(href) => {
				seen.push(href);
				return null;
			}
		);
		expect(seen).toEqual(['Pictures/x.svm']);
		expect(result).toEqual({ html: '<p></p><p></p>', missedPictures: 2 });
	});

	it('reads a long chain of styles used many times in linear time', () => {
		const n = 20_000;
		let styles = '';
		for (let k = 0; k < n; k++) {
			styles += `<style:style style:name="S${k}" style:family="text"${k > 0 ? ` style:parent-style-name="S${k - 1}"` : ''}/>`;
		}
		const spans = `<text:span text:style-name="S${n - 1}">x</text:span>`.repeat(n);
		const started = Date.now();
		odtToHtml(content(p(spans), styles), null, none);
		expect(Date.now() - started).toBeLessThan(3000);
	});

	it('refuses more namespace declarations than any office file uses', () => {
		const children = Array.from({ length: 2001 }, (_, k) => `<x xmlns:n${k}="urn:x${k}"/>`).join(
			''
		);
		expect(() => parseXml(`<a>${children}</a>`)).toThrow(XmlError);
		const fewer = Array.from({ length: 1000 }, (_, k) => `<x xmlns:n${k}="urn:x${k}"/>`).join('');
		expect(() => parseXml(`<a>${fewer}</a>`)).not.toThrow();
	});

	it('writes the paragraphs of a drawn shape after the paragraph it sits in', () => {
		const html = odtToHtml(
			content(
				p(
					'Before the shape.<draw:custom-shape>' +
						p('Shape line one') +
						p('Shape line two') +
						'</draw:custom-shape>'
				)
			),
			null,
			none
		);
		expect(html).toBe('<p>Before the shape.</p><p>Shape line one</p><p>Shape line two</p>');
	});

	it("reads Word's drawn horizontal rule as a divider", () => {
		const html = odtToHtml(
			content(
				p('<draw:rect text:anchor-type="as-char" style:rel-width="100%"><text:p/></draw:rect>') +
					p('<draw:rect style:rel-width="50%"><text:p/></draw:rect>')
			),
			null,
			none
		);
		expect(html).toBe('<hr><p></p><p></p>');
	});

	it('refuses XML that is not an OpenDocument text', () => {
		expect(() => odtToHtml('<a/>', null, none)).toThrow(XmlError);
	});
});

describe('parseDocument (odt)', () => {
	it('reads the title and author and splits chapters and scenes', async () => {
		const odt = buildOdt(
			[
				h('The Arrival'),
				p('First scene prose.'),
				p('* * *'),
				p('Second scene prose.'),
				h('The Departure'),
				p('Closing prose.')
			].join(''),
			{ title: 'Test Manuscript', author: 'A. Writer &amp; Co' }
		);
		const plan = await parseDocument(odt, 'whatever.odt');
		expect(plan.story.title).toBe('Test Manuscript');
		expect(plan.story.author).toBe('A. Writer & Co');
		expect(plan.chapters.map((c) => c.title)).toEqual(['The Arrival', 'The Departure']);
		expect(plan.chapters[0].scenes.map((s) => s.bodyMd)).toEqual([
			'First scene prose.',
			'Second scene prose.'
		]);
		expect(plan.chapters[1].scenes[0].bodyMd).toBe('Closing prose.');
	});

	it('keeps emphasis as markdown', async () => {
		const plan = await parseDocument(
			buildOdt(p('She was <text:span text:style-name="T1">very</text:span> sure.'), {
				automaticStyles: `<style:style style:name="T1" style:family="text"><style:text-properties fo:font-style="italic"/></style:style>`
			}),
			'a.odt'
		);
		expect(bodyOf(plan)).toBe('She was *very* sure.');
	});

	it('falls back to the filename when the document has no title or its metadata is broken', async () => {
		const plan = await parseDocument(
			buildOdt(p('Lonely prose.'), { extra: { 'meta.xml': '<broken' } }),
			'my_first-draft.odt'
		);
		expect(plan.story.title).toBe('my first draft');
		expect(plan.story.author).toBeNull();
		expect(bodyOf(plan)).toBe('Lonely prose.');
	});

	it('carries an embedded picture as a bundled asset, once however often it is shown', async () => {
		const frame = '<draw:frame><draw:image xlink:href="Pictures/img1.png"/></draw:frame>';
		const plan = await parseDocument(
			buildOdt(p('Prose.') + p(frame) + p(frame), {
				extra: { 'Pictures/img1.png': new Uint8Array(PNG) }
			}),
			'book.odt'
		);
		expect(plan.assets).toHaveLength(1);
		const asset = plan.assets[0];
		expect(asset.path).toBe(`${asset.id}.png`);
		expect(Buffer.from(asset.bytes).equals(PNG)).toBe(true);
		expect(bodyOf(plan).split(`assets/${asset.id}.png`)).toHaveLength(3);
	});

	it('leaves out a picture the file does not contain', async () => {
		const plan = await parseDocument(
			buildOdt(
				p('Prose.<draw:frame><draw:image xlink:href="http://example.com/x.png"/></draw:frame>')
			),
			'book.odt'
		);
		expect(plan.assets).toEqual([]);
		expect(bodyOf(plan)).toBe('Prose.');
	});

	it('reads numbered headings as chapters', async () => {
		const numbered = (title: string) =>
			`<text:list text:style-name="WWNum5"><text:list-item><text:h text:outline-level="1"><text:number>1.</text:number>${title}</text:h></text:list-item></text:list>`;
		const plan = await parseDocument(
			buildOdt(numbered('The Storm') + p('Rain.') + numbered('The Calm') + p('Sun.')),
			'book.odt'
		);
		expect(plan.chapters.map((c) => c.title)).toEqual(['The Storm', 'The Calm']);
		expect(bodyOf(plan)).toBe('Rain.\n\nSun.');
	});

	it('leaves out a picture in a format Codex cannot show and says so', async () => {
		const plan = await parseDocument(
			buildOdt(
				p('Prose.') +
					p(
						'<draw:frame><draw:object xlink:href="./Object 1"/><draw:image xlink:href="./ObjectReplacements/Object 1"/></draw:frame>'
					) +
					p('<draw:frame><draw:image xlink:href="Pictures/a"/></draw:frame>'),
				{
					extra: {
						'ObjectReplacements/Object 1': strToU8('VCLMTF metafile'),
						'Pictures/a': strToU8('not a picture')
					}
				}
			),
			'book.odt'
		);
		expect(plan.assets).toEqual([]);
		expect(bodyOf(plan)).toBe('Prose.');
		expect(plan.problems).toContain(
			'2 pictures or embedded objects (such as formulas or charts) are in a format Codex cannot show and were left out.'
		);
	});

	it('names a picture by what its bytes are', async () => {
		const plan = await parseDocument(
			buildOdt(p('<draw:frame><draw:image xlink:href="Pictures/noext"/></draw:frame>'), {
				extra: { 'Pictures/noext': new Uint8Array(PNG) }
			}),
			'book.odt'
		);
		expect(plan.assets.map((a) => a.path)).toEqual([`${plan.assets[0].id}.png`]);
	});

	it('explains that a spreadsheet saved as .odt is not a text document', async () => {
		const ods = zipSync({
			'content.xml': strToU8(
				`<office:document-content ${NS}><office:body><office:spreadsheet/></office:body></office:document-content>`
			)
		});
		await expect(parseDocument(ods, 'sheet.odt')).rejects.toThrow(/not a text document/);
	});

	it('imports in a worker thread', async () => {
		const plan = await parseDocumentInWorker(buildOdt(h('The Arrival') + p('Prose.')), 'a.odt');
		expect(bodyOf(plan)).toBe('Prose.');
	});

	it('explains a password-protected document', async () => {
		const odt = zipSync({
			'META-INF/manifest.xml': strToU8(
				'<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><manifest:file-entry manifest:full-path="content.xml"><manifest:encryption-data/></manifest:file-entry></manifest:manifest>'
			),
			'content.xml': new Uint8Array([1, 2, 3])
		});
		await expect(parseDocument(odt, 'secret.odt')).rejects.toThrow(/password/);
	});

	it('refuses a file that is not an OpenDocument text', async () => {
		await expect(parseDocument(strToU8('not a zip'), 'x.odt')).rejects.toThrow(
			'This file could not be read as an OpenDocument file.'
		);
		await expect(parseDocument(zipSync({ 'other.xml': strToU8('<a/>') }), 'x.odt')).rejects.toThrow(
			'This file could not be read as an OpenDocument file.'
		);
		await expect(
			parseDocument(
				zipSync({ 'content.xml': strToU8('<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>') }),
				'x.odt'
			)
		).rejects.toThrow('This file could not be read as an OpenDocument file.');
	});

	it('refuses nesting too deep with a plain message', async () => {
		const deep = '<text:span>'.repeat(300) + 'x' + '</text:span>'.repeat(300);
		await expect(parseDocument(buildOdt(p(deep)), 'deep.odt')).rejects.toThrow(/nested too deeply/);
	});

	it('refuses a document too large to convert before reading it', async () => {
		const odt = buildOdt(p('word '.repeat(2_200_000)));
		await expect(parseDocument(odt, 'huge.odt')).rejects.toThrow(/too large to import/);
	});

	it('refuses an entry declared too large to unpack', async () => {
		const bomb = zipSync({ 'content.xml': new Uint8Array(60 * 1024 * 1024) });
		await expect(parseDocument(bomb, 'bomb.odt')).rejects.toThrow(
			'This OpenDocument file contains a file that is too large to import.'
		);
	});
});
