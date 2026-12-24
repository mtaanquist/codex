import { stripControlCharacters } from '../control-characters.ts';
import { slugify } from '../slug.ts';
import { findAssetReferences, renderEpubMarkdown, rewriteAssetReferences } from '../markdown.ts';
import { cssEscape, DEFAULT_PAGE_SETUP, lineHeightCss, type PageSetup } from '../page-setup.ts';
import type { AssetLoader, AssetRef, ExportStory, StoryContent } from './export.ts';
import { assetEntry, textEntry, type ZipArchive, type ZipEntry } from './zip-stream.ts';
import { extensionFor } from './media-types.ts';
import { chapterLabels, chapterRoleOf, type ChapterRole } from '../chapter-role.ts';

// A minimal EPUB 3 by hand: it is a zip whose first entry is the literal
// string "application/epub+zip", stored uncompressed, plus a container
// pointer, an OPF manifest and spine, a nav document, and XHTML chapters.
// The libraries in this space are stale; owning ~150 lines beats them.

function escapeXml(text: string): string {
	return text
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;');
}

// EPUB stays reflowable: the reading device owns page size, margins, and
// usually fonts. Only the bookish parts of the page setup carry over -
// paragraph style, the scene-break text, and explicit page breaks.
function epubStyle(setup: PageSetup): string {
	// The default alignment carries over; the reading device still owns the
	// font, so a custom writing font does not reach EPUB.
	const align = `text-align: ${setup.textAlign};`;
	const paragraph =
		setup.paragraphStyle === 'indent'
			? `p { margin: 0 0 1em; text-indent: 1.25em; ${align} }
p:first-of-type { text-indent: 0; }`
			: `p { margin: 0 0 1em; text-indent: 0; ${align} }`;
	const sceneBreak = setup.sceneBreak
		? `hr.scene-break { border: 0; text-align: center; margin: 2em 0; }
hr.scene-break::after { content: '${cssEscape(setup.sceneBreak)}'; }`
		: `hr.scene-break { border: 0; margin: 2em 0; }`;
	return `body { font-family: serif; line-height: ${lineHeightCss(setup)}; }
h1 { text-align: center; margin: 2em 0 1.5em; }
img { max-width: 100%; }
${paragraph}
${sceneBreak}
p.align-center { text-align: center; text-indent: 0; }
p.align-right { text-align: right; text-indent: 0; }
p.align-justify { text-align: justify; }
.page-break { break-after: page; }`;
}

// The EPUB structural vocabulary term for each role. The vocabulary has no
// term for an author's note, so it gets only its place in the book.
const ROLE_TYPES: Record<ChapterRole, string | null> = {
	dedication: 'dedication',
	foreword: 'foreword',
	prologue: 'prologue',
	epilogue: 'epilogue',
	afterword: 'afterword',
	acknowledgements: 'acknowledgments',
	authors_note: null
};

// Roles that count as front matter when they open the book. Front matter is
// the run of these before anything else; a prologue already belongs to the
// story, so the body starts there.
const FRONT_ROLES = new Set<ChapterRole>([
	'dedication',
	'foreword',
	'acknowledgements',
	'authors_note'
]);

// The epub:type of each section and where the body of the book starts (the
// first section that is not front matter, or -1 when there is none).
// A null role is a regular chapter; the unfiled scenes count as one too.
export function sectionTypes(roles: (ChapterRole | null)[]): {
	types: string[];
	bodyStart: number;
} {
	const bodyStart = roles.findIndex((role) => !role || !FRONT_ROLES.has(role));
	const types = roles.map((role, index) => {
		if (!role) return 'chapter';
		const front = bodyStart === -1 || index < bodyStart;
		return ROLE_TYPES[role] ?? (front ? 'frontmatter' : 'backmatter');
	});
	return { types, bodyStart };
}

function xhtmlDocument(title: string, body: string, language: string): string {
	return stripControlCharacters(`<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${language}" xml:lang="${language}">
<head><title>${escapeXml(title)}</title><link rel="stylesheet" href="style.css"/></head>
<body>${body}</body>
</html>`);
}

export async function buildEpub(
	story: ExportStory,
	content: StoryContent,
	loadAssets: AssetLoader,
	coverAssetId: string | null,
	setup: PageSetup = DEFAULT_PAGE_SETUP,
	language = 'en'
): Promise<ZipArchive> {
	const { chapters: chapterList, scenes: sceneList } = content;

	const referenced = sceneList.flatMap((scene) => findAssetReferences(scene.bodyMd));
	const wanted = [...new Set([...referenced, ...(coverAssetId ? [coverAssetId] : [])])];
	const loaded = await loadAssets(wanted);
	const images = new Map<string, AssetRef>(loaded.map((asset) => [asset.id, asset]));
	const imageFile = (id: string) =>
		`images/${id}.${extensionFor(images.get(id)?.contentType ?? '')}`;

	// Sections: each chapter is one XHTML file; chapterless scenes close
	// the book as an unfiled section.
	type Section = { id: string; title: string; role: ChapterRole | null; html: string };
	const sections: Section[] = [];
	const renderScenes = (list: typeof sceneList) =>
		list
			.map((scene) => {
				const body = rewriteAssetReferences(scene.bodyMd, (id) =>
					images.has(id) ? imageFile(id) : ''
				);
				return renderEpubMarkdown(body);
			})
			.join('\n<hr class="scene-break"/>\n');
	const titles = chapterLabels(chapterList, sceneList);
	chapterList.forEach((chapter, index) => {
		const inChapter = sceneList.filter((scene) => scene.chapterId === chapter.id);
		if (inChapter.length === 0) return;
		const title = titles[index];
		sections.push({
			id: `ch${index + 1}`,
			title,
			role: chapterRoleOf(chapter.role),
			html: `<h1>${escapeXml(title)}</h1>\n${renderScenes(inChapter)}`
		});
	});
	const unfiled = sceneList.filter((scene) => scene.chapterId === null);
	if (unfiled.length > 0) {
		sections.push({
			id: 'unfiled',
			title: 'Unfiled scenes',
			role: null,
			html: `<h1>Unfiled scenes</h1>\n${renderScenes(unfiled)}`
		});
	}

	const manifestItems = [
		'<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
		'<item id="style" href="style.css" media-type="text/css"/>',
		...sections.map(
			(section) =>
				`<item id="${section.id}" href="${section.id}.xhtml" media-type="application/xhtml+xml"/>`
		),
		...[...images.values()].map(
			(asset) =>
				`<item id="img-${asset.id}" href="${imageFile(asset.id)}" media-type="${asset.contentType}"${
					asset.id === coverAssetId ? ' properties="cover-image"' : ''
				}/>`
		)
	];
	// The contents page is in the spine because the toc landmark links to it,
	// and out of the reading order so the book still opens on its first section.
	const spineItems = [
		'<itemref idref="nav" linear="no"/>',
		...sections.map((section) => `<itemref idref="${section.id}"/>`)
	];

	const opf = stripControlCharacters(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="pub-id">urn:uuid:${story.id}</dc:identifier>
<dc:title>${escapeXml(story.title)}</dc:title>
${story.author ? `<dc:creator>${escapeXml(story.author)}</dc:creator>` : ''}
<dc:language>${language}</dc:language>
<meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')}</meta>
</metadata>
<manifest>
${manifestItems.join('\n')}
</manifest>
<spine>
${spineItems.join('\n')}
</spine>
</package>`);

	const { types, bodyStart } = sectionTypes(sections.map((section) => section.role));
	const landmarks = [
		'<li><a epub:type="toc" href="nav.xhtml#toc">Contents</a></li>',
		...(bodyStart >= 0
			? [
					`<li><a epub:type="bodymatter" href="${sections[bodyStart].id}.xhtml">${escapeXml(
						sections[bodyStart].title
					)}</a></li>`
				]
			: [])
	];
	const nav = xhtmlDocument(
		story.title,
		`<nav epub:type="toc" id="toc"><h1>${escapeXml(story.title)}</h1><ol>${sections
			.map((section) => `<li><a href="${section.id}.xhtml">${escapeXml(section.title)}</a></li>`)
			.join('')}</ol></nav>
<nav epub:type="landmarks" hidden=""><ol>${landmarks.join('')}</ol></nav>`,
		language
	);

	const entries: ZipEntry[] = [
		// Per the spec: first entry, exactly this name, stored uncompressed.
		{ ...textEntry('mimetype', 'application/epub+zip'), stored: true },
		textEntry(
			'META-INF/container.xml',
			`<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`
		),
		textEntry('OEBPS/content.opf', opf),
		textEntry('OEBPS/nav.xhtml', nav),
		textEntry('OEBPS/style.css', epubStyle(setup))
	];
	sections.forEach((section, index) => {
		const html = `<section epub:type="${types[index]}">\n${section.html}\n</section>`;
		entries.push(
			textEntry(`OEBPS/${section.id}.xhtml`, xhtmlDocument(section.title, html, language))
		);
	});
	for (const asset of images.values()) {
		entries.push(assetEntry(`OEBPS/${imageFile(asset.id)}`, asset));
	}

	return {
		// Slugify like the zip and PDF paths, so a non-ASCII title yields a clean
		// ASCII filename instead of a mangled one.
		filename: `${slugify(story.title, 'story')}.epub`,
		entries
	};
}
