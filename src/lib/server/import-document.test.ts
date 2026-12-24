import { EventEmitter } from 'node:events';
import { describe, it, expect, vi } from 'vitest';
import TurndownService from 'turndown';
import mammoth from 'mammoth';
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import {
	closeSelfClosedTags,
	parseDocument,
	parseDocumentInWorker,
	workerHeapLimitMb,
	DocumentImportError
} from './import-document';
import { overlappingStoredZip } from '../../../tests/zip-fixtures';
import { buildEpub as buildCodexEpub } from './epub';
import { zipBytes } from './zip-stream';

// A real 1x1 PNG so the bytes survive the importer's magic-number sniff too.
const PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
	'base64'
);

function zip(files: Record<string, string | Uint8Array>): Uint8Array {
	const entries: Zippable = {};
	for (const [path, content] of Object.entries(files)) {
		entries[path] = typeof content === 'string' ? strToU8(content) : content;
	}
	return zipSync(entries);
}

// A minimal but valid .docx mammoth can read: content types, package rels, the
// main document part, its rels, and an embedded PNG.
function buildDocx(bodyXml: string, opts: { title?: string; author?: string } = {}): Uint8Array {
	return zip({
		'[Content_Types].xml': `<?xml version="1.0"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`,
		'_rels/.rels': `<?xml version="1.0"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`,
		'docProps/core.xml': `<?xml version="1.0"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>${opts.title ?? ''}</dc:title>
  <dc:creator>${opts.author ?? ''}</dc:creator>
</cp:coreProperties>`,
		'word/_rels/document.xml.rels': `<?xml version="1.0"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>
</Relationships>`,
		'word/media/image1.png': new Uint8Array(PNG),
		'word/document.xml': `<?xml version="1.0"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>${bodyXml}</w:body>
</w:document>`
	});
}

function paragraph(text: string): string {
	return `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
}

function imageParagraph(): string {
	return `<w:p><w:r><w:drawing><wp:inline>
  <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
    <pic:pic><pic:blipFill><a:blip r:embed="rIdImg1"/></pic:blipFill></pic:pic>
  </a:graphicData></a:graphic>
</wp:inline></w:drawing></w:r></w:p>`;
}

describe('parseDocument (docx)', () => {
	it('refuses tables nested too deeply to convert', async () => {
		const depth = 80;
		const open = '<w:tbl><w:tr><w:tc>'.repeat(depth);
		const close = '</w:tc></w:tr></w:tbl>'.repeat(depth);
		const docx = buildDocx(open + paragraph('Deep.') + close);
		await expect(parseDocument(docx, 'deep.docx')).rejects.toThrow(/nested too deeply/);
	});

	// mammoth finds the main document and its styles through relationships, so
	// a part can have any name.
	function renamePart(docx: Uint8Array, from: string, to: string, rels: string): Uint8Array {
		const files = unzipSync(docx);
		files[to] = files[from];
		delete files[from];
		const relsXml = strFromU8(files[rels]).replace(
			from.slice(rels.startsWith('word/') ? 5 : 0),
			to.slice(rels.startsWith('word/') ? 5 : 0)
		);
		files[rels] = strToU8(relsXml);
		return zipSync(files);
	}

	it('refuses a document too large to convert whatever its parts are named', async () => {
		const spy = vi.spyOn(mammoth, 'convertToHtml');
		try {
			const huge = buildDocx(paragraph('word '.repeat(2_200_000)));
			const renamed = renamePart(huge, 'word/document.xml', 'word/main.bin', '_rels/.rels');
			await expect(parseDocument(renamed, 'huge.docx')).rejects.toThrow(/too large to import/);

			// A styles part named by a relationship, with an escaped target.
			const files = unzipSync(buildDocx(paragraph('Short.')));
			files['word/s.dat'] = strToU8(`<w:styles>${' '.repeat(11 * 1024 * 1024)}</w:styles>`);
			files['word/_rels/document.xml.rels'] = strToU8(
				strFromU8(files['word/_rels/document.xml.rels']).replace(
					'</Relationships>',
					'<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="s&#46;dat"/></Relationships>'
				)
			);
			await expect(parseDocument(zipSync(files), 'styles.docx')).rejects.toThrow(
				/too large to import/
			);
			expect(spy).not.toHaveBeenCalled();
		} finally {
			spy.mockRestore();
		}
	});

	// mammoth's zip reader tidies entry names ("./a", "a//b", "x/../a" all read
	// as "a"), so the size limit has to see the same names.
	const untidyNames = ['./word/document.xml', 'word//document.xml', 'x/../word/document.xml'];

	it.each(untidyNames)('refuses a document too large to convert stored as %s', async (name) => {
		const spy = vi.spyOn(mammoth, 'convertToHtml');
		try {
			const files = unzipSync(buildDocx(paragraph('word '.repeat(2_200_000))));
			files[name] = files['word/document.xml'];
			delete files['word/document.xml'];
			await expect(parseDocument(zipSync(files), 'huge.docx')).rejects.toThrow(
				/too large to import/
			);
			expect(spy).not.toHaveBeenCalled();
		} finally {
			spy.mockRestore();
		}
	});

	it.each(untidyNames)('imports a document stored as %s', async (name) => {
		const files = unzipSync(buildDocx(paragraph('Untidy.') + imageParagraph(), { title: 'T' }));
		files[name] = files['word/document.xml'];
		delete files['word/document.xml'];
		files['./docProps/core.xml'] = files['docProps/core.xml'];
		delete files['docProps/core.xml'];
		const plan = await parseDocument(zipSync(files), 'untidy.docx');
		expect(plan.story.title).toBe('T');
		expect(plan.chapters[0].scenes[0].bodyMd).toContain('Untidy.');
		expect(plan.assets).toHaveLength(1);
	});

	it('refuses a document with two files that read as the same name', async () => {
		const files = unzipSync(buildDocx(paragraph('Small.')));
		files['./word/document.xml'] = files['word/document.xml'];
		await expect(parseDocument(zipSync(files), 'twice.docx')).rejects.toThrow(
			/could not be read as a Word document/
		);
	});

	// "./__proto__" tidies to "__proto__", which as a plain object key would
	// replace the object's prototype, so the rezip would write one entry per byte.
	it.each(['./__proto__', 'a/../__proto__', '../__proto__'])(
		'ignores an entry stored as %s',
		async (name) => {
			const files = unzipSync(buildDocx(paragraph('Kept.')));
			files[name] = new Uint8Array(200 * 1024);
			const spy = vi.spyOn(mammoth, 'convertToHtml');
			try {
				const plan = await parseDocument(zipSync(files), 'proto.docx');
				expect(plan.chapters[0].scenes[0].bodyMd).toContain('Kept.');
				const passed = unzipSync(
					new Uint8Array((spy.mock.calls[0][0] as { buffer: Buffer }).buffer)
				);
				expect(Object.keys(passed).length).toBeLessThan(10);
			} finally {
				spy.mockRestore();
			}
		}
	);

	it('passes on what the converter left out, but not style warnings', async () => {
		const plan = await parseDocument(
			buildDocx(
				'<w:p><w:pPr><w:pStyle w:val="Odd"/></w:pPr><w:r><w:t>Kept.</w:t></w:r><w:r><w:pict><v:imagedata/></w:pict></w:r></w:p>'
			),
			'warn.docx'
		);
		expect(plan.problems).toEqual([
			expect.stringContaining('single scene'),
			expect.stringMatching(/^Some of the Word document may be missing: .*imagedata\.$/)
		]);
	});

	it('ignores a style map stored inside the document', async () => {
		const files = unzipSync(buildDocx(paragraph('Kept.')));
		files['mammoth/style-map'] = strToU8('p => !');
		const spy = vi.spyOn(mammoth, 'convertToHtml');
		try {
			const plan = await parseDocument(zipSync(files), 'mapped.docx');
			expect(plan.chapters[0].scenes[0].bodyMd).toContain('Kept.');
			const passed = unzipSync(new Uint8Array((spy.mock.calls[0][0] as { buffer: Buffer }).buffer));
			expect(Object.keys(passed)).not.toContain('mammoth/style-map');
		} finally {
			spy.mockRestore();
		}
	});

	it('imports a renamed main part and does not count images toward the size limit', async () => {
		const files = unzipSync(
			renamePart(
				buildDocx(paragraph('Renamed.') + imageParagraph()),
				'word/document.xml',
				'word/main.bin',
				'_rels/.rels'
			)
		);
		files['word/_rels/main.bin.rels'] = files['word/_rels/document.xml.rels'];
		delete files['word/_rels/document.xml.rels'];
		const bigImage = new Uint8Array(12 * 1024 * 1024);
		bigImage.set(PNG);
		files['word/media/image1.png'] = bigImage;
		const plan = await parseDocument(zipSync(files), 'renamed.docx');
		expect(plan.chapters[0].scenes[0].bodyMd).toContain('Renamed.');
		expect(plan.assets).toHaveLength(1);
	});

	it('reads the title and author and splits chapters and scenes', async () => {
		const docx = buildDocx(
			[
				paragraph('Chapter One'),
				paragraph('First scene prose.'),
				paragraph('* * *'),
				paragraph('Second scene prose.'),
				paragraph('Chapter Two'),
				paragraph('Closing prose.')
			].join(''),
			{ title: 'Test Manuscript', author: 'A. Writer' }
		);
		const plan = await parseDocument(docx, 'whatever.docx');
		expect(plan.story.title).toBe('Test Manuscript');
		expect(plan.story.author).toBe('A. Writer');
		expect(plan.chapters).toHaveLength(2);
		expect(plan.chapters[0].scenes.map((s) => s.bodyMd)).toEqual([
			'First scene prose.',
			'Second scene prose.'
		]);
		expect(plan.chapters[1].scenes[0].bodyMd).toBe('Closing prose.');
		expect(plan.unfiled).toEqual([]);
		expect(plan.notes).toEqual([]);
	});

	it('nests bold inside italic so no stray asterisks are left', async () => {
		const run = (text: string, props: string) =>
			`<w:r><w:rPr>${props}</w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`;
		const docx = buildDocx(
			`<w:p>${run('She ', '<w:i/>')}${run('never', '<w:b/><w:i/>')}${run('.', '<w:i/>')}</w:p>` +
				`<w:p>${run('Bold ', '<w:b/>')}${run('both', '<w:b/><w:i/>')}${run(' plain.', '')}</w:p>`
		);
		const plan = await parseDocument(docx, 'emphasis.docx');
		expect(plan.chapters[0].scenes[0].bodyMd).toBe('*She **never**.*\n\n**Bold *both*** plain.');
	});

	it('keeps a line break after emphasis outside the emphasis', async () => {
		const docx = buildDocx(
			'<w:p><w:r><w:rPr><w:i/></w:rPr><w:t>The rose is red,</w:t></w:r><w:r><w:br/><w:t>and the violet blue.</w:t></w:r></w:p>' +
				'<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Name:</w:t></w:r><w:r><w:br/></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>Ann</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve"> and </w:t></w:r></w:p>'
		);
		const plan = await parseDocument(docx, 'verse.docx');
		expect(plan.chapters[0].scenes[0].bodyMd).toBe(
			'*The rose is red,*  \nand the violet blue.\n\n**Name:**  \n*Ann* **and**'
		);
	});

	it('reads a heading with a line break in it as one heading', async () => {
		const heading = (first: string, second: string) =>
			`<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${first}</w:t></w:r><w:r><w:br/><w:t>${second}</w:t></w:r></w:p>`;
		const docx = buildDocx(
			heading('Chapter One', 'The Storm') +
				'<w:p><w:r><w:t>A line</w:t><w:br/><w:t>break.</w:t></w:r></w:p>' +
				heading('Chapter Two', 'The Calm') +
				paragraph('Sun.')
		);
		const plan = await parseDocument(docx, 'heading.docx');
		expect(plan.chapters.map((c) => c.title)).toEqual([
			'Chapter One The Storm',
			'Chapter Two The Calm'
		]);
		expect(plan.chapters[0].scenes[0].bodyMd).toBe('A line  \nbreak.');
	});

	it('falls back to the filename when the document has no title', async () => {
		const docx = buildDocx(paragraph('Lonely prose.'));
		const plan = await parseDocument(docx, 'my-first-draft.docx');
		expect(plan.story.title).toBe('my first draft');
		expect(plan.chapters).toHaveLength(1);
		expect(plan.chapters[0].scenes).toHaveLength(1);
	});

	it('carries an embedded image as a bundled asset link', async () => {
		const docx = buildDocx([paragraph('Prose.'), imageParagraph()].join(''));
		const plan = await parseDocument(docx, 'book.docx');
		expect(plan.assets).toHaveLength(1);
		const asset = plan.assets[0];
		expect(asset.path).toBe(`${asset.id}.png`);
		expect(Buffer.from(asset.bytes).equals(PNG)).toBe(true);
		const body = plan.chapters
			.flatMap((c) => c.scenes)
			.map((s) => s.bodyMd)
			.join('\n');
		expect(body).toContain(`assets/${asset.id}.png`);
	});

	it('refuses a document too large to convert before converting it', async () => {
		const spy = vi.spyOn(mammoth, 'convertToHtml');
		try {
			const docx = buildDocx(paragraph('word '.repeat(2_200_000)));
			await expect(parseDocument(docx, 'huge.docx')).rejects.toThrow(/too large to import/);
			expect(spy).not.toHaveBeenCalled();
		} finally {
			spy.mockRestore();
		}
	});

	it('imports a long novel', async () => {
		// About 150,000 words in Word's usual run markup.
		const para = paragraph('word '.repeat(100)).replace('<w:r>', '<w:r w:rsidR="00A1B2C3">');
		const plan = await parseDocument(buildDocx(para.repeat(1500)), 'novel.docx');
		expect(plan.chapters.flatMap((c) => c.scenes)).toHaveLength(1);
	});
});

// --- EPUB fixtures ---

function buildEpub(
	docs: { name: string; xhtml: string }[],
	opts: { title?: string; author?: string; withImage?: boolean } = {}
): Uint8Array {
	const manifestItems = docs
		.map((d, i) => `<item id="x${i}" href="${d.name}" media-type="application/xhtml+xml"/>`)
		.join('');
	const spine = docs.map((_, i) => `<itemref idref="x${i}"/>`).join('');
	const imageItem = opts.withImage
		? '<item id="img" href="images/pic.png" media-type="image/png"/>'
		: '';
	const files: Record<string, string | Uint8Array> = {
		mimetype: 'application/epub+zip',
		'META-INF/container.xml': `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
		'OEBPS/content.opf': `<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>${opts.title ?? 'An EPUB Book'}</dc:title>
    <dc:creator>${opts.author ?? 'E. Author'}</dc:creator>
  </metadata>
  <manifest>${manifestItems}${imageItem}</manifest>
  <spine>${spine}</spine>
</package>`
	};
	for (const d of docs) files[`OEBPS/${d.name}`] = `<html><body>${d.xhtml}</body></html>`;
	if (opts.withImage) files['OEBPS/images/pic.png'] = new Uint8Array(PNG);
	return zip(files);
}

describe('parseDocument (epub)', () => {
	it('splits chapters on per-file headings and reads metadata', async () => {
		const epub = buildEpub(
			[
				{ name: 'ch1.xhtml', xhtml: '<h1>The Beginning</h1><p>Once upon a time.</p>' },
				{ name: 'ch2.xhtml', xhtml: '<h1>The Middle</h1><p>Things happened.</p>' }
			],
			{ title: 'My EPUB', author: 'E. Author' }
		);
		const plan = await parseDocument(epub, 'ignored.epub');
		expect(plan.story.title).toBe('My EPUB');
		expect(plan.story.author).toBe('E. Author');
		expect(plan.chapters.map((c) => c.title)).toEqual(['The Beginning', 'The Middle']);
		expect(plan.chapters[0].scenes[0].bodyMd).toBe('Once upon a time.');
	});

	it('reads chapters by their declared type and says which parts it left out', async () => {
		const files = unzipSync(
			buildEpub([
				{ name: 'a.xhtml', xhtml: '<h1>One</h1><p>First.</p>' },
				{ name: 'b.xhtml', xhtml: '<h1>Two</h1><p>Second.</p>' },
				{ name: 'gone.xhtml', xhtml: '<h1>Three</h1><p>Third.</p>' }
			])
		);
		const opf = Object.keys(files).find((name) => name.endsWith('.opf'))!;
		files[opf] = strToU8(
			strFromU8(files[opf])
				.replace('b.xhtml', 'b.xml')
				.replace(/<(\/?)(item|itemref)\b/g, '<$1opf:$2')
		);
		files['OEBPS/b.xml'] = files['OEBPS/b.xhtml'];
		delete files['OEBPS/b.xhtml'];
		delete files['OEBPS/gone.xhtml'];
		const plan = await parseDocument(zip(files), 'book.epub');
		expect(plan.chapters.map((c) => c.title)).toEqual(['One', 'Two']);
		expect(plan.problems).toEqual([expect.stringContaining('gone.xhtml')]);
	});

	it('leaves out the contents page of an EPUB that Codex wrote', async () => {
		const { entries } = await buildCodexEpub(
			{
				id: '00000000-0000-4000-8000-000000000001',
				title: 'Book',
				author: null,
				brief: null,
				descriptionMd: null
			},
			{
				chapters: [
					{ id: 'a', title: 'First', role: null },
					{ id: 'b', title: 'Second', role: null }
				],
				scenes: [
					{ chapterId: 'a', title: null, bodyMd: 'One.' },
					{ chapterId: 'b', title: null, bodyMd: 'Two.' }
				]
			},
			async () => [],
			null
		);
		const plan = await parseDocument(await zipBytes(entries), 'book.epub');
		expect(plan.chapters.map((c) => c.title)).toEqual(['First', 'Second']);
	});

	it('reads a character reference to an impossible code point as a replacement character', async () => {
		const epub = buildEpub([{ name: 'ch1.xhtml', xhtml: '<p>Text.</p>' }], {
			title: '&#x110000;',
			author: 'A&#xD800;&#0;&#99999999999;'
		});
		const plan = await parseDocument(epub, 'odd.epub');
		expect(plan.story.title).toBe('\ufffd');
		expect(plan.story.author).toBe('A\ufffd\ufffd\ufffd');
	});

	it('falls back to one chapter per spine document when there are no headings', async () => {
		const epub = buildEpub([
			{ name: 'a.xhtml', xhtml: '<p>Chapter without a heading.</p>' },
			{ name: 'b.xhtml', xhtml: '<p>Another file.</p>' }
		]);
		const plan = await parseDocument(epub, 'book.epub');
		expect(plan.chapters).toHaveLength(2);
		expect(plan.chapters[0].title).toBeNull();
		expect(plan.chapters[0].scenes[0].bodyMd).toBe('Chapter without a heading.');
		expect(plan.chapters[1].scenes[0].bodyMd).toBe('Another file.');
	});

	it('keeps a chapter title that is a plain paragraph', async () => {
		const epub = buildEpub([
			{ name: 'a.xhtml', xhtml: '<p>Prologue: The Fall</p><p>Text.</p>' },
			{ name: 'b.xhtml', xhtml: '<p>Another file.</p>' }
		]);
		const plan = await parseDocument(epub, 'book.epub');
		expect(plan.chapters.map((chapter) => chapter.title)).toContain('Prologue: The Fall');
	});

	it('names the headings it had to drop when no file has a single title', async () => {
		const plan = await parseDocument(
			buildEpub([
				{ name: 'a.xhtml', xhtml: '<h1>Intro</h1><p>One.</p>' },
				{ name: 'b.xhtml', xhtml: '<h3>Dawn</h3><p>x</p><h2>Noon</h2><p>Two.</p>' }
			]),
			'book.epub'
		);
		expect(plan.chapters.map((chapter) => chapter.title)).toEqual(['Intro', 'Dawn']);
		expect(plan.problems.join()).toContain('Noon');
	});

	it('does not call a heading left out when it became the title', async () => {
		const plan = await parseDocument(
			buildEpub([
				{ name: 'a.xhtml', xhtml: '<h1>Intro</h1><p>One.</p>' },
				{ name: 'b.xhtml', xhtml: '<h2>Part Two</h2><p>x</p><h3>Dawn</h3><p>Two.</p>' }
			]),
			'book.epub'
		);
		expect(plan.chapters.map((chapter) => chapter.title)).toEqual(['Intro', 'Part Two']);
		expect(plan.problems.join()).not.toContain('Part Two');
	});

	it('rewrites embedded image references and bundles the bytes', async () => {
		const epub = buildEpub(
			[{ name: 'ch1.xhtml', xhtml: '<h1>One</h1><p>See <img src="images/pic.png" alt="x"/></p>' }],
			{ withImage: true }
		);
		const plan = await parseDocument(epub, 'book.epub');
		expect(plan.assets).toHaveLength(1);
		const asset = plan.assets[0];
		expect(asset.path).toBe(`${asset.id}.png`);
		const body = plan.chapters
			.flatMap((c) => c.scenes)
			.map((s) => s.bodyMd)
			.join('\n');
		expect(body).toContain(`assets/${asset.id}.png`);
	});

	it('bundles an image used several times only once', async () => {
		const img = '<img src="images/pic.png" alt="x"/>';
		const epub = buildEpub(
			[
				{ name: 'ch1.xhtml', xhtml: `<h1>One</h1><p>${img} and ${img}</p>` },
				{ name: 'ch2.xhtml', xhtml: `<h1>Two</h1><p>${img.replace('images/', './images/')}</p>` }
			],
			{ withImage: true }
		);
		const plan = await parseDocument(epub, 'book.epub');
		expect(plan.assets).toHaveLength(1);
		const body = plan.chapters
			.flatMap((c) => c.scenes)
			.map((s) => s.bodyMd)
			.join('\n');
		expect(body.split(`assets/${plan.assets[0].id}.png`)).toHaveLength(4);
	});

	it.each(['constructor', '__proto__', 'toString'])(
		'leaves an image pointing at a missing file named %s alone',
		async (name) => {
			const epub = buildEpub([
				{ name: 'ch1.xhtml', xhtml: `<h1>One</h1><p>See <img src="../${name}" alt="x"/></p>` }
			]);
			const plan = await parseDocument(epub, 'book.epub');
			expect(plan.assets).toHaveLength(0);
		}
	);

	it('ignores an entry named __proto__', async () => {
		// Zipped under a stand-in name of the same length, then renamed in the
		// archive bytes, since building it from an object would hit the same key.
		const files = unzipSync(
			buildEpub([{ name: 'ch1.xhtml', xhtml: '<h1>One</h1><p>See <img src="../1" alt="x"/></p>' }])
		);
		files['zzproto__'] = new Uint8Array([7, 7, 7]);
		const archive = Buffer.from(zipSync(files));
		for (let at = archive.indexOf('zzproto__'); at !== -1; at = archive.indexOf('zzproto__', at)) {
			archive.write('__proto__', at);
		}
		const plan = await parseDocument(new Uint8Array(archive), 'book.epub');
		expect(plan.chapters[0].scenes[0].bodyMd).toContain('See');
		expect(plan.assets).toHaveLength(0);
	});

	it('reads paths with a malformed percent escape as written', async () => {
		const epub = buildEpub([
			{ name: 'ch%E0.xhtml', xhtml: '<h1>One</h1><p>See <img src="images/a%E0.png" alt="x"/></p>' }
		]);
		const plan = await parseDocument(
			zip({ ...unzipSync(epub), 'OEBPS/images/a%E0.png': new Uint8Array(PNG) }),
			'book.epub'
		);
		expect(plan.assets).toHaveLength(1);
		expect(plan.chapters[0].scenes[0].bodyMd).toContain(`assets/${plan.assets[0].id}.png`);
	});

	it('rejects markup nested too deeply to convert with a plain message', async () => {
		const depth = 2500;
		const epub = buildEpub([
			{ name: 'ch1.xhtml', xhtml: '<div>'.repeat(depth) + '<p>Deep.</p>' + '</div>'.repeat(depth) }
		]);
		const outcome = parseDocument(epub, 'deep.epub');
		await expect(outcome).rejects.toBeInstanceOf(DocumentImportError);
		await expect(outcome).rejects.toThrow(/nested too deeply/);
	});

	it('refuses deeply nested quotes quickly instead of converting them', async () => {
		// Converting these took over 20 seconds and 20 million characters.
		const nest = '<blockquote><p>q</p>'.repeat(1000) + '</blockquote>'.repeat(1000);
		const epub = buildEpub([{ name: 'ch1.xhtml', xhtml: nest.repeat(10) }]);
		const started = performance.now();
		await expect(parseDocument(epub, 'quotes.epub')).rejects.toThrow(/nested too deeply/);
		expect(performance.now() - started).toBeLessThan(2000);
	});

	it('refuses deeply nested quotes hidden behind stray end tags', async () => {
		const nest = '<blockquote></i><p>a</p><p>b</p>'.repeat(1000);
		const epub = buildEpub([{ name: 'ch1.xhtml', xhtml: nest.repeat(10) }]);
		const started = performance.now();
		await expect(parseDocument(epub, 'quotes.epub')).rejects.toThrow(/nested too deeply/);
		expect(performance.now() - started).toBeLessThan(2000);
	});

	it('refuses a section too large to convert before converting it', async () => {
		const huge = `<p>${'word '.repeat(2_200_000)}</p>`;
		const epub = buildEpub([{ name: 'ch1.xhtml', xhtml: huge }]);
		const started = performance.now();
		await expect(parseDocument(epub, 'huge.epub')).rejects.toThrow(/section too large/);
		expect(performance.now() - started).toBeLessThan(2000);
	});

	it('imports nesting as deep as real books use', async () => {
		const quotes = '<blockquote><p>Quoted.</p>'.repeat(12) + '</blockquote>'.repeat(12);
		const list = '<ul><li>Item'.repeat(9) + '</li></ul>'.repeat(9);
		const unclosed = '<p>An unclosed paragraph.'.repeat(300);
		const plan = await parseDocument(
			buildEpub([
				{ name: 'ch1.xhtml', xhtml: `<div><div>${quotes}${list}${unclosed}</div></div>` }
			]),
			'nested.epub'
		);
		const body = plan.chapters[0].scenes[0].bodyMd;
		expect(body).toContain('> > > > > > > > > > > > Quoted.');
		expect(body).toContain('Item');
		expect(body.match(/An unclosed paragraph\./g)).toHaveLength(300);
	});

	it('refuses a book that would produce too much text', async () => {
		const chapter = `<p>${'a'.repeat(1_000_000)}</p>`;
		const docs = Array.from({ length: 27 }, (_, i) => ({ name: `ch${i}.xhtml`, xhtml: chapter }));
		await expect(parseDocument(buildEpub(docs), 'long.epub')).rejects.toThrow(/too much text/);
	});

	it('reports a stack overflow while converting as nesting', async () => {
		const spy = vi.spyOn(TurndownService.prototype, 'turndown').mockImplementation(() => {
			throw new RangeError('Maximum call stack size exceeded');
		});
		try {
			const outcome = parseDocument(buildEpub([{ name: 'a.xhtml', xhtml: '<p>A.</p>' }]), 'a.epub');
			await expect(outcome).rejects.toThrow(/nested too deeply/);
		} finally {
			spy.mockRestore();
		}
	});

	it('lets any other conversion failure through unchanged', async () => {
		const failure = new TypeError('converter bug');
		const spy = vi.spyOn(TurndownService.prototype, 'turndown').mockImplementation(() => {
			throw failure;
		});
		try {
			const outcome = parseDocument(buildEpub([{ name: 'a.xhtml', xhtml: '<p>A.</p>' }]), 'a.epub');
			await expect(outcome).rejects.toBe(failure);
		} finally {
			spy.mockRestore();
		}
	});
});

describe('parseDocumentInWorker', () => {
	it('imports a document in a worker thread', async () => {
		const epub = buildEpub(
			[
				{ name: 'ch1.xhtml', xhtml: '<h1>One</h1><p>See <img src="images/pic.png" alt="x"/></p>' },
				{ name: 'ch2.xhtml', xhtml: '<h1>Two</h1><p>Later.</p>' }
			],
			{ title: 'Threaded', withImage: true }
		);
		const plan = await parseDocumentInWorker(epub, 'book.epub');
		expect(plan.story.title).toBe('Threaded');
		expect(plan.chapters.map((c) => c.title)).toEqual(['One', 'Two']);
		expect(plan.chapters[1].scenes[0].bodyMd).toBe('Later.');
		expect(plan.assets).toHaveLength(1);
		expect(Buffer.from(plan.assets[0].bytes).equals(PNG)).toBe(true);
	});

	it('passes a refusal back as a plain import error', async () => {
		const outcome = parseDocumentInWorker(new Uint8Array([1, 2, 3]), 'notes.txt');
		await expect(outcome).rejects.toBeInstanceOf(DocumentImportError);
		await expect(outcome).rejects.toThrow(/not a zip archive/);
	});

	it('reads a Codex export, and refuses a scene too long to save', async () => {
		const story = (body: string) =>
			zip({ 'halden/story.md': 'About it.', 'halden/unfiled/01-loose.md': body });
		const plan = await parseDocumentInWorker(story('A thought.'), 'halden.zip');
		expect(plan.unfiled[0].bodyMd).toBe('A thought.');
		await expect(parseDocumentInWorker(story('a'.repeat(2_000_001)), 'halden.zip')).rejects.toThrow(
			/longer than Codex can save/
		);
	});

	it('takes characters the database or an EPUB cannot hold out of the text', async () => {
		const plan = await parseDocumentInWorker(
			zip({
				'story.md': '---\ntitle: "A\u0000sh"\n---\n',
				'unfiled/01-s.md': 'One\u0000 two\u000b\tthree \u{1f600}.\n'
			}),
			'story.zip'
		);
		expect(plan.story.title).toBe('Ash');
		expect(plan.unfiled[0].bodyMd).toBe('One two\tthree \u{1f600}.');
	});

	it('counts what is not scene text too', async () => {
		const story = (fields: string) =>
			zip({ 'halden/story.md': `---\n${fields}---\n`, 'halden/unfiled/01-loose.md': 'A thought.' });
		for (const fields of [
			`title: "${'a'.repeat(500_000)}"\n`,
			`tags:\n${'  - "a"\n'.repeat(10_000)}`
		])
			await expect(parseDocumentInWorker(story(fields), 'halden.zip')).rejects.toThrow(
				/too large to read/
			);
	});

	it('stops a slow conversion at the time limit without holding up the server', async () => {
		// Tens of seconds of Turndown: its time grows with the square of the
		// siblings under one element.
		const flat = `<div>${'<span>word </span>'.repeat(200_000)}</div>`;
		const epub = buildEpub([{ name: 'ch1.xhtml', xhtml: flat }]);
		let longestGap = 0;
		let last = performance.now();
		const tick = setInterval(() => {
			const now = performance.now();
			longestGap = Math.max(longestGap, now - last);
			last = now;
		}, 10);
		const started = performance.now();
		try {
			const outcome = parseDocumentInWorker(epub, 'flat.epub', 1000);
			await expect(outcome).rejects.toBeInstanceOf(DocumentImportError);
			await expect(outcome).rejects.toThrow(/took too long/);
		} finally {
			clearInterval(tick);
		}
		expect(performance.now() - started).toBeLessThan(5000);
		expect(longestGap).toBeLessThan(2000);
	});
});

describe('parseDocumentInWorker limits', () => {
	const small = () => buildEpub([{ name: 'ch1.xhtml', xhtml: '<h1>One</h1><p>Text.</p>' }]);

	it('turns a file away while two others are being read, and takes it once they finish', async () => {
		const first = parseDocumentInWorker(small(), 'a.epub');
		const second = parseDocumentInWorker(small(), 'b.epub');
		const third = parseDocumentInWorker(small(), 'c.epub');
		await expect(third).rejects.toBeInstanceOf(DocumentImportError);
		await expect(third).rejects.toThrow(/Another file is being read/);
		await expect(first).resolves.toBeDefined();
		await expect(second).resolves.toBeDefined();
		const plan = await parseDocumentInWorker(small(), 'd.epub');
		expect(plan.chapters.flatMap((c) => c.scenes).map((s) => s.bodyMd)).toEqual(['Text.']);
	});

	it('frees its place when a reading fails or runs out of time', async () => {
		const flat = `<div>${'<span>word </span>'.repeat(200_000)}</div>`;
		const slow = buildEpub([{ name: 'ch1.xhtml', xhtml: flat }]);
		await expect(parseDocumentInWorker(new Uint8Array([1]), 'x.txt')).rejects.toThrow();
		await expect(parseDocumentInWorker(slow, 'slow.epub', 300)).rejects.toThrow(/took too long/);
		await expect(parseDocumentInWorker(slow, 'slow.epub', 300)).rejects.toThrow(/took too long/);
		await expect(parseDocumentInWorker(small(), 'a.epub')).resolves.toBeDefined();
	});

	it('caps the worker heap at half the available memory, never above 2048 MB', () => {
		const gb = 2 ** 30;
		expect(workerHeapLimitMb(2 * gb)).toBe(1024);
		expect(workerHeapLimitMb(3 * gb)).toBe(1536);
		expect(workerHeapLimitMb(4 * gb)).toBe(2048);
		expect(workerHeapLimitMb(64 * gb)).toBe(2048);
	});

	it('reports a worker out of memory as a file too large, and other failures as they are', async () => {
		// A fake worker that fails the way Node reports the heap limit.
		const options: { resourceLimits?: { maxOldGenerationSizeMb?: number } }[] = [];
		const failWith = (error: Error) => {
			class FailingWorker extends EventEmitter {
				constructor(_entry: string, opts: (typeof options)[number]) {
					super();
					options.push(opts);
					setImmediate(() => this.emit('error', error));
				}
				terminate() {
					return Promise.resolve(1);
				}
			}
			return FailingWorker;
		};
		const oom = Object.assign(new Error('Worker terminated due to reaching memory limit'), {
			code: 'ERR_WORKER_OUT_OF_MEMORY'
		});
		const other = new Error('worker crashed');
		vi.resetModules();
		vi.doMock('node:worker_threads', () => ({ Worker: failWith(oom) }));
		try {
			const fresh = await import('./import-document');
			const outcome = fresh.parseDocumentInWorker(small(), 'big.epub');
			await expect(outcome).rejects.toBeInstanceOf(fresh.DocumentImportError);
			await expect(outcome).rejects.toThrow(/too large to read/);
			// The heap cap is what makes Node stop a runaway conversion this way.
			expect(options[0].resourceLimits?.maxOldGenerationSizeMb).toBeGreaterThan(0);

			vi.resetModules();
			vi.doMock('node:worker_threads', () => ({ Worker: failWith(other) }));
			const again = await import('./import-document');
			await expect(again.parseDocumentInWorker(small(), 'a.epub')).rejects.toBe(other);
		} finally {
			vi.doUnmock('node:worker_threads');
			vi.resetModules();
		}
	});
});

describe('parseDocumentInWorker start failure', () => {
	it('frees its place when the worker cannot start', async () => {
		const failure = new Error('cannot start worker');
		vi.resetModules();
		vi.doMock('node:worker_threads', () => ({
			Worker: class {
				constructor() {
					throw failure;
				}
			}
		}));
		try {
			const fresh = await import('./import-document');
			const epub = buildEpub([{ name: 'ch1.xhtml', xhtml: '<p>Text.</p>' }]);
			for (let attempt = 0; attempt < 3; attempt++) {
				await expect(fresh.parseDocumentInWorker(epub, 'a.epub')).rejects.toBe(failure);
			}
		} finally {
			vi.doUnmock('node:worker_threads');
			vi.resetModules();
		}
	});
});

describe('closeSelfClosedTags', () => {
	it('opens and closes self-closed elements that are not void', () => {
		expect(closeSelfClosedTags('<span id="p1"/><div class="x" /><a b/><svg:g/>')).toBe(
			'<span id="p1"></span><div class="x" ></div><a b></a><svg:g></svg:g>'
		);
	});

	it('leaves ordinary markup exactly as it is', () => {
		const ordinary = [
			'<p>Text <em>one</em>.</p><br/><hr /><img src="a.png" alt="x"/><BR/>',
			'<a href=x/>link</a>',
			'<p title="a/">t</p><p>1 < 2 and 3 > 2 / 4</p>',
			'<!-- <span/> --><!--> <span/><!---> <span/><!-- x --!><p/>',
			'<script>var a = "<span/>";</script><style>p{} /* <div/> */</style>',
			'<title>A <span/> title</title><textarea><b/></textarea>',
			'<!DOCTYPE html><?xml version="1.0"?></p ><![CDATA[x]]>',
			'<span/'
		];
		expect(ordinary.map(closeSelfClosedTags)).toEqual([
			ordinary[0],
			ordinary[1],
			ordinary[2],
			'<!-- <span/> --><!--> <span></span><!---> <span></span><!-- x --!><p></p>',
			ordinary[4],
			ordinary[5],
			ordinary[6],
			ordinary[7]
		]);
	});

	it('leaves everything after an unclosed comment or script alone', () => {
		const unclosed = ['<!-- <span/>', '<script><span/>', '<style x="1"><span/>', '<plaintext><b/>'];
		for (const html of unclosed) {
			expect(closeSelfClosedTags(html)).toBe(html);
		}
	});

	it('reads junk markup in linear time', () => {
		for (const junk of ['<a'.repeat(200_000), '<a "'.repeat(100_000), '<a=b/'.repeat(80_000)]) {
			const started = performance.now();
			closeSelfClosedTags(junk);
			expect(performance.now() - started).toBeLessThan(2000);
		}
	});
});

describe('parseDocument nesting limit', () => {
	const convert = (xhtml: string) =>
		parseDocument(buildEpub([{ name: 'a.xhtml', xhtml }]), 'a.epub');

	it('imports nesting up to the limit and refuses one level more', async () => {
		const at = (depth: number) => '<div>'.repeat(depth - 1) + '<p>Deepest.</p>';
		const plan = await convert(at(64));
		expect(plan.chapters[0].scenes[0].bodyMd).toContain('Deepest.');
		await expect(convert(at(65))).rejects.toThrow(/nested too deeply/);
	});

	it('does not count markup inside comments, scripts or styles', async () => {
		const deep = '<div>'.repeat(200);
		const plan = await convert(
			`<!-- ${deep} --><script>"${deep}"</script><style>${deep}</style><p>Kept.</p>`
		);
		expect(plan.chapters[0].scenes[0].bodyMd).toContain('Kept.');
	});

	it('refuses deep nesting however the markup hides it', async () => {
		const deep = '<blockquote>'.repeat(200) + 'x' + '</blockquote>'.repeat(200);
		const vectors = [
			`<!-->${deep}<!-- -->`,
			`<svg><style>${deep.replaceAll('blockquote', 'g')}</style></svg>`,
			'<math><annotation-xml encoding="text/html">' +
				'<li><section>'.repeat(300) +
				'<p>q</p>'.repeat(2000),
			'<svg><br>' + '<section>'.repeat(300),
			'<math><p>' + '<section>'.repeat(300),
			'<svg><font color="red">' + '<section>'.repeat(300),
			'<section><!x </section>>'.repeat(300),
			'<section><?x </section>>'.repeat(300),
			'<section></1 </section>>'.repeat(300),
			'<section><![CDATA[</section>>'.repeat(300)
		];
		for (const xhtml of vectors) {
			const started = performance.now();
			await expect(convert(xhtml)).rejects.toThrow(/nested too deeply/);
			expect(performance.now() - started).toBeLessThan(2000);
		}
	});

	// XHTML page-break markers are often written self-closed, which an HTML
	// parser reads as an element left open around the rest of the chapter.
	it('imports many self-closed page-break markers between paragraphs', async () => {
		const pages = (marker: (n: number) => string) =>
			Array.from({ length: 200 }, (_, n) => `${marker(n)}<p>Page ${n}.</p>`).join('');
		const markers = [
			(n: number) => `<span epub:type="pagebreak" id="page${n}" title="${n}"/>`,
			() => `<div class="pagebreak" />`,
			(n: number) => `<SPAN id="p${n}"/>`
		];
		for (const marker of markers) {
			for (const xhtml of [pages(marker), `<section>${pages(marker)}</section>`]) {
				const body = (await convert(xhtml)).chapters[0].scenes[0].bodyMd;
				expect(body).toContain('Page 0.');
				expect(body).toContain('Page 199.');
				expect(body).not.toMatch(/^ {4}/m);
			}
		}
	});

	it('keeps the text of self-closed tags that would otherwise swallow the rest', async () => {
		const body = (await convert('<p>One.</p><title/><textarea/><p>Two.</p>')).chapters[0].scenes[0]
			.bodyMd;
		expect(body).toContain('Two.');
	});

	it('stops reading markup thousands of levels deep early', async () => {
		const started = performance.now();
		await expect(convert('<div>'.repeat(200_000))).rejects.toThrow(/nested too deeply/);
		expect(performance.now() - started).toBeLessThan(2000);
	});
});

// --- AO3 fixtures ---

// The shape of an AO3 EPUB download as Calibre writes it: a preface split
// across two files, one file per chapter under a repeated #chapters wrapper,
// renamed classes, and an afterword. Placeholder text only.
function ao3Preface(rating: string): string[] {
	return [
		`<div id="preface" class="calibre1">
  <h2 class="toc-heading">Preface</h2>
  <p class="message"><b class="calibre2">The Test Work</b><br class="calibre1"/>
    Posted originally on the <a href="https://archiveofourown.org/">Archive of Our Own</a> at <a href="https://archiveofourown.org/works/123">https://archiveofourown.org/works/123</a>.</p>
  <div class="calibre1"><dl class="tags">
    <dt class="calibre3">Rating:</dt><dd class="calibre4"><a href="https://archiveofourown.org/tags/x">${rating}</a></dd>
    <dt class="calibre3">Fandom:</dt><dd class="calibre4"><a href="#">Some Fandom</a></dd>
    <dt class="calibre3">Additional Tags:</dt><dd class="calibre4"><a href="#">Tag One</a>, <a href="#">Tag &amp; Two</a></dd>
    <dt class="calibre3">Series:</dt><dd class="calibre4">Part 1 of <a href="#">The Series</a></dd>
    <dt class="calibre3">Stats:</dt><dd class="calibre5">Published: 2020-01-01 Words: 100 Chapters: 2/2</dd>
  </dl></div>
</div>`,
		`<div id="preface" class="calibre1"><div class="calibre1">
  <h1 class="calibre6">The Test Work</h1>
  <div class="byline">by <a href="#" rel="author">tester</a></div>
  <p class="calibre7">Summary</p>
  <blockquote class="userstuff"><p class="calibre7">A short summary.</p></blockquote>
  <p class="calibre7">Notes</p>
  <blockquote class="userstuff"><p class="calibre7">A work note.</p></blockquote>
</div></div>
<div class="userstuff1" id="chapters"><div class="calibre1"><div class="calibre8"></div></div></div>`
	];
}

const AO3_CHAPTERS = [
	`<div class="userstuff1" id="chapters">
<div class="calibre1">
  <h2 class="heading">
    Chapter 1: The Start
  </h2>
  <p class="calibre7">Chapter Summary</p>
  <blockquote class="userstuff"><p class="calibre7">Chapter one summary.</p></blockquote>
  <p class="calibre7">Chapter Notes</p>
  <blockquote class="userstuff"><p class="calibre7">Chapter one note.</p></blockquote>
</div>
<div class="userstuff2"><hr class="calibre8"/><p class="calibre7">First scene.</p><p class="calibre7">***</p><p class="calibre7">Second scene.</p></div>
<div class="calibre1"><div class="calibre11"></div></div>
</div>`,
	`<div class="userstuff1" id="chapters">
<div class="calibre1">
  <h2 class="heading">Chapter 2</h2>
  <p class="calibre7">Chapter Notes</p>
  <div class="endnote-link">See the end of the chapter for <a href="#endnotes2">notes</a></div>
</div>
<div class="userstuff2"><p class="calibre7">Only scene.</p></div>
<div class="calibre1" id="endnotes2">
  <p class="calibre7">Chapter End Notes</p>
  <blockquote class="userstuff"><p class="calibre7">Chapter two end note.</p></blockquote>
</div>
</div>`
];

const AO3_AFTERWORD = `<div id="afterword" class="calibre1">
  <h2 class="toc-heading">Afterword</h2>
  <p class="calibre7">End Notes</p>
  <blockquote class="userstuff"><p class="calibre7">A work end note.</p></blockquote>
  <div class="calibre1"><dl class="calibre7"><dt class="calibre1">Works inspired by this one</dt><dd><a href="#">Another Work</a> by someone</dd></dl></div>
  <p class="message">Please <a href="#">drop by the Archive and comment</a> to let the creator know if you enjoyed their work!</p>
</div>`;

function buildAo3Epub(bodies: string[], publisher = 'Archive of Our Own'): Uint8Array {
	const manifest = bodies
		.map(
			(_, i) => `<item id="h${i}" href="w_split_${i}.xhtml" media-type="application/xhtml+xml"/>`
		)
		.join('');
	const spine = bodies.map((_, i) => `<itemref idref="h${i}"/>`).join('');
	const files: Record<string, string> = {
		mimetype: 'application/epub+zip',
		'META-INF/container.xml': `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
		'content.opf': `<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>The Test Work</dc:title>
    <dc:creator>tester</dc:creator>
    <dc:publisher>${publisher}</dc:publisher>
  </metadata>
  <manifest>${manifest}</manifest>
  <spine>${spine}</spine>
</package>`
	};
	bodies.forEach((body, i) => {
		files[`w_split_${i}.xhtml`] =
			`<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body class="calibre">${body}</body></html>`;
	});
	return zip(files);
}

describe('parseDocument (AO3 epub)', () => {
	const fullWork = (rating = 'Explicit') =>
		buildAo3Epub([...ao3Preface(rating), ...AO3_CHAPTERS, AO3_AFTERWORD]);

	it('keeps the preface and afterword out of the chapters', async () => {
		const plan = await parseDocument(fullWork(), 'w.epub');
		expect(plan.story.title).toBe('The Test Work');
		expect(plan.story.author).toBe('tester');
		expect(plan.chapters.map((c) => c.title)).toEqual(['The Start', null]);
		const prose = plan.chapters.flatMap((c) => c.scenes.map((s) => s.bodyMd)).join('\n');
		expect(prose).not.toMatch(/Archive of Our Own|Notes|Summary|Works inspired|drop by/);
	});

	it('splits each chapter into scenes on its scene breaks', async () => {
		const plan = await parseDocument(fullWork(), 'w.epub');
		expect(plan.chapters[0].scenes.map((s) => s.bodyMd)).toEqual(['First scene.', 'Second scene.']);
		expect(plan.chapters[1].scenes.map((s) => s.bodyMd)).toEqual(['Only scene.']);
	});

	it('maps the summary, rating, and chapter summaries onto the story', async () => {
		const plan = await parseDocument(fullWork(), 'w.epub');
		expect(plan.story.descriptionMd).toBe('A short summary.');
		expect(plan.story.isAdult).toBe(true);
		expect(plan.chapters[0].summaryMd).toBe('Chapter one summary.');
		expect(plan.chapters[1].summaryMd).toBeNull();
		expect(plan.problems).toEqual([]);
	});

	it('flags Mature works adult and leaves other ratings alone', async () => {
		expect((await parseDocument(fullWork('Mature'), 'w.epub')).story.isAdult).toBe(true);
		expect((await parseDocument(fullWork('Teen And Up Audiences'), 'w.epub')).story.isAdult).toBe(
			false
		);
	});

	it('turns the tag list and every note into story notes', async () => {
		const plan = await parseDocument(fullWork(), 'w.epub');
		const notes = plan.freeformNotes ?? [];
		expect(notes.map((n) => [n.title, n.scene, n.pinned])).toEqual([
			['Archive of Our Own details', null, true],
			['Notes', null, false],
			['Chapter 1: The Start notes', { chapter: 0, index: 0 }, false],
			['Chapter 2 end notes', { chapter: 1, index: 0 }, false],
			['End notes', null, false]
		]);
		expect(notes[0].bodyMd).toBe(
			[
				'Imported from https://archiveofourown.org/works/123',
				'',
				'- **Rating:** Explicit',
				'- **Fandom:** Some Fandom',
				'- **Additional Tags:** Tag One, Tag & Two',
				'- **Series:** Part 1 of The Series'
			].join('\n')
		);
		expect(notes.map((n) => n.bodyMd).slice(1)).toEqual([
			'A work note.',
			'Chapter one note.',
			'Chapter two end note.',
			'A work end note.'
		]);
	});

	it('reads a one-chapter work with no chapter heading', async () => {
		const oneShot = `<div id="chapters" class="userstuff1"><div class="userstuff2"><p class="calibre7">The whole story.</p></div></div>`;
		const plan = await parseDocument(
			buildAo3Epub([...ao3Preface('General Audiences'), oneShot]),
			'w.epub'
		);
		expect(plan.chapters).toEqual([
			{
				title: null,
				summaryMd: null,
				scenes: [{ title: null, status: null, bodyMd: 'The whole story.' }]
			}
		]);
	});

	it('refuses a chapter spread over files too large together, before converting any', async () => {
		const part = `<div id="chapters"><div class="userstuff2"><p>${'word '.repeat(800_000)}</p></div></div>`;
		const spy = vi.spyOn(TurndownService.prototype, 'turndown');
		try {
			const epub = buildAo3Epub([...ao3Preface('General Audiences'), part, part, part]);
			await expect(parseDocument(epub, 'w.epub')).rejects.toThrow(/section too large/);
			expect(spy).not.toHaveBeenCalled();
		} finally {
			spy.mockRestore();
		}
	});

	it('keeps headings and chapter lines inside the prose', async () => {
		const chapter = `<div id="chapters"><div><h2 class="heading">Chapter 1: One</h2></div><div><p>Chapter 1</p><h3>Part A</h3><p>Text.</p><p>* * *</p><h3>Part B</h3><p>More.</p></div></div>`;
		const plan = await parseDocument(buildAo3Epub([...ao3Preface('Explicit'), chapter]), 'w.epub');
		expect(plan.chapters[0].scenes.map((s) => s.bodyMd)).toEqual([
			'Chapter 1\n\n### Part A\n\nText.',
			'### Part B\n\nMore.'
		]);
	});

	it('gives a chapter with notes but no prose one empty scene for its notes', async () => {
		const chapter = `<div id="chapters"><div><h2 class="heading">Chapter 1</h2><p>Chapter Notes</p><blockquote><p>Note.</p></blockquote></div><div id="endnotes1"><p>Chapter End Notes</p><blockquote><p>End.</p></blockquote></div></div>`;
		const plan = await parseDocument(buildAo3Epub([...ao3Preface('Explicit'), chapter]), 'w.epub');
		expect(plan.chapters[0].scenes).toEqual([{ title: null, status: null, bodyMd: '' }]);
		expect(
			plan.freeformNotes?.filter((n) => n.title?.startsWith('Chapter')).map((n) => n.scene)
		).toEqual([
			{ chapter: 0, index: 0 },
			{ chapter: 0, index: 0 }
		]);
	});

	it('finds chapter headings by their text when the class was renamed', async () => {
		const chapters = `<div id="chapters"><div><h2 class="calibre9">Chapter 1: One</h2></div><div><p>A.</p></div><div><h2 class="calibre9">Chapter 2: Two</h2></div><div><p>B.</p></div></div>`;
		const plan = await parseDocument(buildAo3Epub([...ao3Preface('Explicit'), chapters]), 'w.epub');
		expect(plan.chapters.map((c) => c.title)).toEqual(['One', 'Two']);
	});

	it('does not lose prose after a closed void tag', async () => {
		const chapter = `<div id="chapters"><div><h2 class="heading">Chapter 1</h2></div><div><p>a<br></br>b</p></div><div><p>second</p></div></div>`;
		const plan = await parseDocument(buildAo3Epub([...ao3Preface('Explicit'), chapter]), 'w.epub');
		expect(plan.chapters).toHaveLength(1);
		expect(plan.chapters[0].scenes.map((s) => s.bodyMd)).toEqual([
			expect.stringMatching(/^a\s+b\n\nsecond$/)
		]);
	});

	it('skips a CDATA section when finding elements', async () => {
		const chapter = `<div id="chapters"><div><h2 class="heading">Chapter 1: One</h2></div><div><p>x<![CDATA[ <div> ]]></p></div><div><p>second</p></div></div>`;
		const plan = await parseDocument(buildAo3Epub([...ao3Preface('Explicit'), chapter]), 'w.epub');
		expect(plan.chapters.map((c) => c.title)).toEqual(['One']);
		expect(plan.story.isAdult).toBe(true);
	});

	it('reads the same markup the ordinary way when the publisher is not AO3', async () => {
		const plan = await parseDocument(
			buildAo3Epub([...ao3Preface('Explicit'), ...AO3_CHAPTERS], 'Someone Else'),
			'w.epub'
		);
		expect(plan.story.isAdult).toBeUndefined();
		expect(plan.chapters[0].title).toBe('Preface');
	});
});

// Rewrite the uncompressed size a zip declares for one entry, in both the
// central directory and the local header, to model an archive that lies about
// how large its contents are.
function setDeclaredSize(archive: Uint8Array, name: string, size: number): Uint8Array {
	const out = archive.slice();
	const view = new DataView(out.buffer);
	let eocd = out.length - 22;
	while (view.getUint32(eocd, true) !== 0x06054b50) eocd--;
	const count = view.getUint16(eocd + 10, true);
	let offset = view.getUint32(eocd + 16, true);
	for (let i = 0; i < count; i++) {
		const nameLength = view.getUint16(offset + 28, true);
		const extra = view.getUint16(offset + 30, true);
		const comment = view.getUint16(offset + 32, true);
		const entryName = new TextDecoder().decode(out.subarray(offset + 46, offset + 46 + nameLength));
		if (entryName === name) {
			view.setUint32(offset + 24, size, true);
			view.setUint32(view.getUint32(offset + 42, true) + 22, size, true);
			return out;
		}
		offset += 46 + nameLength + extra + comment;
	}
	throw new Error(`no entry named ${name}`);
}

// fflate rejects a deflated entry that declares more than its maximum ratio
// before our guards run, so the size-guard tests use stored entries.
function storedDocx(bodyXml: string): Uint8Array {
	return zipSync(unzipSync(buildDocx(bodyXml)), { level: 0 });
}

describe('parseDocument (errors)', () => {
	it('rejects an unsupported extension', async () => {
		await expect(parseDocument(new Uint8Array([1, 2, 3]), 'file.txt')).rejects.toBeInstanceOf(
			DocumentImportError
		);
	});

	it('rejects a Word document with an entry declared too large to unpack', async () => {
		const docx = setDeclaredSize(
			storedDocx(paragraph('Hello.')),
			'word/document.xml',
			60 * 1024 * 1024
		);
		await expect(parseDocument(docx, 'big.docx')).rejects.toThrow(/too large to import/);
	});

	it('rejects a Word document whose entries add up to too much once unpacked', async () => {
		let docx = storedDocx(paragraph('Hello.'));
		for (const name of [
			'[Content_Types].xml',
			'_rels/.rels',
			'docProps/core.xml',
			'word/document.xml',
			'word/media/image1.png'
		]) {
			docx = setDeclaredSize(docx, name, 45 * 1024 * 1024);
		}
		await expect(parseDocument(docx, 'big.docx')).rejects.toThrow(
			/too large to import once unpacked/
		);
	});

	it('counts stored entries by their stored size, not the size they declare', async () => {
		await expect(
			parseDocument(overlappingStoredZip(11, 20 * 1024 * 1024), 'overlap.docx')
		).rejects.toThrow(/too large to import once unpacked/);
	});

	it('never unpacks more of an entry than the archive declares', async () => {
		const padding = 'x'.repeat(8 * 1024 * 1024);
		const docx = setDeclaredSize(
			buildDocx(paragraph('Opening.') + paragraph(padding) + paragraph('SENTINEL')),
			'word/document.xml',
			1024
		);
		const outcome = await parseDocument(docx, 'bomb.docx').then(
			(plan) => JSON.stringify(plan),
			(err: unknown) => err
		);
		if (typeof outcome === 'string') expect(outcome).not.toContain('SENTINEL');
		else expect(outcome).toBeInstanceOf(DocumentImportError);
	});

	it('rejects an empty file', async () => {
		await expect(parseDocument(new Uint8Array(), 'file.docx')).rejects.toBeInstanceOf(
			DocumentImportError
		);
	});
});
