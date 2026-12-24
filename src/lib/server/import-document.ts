import { randomUUID } from 'node:crypto';
import { totalmem } from 'node:os';
import { resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { unzipSync, zipSync, strFromU8 } from 'fflate';
import TurndownService from 'turndown';
import HTMLParser from '@mixmark-io/domino/lib/HTMLParser.js';
import mammoth from 'mammoth';
import { nestInlineFormatting } from './import-inline';
import {
	detectStructure,
	markdownToBlocks,
	removedProblems,
	shortList,
	splitScenes,
	type DocBlock
} from '../import-document-structure';
import {
	parseStoryZip,
	StoryZipError,
	type ImportedAsset,
	type ImportedFreeformNote,
	type ImportedScene,
	type ImportPlan
} from '../import-markdown';
import { stripControlCharacters } from '../control-characters.ts';
import { MAX_PROSE_CHARS } from './prose-limit.ts';
import { extensionFor, sniffImageType } from './media-types';
import { parseAo3Bodies, type Ao3Work } from './import-ao3';
import { decodeXml, odtMetadata, odtToHtml, OdtNotText, XmlError, XmlTooDeep } from './import-odt';

// Builds an ImportPlan from a Word (.docx), OpenDocument (.odt) or EPUB (.epub) manuscript: convert
// the document to markdown blocks, let detectStructure guess chapters and
// scenes, and carry embedded images as assets the importer can store. Pure over
// the file bytes; previewImport/runImport take it from here, exactly as they do
// a story-export zip.

export class DocumentImportError extends Error {}

const MAX_INPUT_BYTES = 25 * 1024 * 1024;
const MAX_ENTRIES = 5000;
const MAX_ENTRY_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
// One EPUB spine document, in bytes. Converting one takes roughly 40 to 60
// times its size in memory, so this keeps a conversion well under a gigabyte.
// A whole novel in a single file is a few megabytes.
const MAX_SPINE_FILE_BYTES = 10 * 1024 * 1024;
// The XML of a Word or OpenDocument file, all parts together, in bytes. mammoth holds
// about 100 times this in memory while reading it; a long novel's XML is a
// few megabytes.
const MAX_DOCX_XML_BYTES = 10 * 1024 * 1024;

// Any file the import takes: a manuscript by its extension, or else a Codex
// export. Refuses text that could be imported but never saved again, and more of
// it than one manuscript may hold, which the server would then have to count.
export async function parseUpload(bytes: Uint8Array, filename: string): Promise<ImportPlan> {
	let plan: ImportPlan;
	try {
		plan = /\.(docx|odt|epub)$/i.test(filename)
			? await parseDocument(bytes, filename)
			: parseStoryZip(bytes);
	} catch (err) {
		if (err instanceof StoryZipError) throw new DocumentImportError(err.message);
		throw err;
	}
	plan = withoutControlCharacters(plan);
	const sceneTexts = (scene: ImportedScene) => [
		scene.bodyMd,
		scene.summaryMd ?? '',
		...(scene.markers ?? []).map((marker) => marker.note ?? '')
	];
	const texts = [
		plan.story.descriptionMd,
		...plan.chapters.flatMap((chapter) => [
			chapter.summaryMd ?? '',
			...chapter.scenes.flatMap(sceneTexts)
		]),
		...plan.unfiled.flatMap(sceneTexts),
		...plan.notes.map((note) => note.notesMd),
		...(plan.freeformNotes ?? []).map((note) => note.bodyMd),
		...(plan.waitingDrafts ?? []).map((draft) => draft.textMd)
	];
	if (texts.some((text) => text.length > MAX_PROSE_CHARS)) {
		throw new DocumentImportError(
			'This file has a scene or note longer than Codex can save (2 million characters). Split it into smaller ones, then import it again.'
		);
	}
	if (
		textSize({ ...plan, assets: [] }) > MAX_MARKDOWN_CHARS ||
		textSize({ ...plan.story, descriptionMd: '' }) > MAX_STORY_FIELD_CHARS
	) {
		throw new DocumentImportError(TOO_LARGE);
	}
	return plan;
}

// A plan with the characters Postgres or an EPUB cannot hold taken out of every
// text in it.
function withoutControlCharacters<T>(value: T): T;
function withoutControlCharacters(value: unknown): unknown {
	if (typeof value === 'string') return stripControlCharacters(value);
	if (Array.isArray(value)) return value.map(withoutControlCharacters);
	if (!value || Object.getPrototypeOf(value) !== Object.prototype) return value; // bytes, dates
	return Object.fromEntries(
		Object.entries(value).map(([key, part]) => [key, withoutControlCharacters(part)])
	);
}

// The text in a plan or a part of it, each piece counted as a little more than its
// length, so a long list of short ones adds up too.
function textSize(value: unknown): number {
	if (typeof value === 'string') return value.length + 50;
	if (!value || typeof value !== 'object') return 0;
	return Object.values(value).reduce<number>((sum, part) => sum + textSize(part), 0);
}

export async function parseDocument(bytes: Uint8Array, filename: string): Promise<ImportPlan> {
	if (bytes.length === 0) throw new DocumentImportError('This file is empty.');
	if (bytes.length > MAX_INPUT_BYTES) {
		throw new DocumentImportError('This file is too large to import (the limit is 25 MB).');
	}
	const extension = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
	if (extension === 'docx') return parseDocx(bytes, filename);
	if (extension === 'odt') return parseOdt(bytes, filename);
	if (extension === 'epub') return parseEpub(bytes, filename);
	throw new DocumentImportError(
		'Codex can import Word (.docx), OpenDocument (.odt) and EPUB (.epub) files.'
	);
}

// Converting a document can take tens of seconds (Turndown slows with the
// square of the siblings under one element) and unpacking a zip takes seconds
// too, so the request path reads every import in a worker thread, which keeps the server answering other requests and is
// stopped after the time limit. The worker runs the TypeScript source, which
// the production image ships for the background worker; the path is resolved
// from the working directory because the bundled server code lives elsewhere.
const WORKER_ENTRY = resolve('src/lib/server/import-document-worker.ts');
const PARSE_TIME_LIMIT_MS = 30_000;
const TOO_SLOW = 'This file took too long to read. Try splitting it into smaller files.';
const TOO_LARGE = 'This file is too large to read. Try splitting it into smaller files.';
const BUSY = 'Another file is being read. Try again in a minute.';
const SECTION_TOO_LARGE =
	'This EPUB has a section too large to import. Try splitting it into smaller files.';
// Each conversion can hold hundreds of megabytes and a core for the full time
// limit, so only this many run at once across the whole server; more are
// turned away rather than queued.
const MAX_RUNNING_CONVERSIONS = 2;
let runningConversions = 0;
// A worker that passes its heap limit is stopped by Node with
// ERR_WORKER_OUT_OF_MEMORY. Node's own default for a worker is about half the
// available memory, up to 2048 MB, and the cap must never be above that: on a
// small server a higher cap lets two conversions push the machine into the
// kernel's out-of-memory killer instead. A Word document at the 10 MB XML limit
// made of short formatted runs needed about 850 MB of heap, so 2048 MB leaves
// room for real files on hosts with 4 GB or more.
export function workerHeapLimitMb(availableBytes: number): number {
	return Math.max(1, Math.min(2048, Math.floor(availableBytes / 2 / 2 ** 20)));
}
// constrainedMemory() is the cgroup limit, 0 when unknown, and can exceed the
// physical memory when there is no limit.
const WORKER_HEAP_LIMIT_MB = workerHeapLimitMb(
	Math.min(process.constrainedMemory() || totalmem(), totalmem())
);

type WorkerReply = { plan: ImportPlan } | { importError: string };

export function parseDocumentInWorker(
	bytes: Uint8Array,
	filename: string,
	timeLimitMs = PARSE_TIME_LIMIT_MS
): Promise<ImportPlan> {
	if (runningConversions >= MAX_RUNNING_CONVERSIONS) {
		return Promise.reject(new DocumentImportError(BUSY));
	}
	let worker: Worker;
	try {
		worker = new Worker(WORKER_ENTRY, {
			workerData: { bytes, filename },
			resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_LIMIT_MB }
		});
	} catch (err) {
		return Promise.reject(err);
	}
	// Counted only once the worker exists, so a failed start holds no slot.
	runningConversions++;
	return new Promise((resolvePlan, reject) => {
		// The slot is freed once the worker has stopped, before the caller hears
		// back, so a caller that settles can start another conversion at once.
		const settle = (outcome: () => void) => {
			clearTimeout(timer);
			worker.removeAllListeners();
			// Errors after this point have nowhere to go.
			worker.on('error', () => {});
			const release = () => {
				runningConversions--;
				outcome();
			};
			worker.terminate().then(release, release);
		};
		const timer = setTimeout(
			() => settle(() => reject(new DocumentImportError(TOO_SLOW))),
			timeLimitMs
		);
		worker.once('message', (reply: WorkerReply) =>
			settle(() =>
				'plan' in reply
					? resolvePlan(reply.plan)
					: reject(new DocumentImportError(reply.importError))
			)
		);
		worker.once('error', (err) =>
			settle(() =>
				reject(
					(err as NodeJS.ErrnoException).code === 'ERR_WORKER_OUT_OF_MEMORY'
						? new DocumentImportError(TOO_LARGE)
						: err
				)
			)
		);
		worker.once('exit', (code) =>
			settle(() => reject(new Error(`Document import worker exited with code ${code}`)))
		);
	});
}

// Turndown's time grows with the square of the nesting depth (a blockquote
// prefixes every line inside it once per level), so markup deeper than real
// books go is refused before conversion. Every element counts, so a list item
// is two levels (list and item) and a table cell four (table, body, row,
// cell). Word lists stop at nine levels, and AO3 and Calibre output nests a
// handful of elements deep.
const MAX_NESTING_DEPTH = 64;
// Markdown one document may produce, in characters: as much as the largest
// file Codex accepts, far beyond any real manuscript.
const MAX_MARKDOWN_CHARS = MAX_INPUT_BYTES;
// Title, author, labels and settings of a story together, all short fields.
const MAX_STORY_FIELD_CHARS = 500_000;

const NESTED_TOO_DEEPLY =
	'This file has formatting nested too deeply to import. Try saving it again from another program.';

// Turndown's own parser, used directly so the nesting can be measured on the
// tree it will convert and the markup is parsed only once.
type ElementStack = { elements: unknown[]; push(element: unknown): void };
const ElementStackBase = HTMLParser.ElementStack as unknown as new () => ElementStack;

class TooDeep extends Error {}

// The parser checks its stack of open elements on most tags, so markup tens of
// thousands of levels deep takes minutes to parse. A stack deeper than this
// stops the parse early. Open elements are normally the ancestors of the next
// one, so this is past the nesting limit plus the three wrapping elements; a
// table can leave a few more open than the tree is deep, hence the margin.
const MAX_OPEN_ELEMENTS = 2 * MAX_NESTING_DEPTH + 3;

class BoundedElementStack extends ElementStackBase {
	push(element: unknown) {
		if (this.elements.length >= MAX_OPEN_ELEMENTS) throw new TooDeep();
		super.push(element);
	}
}

// Parses an HTML fragment the way Turndown does (inside its own wrapper, so
// the result converts exactly as the string would) and returns the wrapper.
function parseHtml(html: string): HTMLElement {
	HTMLParser.ElementStack = BoundedElementStack;
	let parser: InstanceType<typeof HTMLParser>;
	try {
		parser = new HTMLParser();
	} finally {
		HTMLParser.ElementStack = ElementStackBase;
	}
	try {
		parser.parse(`<x-turndown id="turndown-root">${html}</x-turndown>`, true);
	} catch (err) {
		if (err instanceof TooDeep) throw new DocumentImportError(NESTED_TOO_DEEPLY);
		throw err;
	}
	return parser.document().getElementById('turndown-root')!;
}

// The deepest element nesting under root, its children being at depth 1.
// Iterative, so markup of any depth cannot overflow the stack.
function nestingDepth(root: Element): number {
	let max = 0;
	const pending: [Element, number][] = [[root, 0]];
	while (pending.length > 0) {
		const [element, depth] = pending.pop()!;
		if (depth > max) max = depth;
		for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
			pending.push([child, depth + 1]);
		}
	}
	return max;
}

type MarkdownBudget = { chars: number };

function newBudget(): MarkdownBudget {
	return { chars: MAX_MARKDOWN_CHARS };
}

// Turndown escapes literal markdown characters in text, which would turn a
// scene break typed as "***" into "\*\*\*" and hide it from the detector.
// Manuscripts rarely contain deliberate markdown syntax, so leaving text
// verbatim is both safer for break detection and more faithful to the source.
function htmlToMarkdown(html: string, budget: MarkdownBudget): string {
	const root = parseHtml(html);
	if (nestingDepth(root) > MAX_NESTING_DEPTH) throw new DocumentImportError(NESTED_TOO_DEEPLY);
	nestInlineFormatting(root);
	const service = new TurndownService({
		headingStyle: 'atx',
		bulletListMarker: '-',
		codeBlockStyle: 'fenced',
		hr: '* * *',
		emDelimiter: '*'
	});
	service.escape = (text) => text;
	service.remove(['script', 'style', 'title']);
	let markdown: string;
	try {
		markdown = service.turndown(root);
	} catch (err) {
		// Turndown recurses once per nesting level, so a stack overflow is
		// reported as nesting.
		if (err instanceof RangeError) throw new DocumentImportError(NESTED_TOO_DEEPLY);
		throw err;
	}
	budget.chars -= markdown.length;
	if (budget.chars < 0) {
		throw new DocumentImportError('This file has too much text to import as one story.');
	}
	return markdown;
}

function htmlToBlocks(html: string, budget: MarkdownBudget): DocBlock[] {
	return markdownToBlocks(htmlToMarkdown(html, budget));
}

function fileStem(filename: string): string {
	const base = filename.split(/[\\/]/).pop() ?? filename;
	return base
		.replace(/\.[^.]+$/, '')
		.replace(/[_-]+/g, ' ')
		.trim();
}

function buildPlan(
	title: string | null,
	author: string | null,
	chapters: ImportPlan['chapters'],
	assets: ImportedAsset[],
	problems: string[]
): ImportPlan {
	return {
		story: {
			title: title?.trim() || 'Imported story',
			author: author?.trim() || null,
			brief: null,
			descriptionMd: ''
		},
		chapters,
		unfiled: [],
		notes: [],
		assets,
		problems
	};
}

// --- DOCX ---

async function parseDocx(bytes: Uint8Array, filename: string): Promise<ImportPlan> {
	// mammoth's zip reader inflates every entry in full whatever size it
	// declares, so unpack with the size guards first (fflate never writes past
	// the declared size) and hand mammoth an uncompressed copy of what survived.
	const entries = jszipNames(unzipGuarded(bytes, 'Word document'));
	// mammoth applies a style map stored in the file itself, which Codex never
	// writes: a large one is slow to match against, and one can drop all text.
	delete entries['mammoth/style-map'];
	if (docxXmlBytes(entries) > MAX_DOCX_XML_BYTES) {
		throw new DocumentImportError(
			'This Word document is too large to import. Try splitting it into smaller files.'
		);
	}
	const bounded = zipSync(entries, { level: 0 });

	const assets: ImportedAsset[] = [];
	const convertImage = mammoth.images.imgElement(async (image) => {
		const buffer = await image.read();
		const id = randomUUID();
		const path = `${id}.${extensionFor(image.contentType ?? '')}`;
		assets.push({ id, path, bytes: new Uint8Array(buffer) });
		return { src: `assets/${path}` };
	});

	let html: string;
	let warnings: string[];
	try {
		const result = await mammoth.convertToHtml(
			{ buffer: Buffer.from(bounded.buffer, bounded.byteOffset, bounded.byteLength) },
			{ convertImage }
		);
		html = result.value;
		// Style and image-format warnings are about looks; the text and image are kept.
		warnings = [...new Set(result.messages.map((message) => message.message))].filter(
			(message) => !/ style\b|unlikely to display/.test(message)
		);
	} catch {
		throw new DocumentImportError('This file could not be read as a Word document.');
	}

	const { chapters, problems } = detectStructure(htmlToBlocks(html, newBudget()));
	if (warnings.length > 0) {
		problems.push(`Some of the Word document may be missing: ${shortList(warnings)}.`);
	}
	const core = docxCoreProperties(entries['docProps/core.xml']);
	return buildPlan(core.title ?? fileStem(filename), core.author, chapters, assets, problems);
}

// mammoth's zip reader (JSZip) tidies every entry name as it loads, so
// "./word/document.xml", "word//document.xml" and "x/../word/document.xml" all
// read as "word/document.xml". Renaming the entries the same way before
// counting and rezipping means the size check and mammoth see the same files.
// Two entries that tidy to one name are refused rather than letting one hide.
// A name that tidies to "__proto__" is dropped: mammoth never reads it, and
// fflate's zipSync and JSZip both collect entries on plain objects, where that
// key replaces the prototype instead of adding an entry.
function jszipNames(entries: Record<string, Uint8Array>): Record<string, Uint8Array> {
	const tidied: Record<string, Uint8Array> = Object.create(null);
	for (const [name, data] of Object.entries(entries)) {
		const tidy = jszipResolve(name);
		if (tidy === '__proto__') continue;
		if (Object.hasOwn(tidied, tidy)) {
			throw new DocumentImportError('This file could not be read as a Word document.');
		}
		tidied[tidy] = data;
	}
	return tidied;
}

// JSZip's utils.resolve: drops "." and empty segments (but keeps a leading or
// trailing slash) and lets ".." remove the segment before it.
function jszipResolve(path: string): string {
	const parts = path.split('/');
	const result: string[] = [];
	parts.forEach((part, index) => {
		if (part === '.' || (part === '' && index !== 0 && index !== parts.length - 1)) return;
		if (part === '..') result.pop();
		else result.push(part);
	});
	return result.join('/');
}

// The parts mammoth reads as XML: the content types, every relationships
// file, and the main document with its styles, numbering, notes and comments.
// Those are found through relationships, so they can have any name. Every
// target of a relationship of those types counts, from any relationships file,
// as do the default paths mammoth falls back to, so whichever part mammoth
// picks is counted.
const DOCX_PART_TYPES = [
	'officeDocument',
	'comments',
	'endnotes',
	'footnotes',
	'numbering',
	'styles'
];
const DOCX_DEFAULT_PARTS = DOCX_PART_TYPES.map((type) =>
	type === 'officeDocument' ? 'word/document.xml' : `word/${type}.xml`
);
// Excludes "<" outside quotes, so an unclosed tag cannot make every later
// match scan to the end.
const RELATIONSHIP_TAG = /<[\w:.-]*Relationship\b((?:[^<>"']|"[^"<]*"|'[^'<]*')*)>/g;

function attrValues(attrs: string, name: string): string[] {
	const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'g');
	// An XML parser reads tabs and line breaks in an attribute as spaces.
	return [...attrs.matchAll(re)].map((m) => decodeXml(m[1] ?? m[2]).replace(/[\t\n\r]/g, ' '));
}

function docxXmlBytes(entries: Record<string, Uint8Array>): number {
	const relsFiles = Object.keys(entries).filter((name) => /\.rels$/i.test(name));
	const parts = new Set(['[Content_Types].xml', ...DOCX_DEFAULT_PARTS, ...relsFiles]);
	const size = () => [...parts].reduce((sum, part) => sum + (entries[part]?.length ?? 0), 0);
	// Too large already without the parts they point at.
	if (size() > MAX_DOCX_XML_BYTES) return size();
	for (const name of relsFiles) {
		// mammoth reads a part's relationships from "<dir>/_rels/<part>.rels",
		// and resolves their targets against <dir>.
		const source = name.match(/^(?:(.*)\/)?_rels\/[^/]*$/i);
		if (!source) continue;
		const dir = source[1] ?? '';
		for (const [, attrs] of strFromU8(entries[name]).matchAll(RELATIONSHIP_TAG)) {
			const types = attrValues(attrs, 'Type');
			if (!types.some((type) => DOCX_PART_TYPES.some((part) => type.endsWith(`/${part}`)))) {
				continue;
			}
			for (const target of attrValues(attrs, 'Target')) {
				const path = target.startsWith('/') || dir === '' ? target : `${dir}/${target}`;
				parts.add(path.replace(/^\//, ''));
			}
		}
	}
	return size();
}

// Word stores its title and author in docProps/core.xml.
function docxCoreProperties(core: Uint8Array | undefined): {
	title: string | null;
	author: string | null;
} {
	if (!core) return { title: null, author: null };
	const xml = strFromU8(core);
	return { title: tagText(xml, 'dc:title'), author: tagText(xml, 'dc:creator') };
}

// --- OpenDocument text ---

const ODT = 'OpenDocument file';
const ODT_UNREADABLE = 'This file could not be read as an OpenDocument file.';

async function parseOdt(bytes: Uint8Array, filename: string): Promise<ImportPlan> {
	const entries = unzipGuarded(bytes, ODT);
	const manifest = entries['META-INF/manifest.xml'];
	if (manifest && /encryption-data/.test(strFromU8(manifest))) {
		throw new DocumentImportError(
			'This document is protected with a password. Save a copy without one and import that.'
		);
	}
	const content = entries['content.xml'];
	if (!content) throw new DocumentImportError(ODT_UNREADABLE);
	const styles = entries['styles.xml'];
	const meta = entries['meta.xml'];
	const xmlBytes = content.length + (styles?.length ?? 0) + (meta?.length ?? 0);
	if (xmlBytes > MAX_DOCX_XML_BYTES) {
		throw new DocumentImportError(
			'This document is too large to import. Try splitting it into smaller files.'
		);
	}

	const assets: ImportedAsset[] = [];
	const assetPaths = new Map<string, string>();
	// Only pictures in a format Codex stores are taken, named by what their
	// bytes are; the metafile formats office suites also use are left out.
	const resolveImage = (href: string) => {
		const resolved = posixResolve('', decodePath(href));
		const data = entries[resolved];
		if (!data) return null;
		let path = assetPaths.get(resolved);
		if (!path) {
			const type = sniffImageType(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
			if (!type) return null;
			const ext = extensionFor(type);
			const id = randomUUID();
			path = `${id}.${ext}`;
			assets.push({ id, path, bytes: data });
			assetPaths.set(resolved, path);
		}
		return `assets/${path}`;
	};

	let converted: ReturnType<typeof odtToHtml>;
	try {
		converted = odtToHtml(strFromU8(content), styles ? strFromU8(styles) : null, resolveImage);
	} catch (err) {
		if (err instanceof XmlTooDeep) throw new DocumentImportError(NESTED_TOO_DEEPLY);
		if (err instanceof OdtNotText) {
			throw new DocumentImportError(
				'This OpenDocument file is not a text document. Only text documents can be imported.'
			);
		}
		if (err instanceof XmlError) throw new DocumentImportError(ODT_UNREADABLE);
		throw err;
	}

	const { chapters, problems } = detectStructure(htmlToBlocks(converted.html, newBudget()));
	if (converted.missedPictures > 0) {
		const n = converted.missedPictures;
		problems.push(
			n === 1
				? 'One picture or embedded object (such as a formula or chart) is in a format Codex cannot show and was left out.'
				: `${n} pictures or embedded objects (such as formulas or charts) are in a format Codex cannot show and were left out.`
		);
	}
	const core = meta ? readOdtMetadata(meta) : { title: null, author: null };
	return buildPlan(core.title ?? fileStem(filename), core.author, chapters, assets, problems);
}

// A broken meta.xml costs only the title and author.
function readOdtMetadata(meta: Uint8Array): { title: string | null; author: string | null } {
	try {
		return odtMetadata(strFromU8(meta));
	} catch (err) {
		if (err instanceof XmlError || err instanceof XmlTooDeep) return { title: null, author: null };
		throw err;
	}
}

// --- EPUB ---

async function parseEpub(bytes: Uint8Array, filename: string): Promise<ImportPlan> {
	const entries = unzipGuarded(bytes, 'EPUB');
	const container = entries['META-INF/container.xml'];
	if (!container) throw new DocumentImportError('This EPUB is missing its container file.');
	const opfPath = attr(strFromU8(container), 'full-path');
	if (!opfPath || !entries[opfPath]) {
		throw new DocumentImportError('This EPUB does not point to a readable package file.');
	}
	const opf = strFromU8(entries[opfPath]);
	const opfDir = posixDirname(opfPath);

	// The element names may carry a namespace prefix (<opf:item>).
	const manifest = new Map<string, { href: string; isText: boolean; nav: boolean }>();
	for (const tag of opf.match(/<(?:[\w.-]+:)?item\b[^>]*\/?>/g) ?? []) {
		const id = attr(tag, 'id');
		const href = attr(tag, 'href');
		// The navigation document is the contents page, not prose, even when the
		// spine lists it.
		const nav = (attr(tag, 'properties') ?? '').split(/\s+/).includes('nav');
		// By the declared type first: a chapter may be named anything.
		const isText =
			/html|x-oeb1-document/i.test(attr(tag, 'media-type') ?? '') ||
			/\.x?html?$/i.test(decodePath(href ?? ''));
		if (id && href) manifest.set(id, { href, isText, nav });
	}
	const spine: string[] = [];
	for (const tag of opf.match(/<(?:[\w.-]+:)?itemref\b[^>]*\/?>/g) ?? []) {
		const idref = attr(tag, 'idref');
		if (idref) spine.push(idref);
	}

	const assets: ImportedAsset[] = [];
	const assetPaths = new Map<string, string>();
	const bodies: string[] = [];
	const leftOut: string[] = [];
	for (const idref of spine) {
		const item = manifest.get(idref);
		if (item?.nav) continue;
		const path = item && posixResolve(opfDir, decodePath(item.href));
		const data = path && entries[path];
		if (!data || !item.isText) {
			leftOut.push(item?.href ?? idref);
			continue;
		}
		if (data.length > MAX_SPINE_FILE_BYTES) throw new DocumentImportError(SECTION_TOO_LARGE);
		const rewritten = rewriteEpubImages(strFromU8(data), path, entries, assets, assetPaths);
		bodies.push(closeSelfClosedTags(extractBody(rewritten)));
	}

	const withLeftOut = (plan: ImportPlan) => {
		if (leftOut.length > 0) {
			plan.problems.push(
				`Parts of the book that are missing from the file or are not text were left out: ${shortList(leftOut)}.`
			);
		}
		return plan;
	};

	const title = tagText(opf, 'dc:title') ?? fileStem(filename);
	const author = tagText(opf, 'dc:creator');

	if (tagText(opf, 'dc:publisher') === 'Archive of Our Own') {
		const work = parseAo3Bodies(bodies);
		if (work && work.chapters.length > 0)
			return withLeftOut(buildAo3Plan(title, author, work, assets));
	}

	const files: { title: string | null; blocks: DocBlock[] }[] = [];
	const budget = newBudget();
	for (const body of bodies) {
		const blocks = htmlToBlocks(body, budget);
		if (blocks.length === 0) continue;
		const firstHeading = blocks.find((b) => b.kind === 'heading');
		files.push({
			title: firstHeading?.kind === 'heading' ? firstHeading.text.trim() || null : null,
			blocks
		});
	}

	// Headings win when the book marks chapters with them. Otherwise fall back to
	// the EPUB's own file split: one spine document per chapter, the convention
	// most reflowable EPUBs follow.
	const combined = detectStructure(files.flatMap((file) => file.blocks));
	if (combined.chapters.length > 1 || files.length <= 1) {
		return withLeftOut(buildPlan(title, author, combined.chapters, assets, combined.problems));
	}

	const parts = files.map((file) => detectStructure(file.blocks));
	const chapters = files.map((file, index) => ({
		title: file.title ?? parts[index].chapters.find((chapter) => chapter.title)?.title ?? null,
		scenes: parts[index].chapters.flatMap((chapter) => chapter.scenes)
	}));
	const problems = removedProblems({
		numbers: parts.flatMap((part, index) =>
			part.removed.numbers.filter((text) => text !== chapters[index].title)
		),
		// One title per file; a second chapter's inside it has nowhere to go.
		headings: parts.flatMap((part, index) => [
			...part.removed.headings,
			...part.chapters.flatMap(({ title }) =>
				title === chapters[index].title ? [] : (title ?? [])
			)
		])
	});
	return withLeftOut(buildPlan(title, author, chapters, assets, problems));
}

// An AO3 download maps onto Codex's own fields: the summary becomes the
// description, an Explicit or Mature rating flags the story adult, chapter
// summaries land on the chapter, and the tag list and every author's note
// become story notes rather than prose.
function buildAo3Plan(
	title: string,
	author: string | null,
	work: Ao3Work,
	assets: ImportedAsset[]
): ImportPlan {
	// A chapter's prose can join several spine files, so it gets their cap.
	for (const chapter of work.chapters) {
		if (Buffer.byteLength(chapter.proseHtml) > MAX_SPINE_FILE_BYTES) {
			throw new DocumentImportError(SECTION_TOO_LARGE);
		}
	}
	const budget = newBudget();
	const md = (html: string | null) => (html ? htmlToMarkdown(html, budget).trim() : '');
	const notes: ImportedFreeformNote[] = [];
	const addNote = (
		noteTitle: string,
		bodyMd: string,
		scene: ImportedFreeformNote['scene'] = null,
		pinned = false
	) => {
		if (bodyMd !== '') notes.push({ title: noteTitle, bodyMd, pinned, scene, createdAt: null });
	};

	const details = work.tags
		.filter(([label]) => label !== 'Stats')
		.map(([label, values]) => `- **${label}:** ${values.join(', ')}`);
	if (work.sourceUrl) details.unshift(`Imported from ${work.sourceUrl}`, '');
	addNote('Archive of Our Own details', details.join('\n'), null, true);
	addNote('Notes', md(work.notesHtml));

	const chapters = work.chapters.map((chapter, index) => {
		const scenes = splitScenes(htmlToBlocks(chapter.proseHtml, budget));
		const name = chapter.title ? `Chapter ${index + 1}: ${chapter.title}` : `Chapter ${index + 1}`;
		addNote(`${name} notes`, md(chapter.notesHtml), { chapter: index, index: 0 });
		addNote(`${name} end notes`, md(chapter.endNotesHtml), {
			chapter: index,
			index: scenes.length - 1
		});
		return { title: chapter.title, summaryMd: md(chapter.summaryHtml) || null, scenes };
	});
	addNote('End notes', md(work.endNotesHtml));

	const rating = work.tags.find(([label]) => label === 'Rating')?.[1] ?? [];
	const plan = buildPlan(title, author, chapters, assets, []);
	plan.story.descriptionMd = md(work.summaryHtml);
	plan.story.isAdult = rating.some((value) => value === 'Explicit' || value === 'Mature');
	plan.freeformNotes = notes;
	return plan;
}

function rewriteEpubImages(
	html: string,
	filePath: string,
	entries: Record<string, Uint8Array>,
	assets: ImportedAsset[],
	assetPaths: Map<string, string>
): string {
	const dir = posixDirname(filePath);
	return html.replace(/<img\b[^>]*>/gi, (tag) => {
		const src = attr(tag, 'src');
		if (!src) return tag;
		const resolved = posixResolve(dir, decodePath(src));
		const data = entries[resolved];
		if (!data) return tag;
		// One stored copy per image file, however often the book shows it.
		let path = assetPaths.get(resolved);
		if (!path) {
			const ext = resolved.slice(resolved.lastIndexOf('.') + 1).toLowerCase() || 'bin';
			const id = randomUUID();
			path = `${id}.${ext}`;
			assets.push({ id, path, bytes: data });
			assetPaths.set(resolved, path);
		}
		return tag.replace(/\bsrc\s*=\s*("[^"]*"|'[^']*')/i, `src="assets/${path}"`);
	});
}

// --- shared XML/zip/path helpers ---

function unzipGuarded(
	bytes: Uint8Array,
	kind: 'EPUB' | 'Word document' | 'OpenDocument file'
): Record<string, Uint8Array> {
	let count = 0;
	let total = 0;
	let files: Record<string, Uint8Array>;
	try {
		files = unzipSync(bytes, {
			filter(file) {
				if (++count > MAX_ENTRIES) {
					throw new DocumentImportError(`This ${kind} has too many files to import.`);
				}
				// fflate inflates to the declared size but copies stored entries
				// by their stored size, so count whichever is larger.
				const unpacked = Math.max(file.size, file.originalSize);
				if (unpacked > MAX_ENTRY_BYTES) {
					throw new DocumentImportError(
						`This ${kind} contains a file that is too large to import.`
					);
				}
				total += unpacked;
				if (total > MAX_TOTAL_BYTES) {
					throw new DocumentImportError(`This ${kind} is too large to import once unpacked.`);
				}
				return true;
			}
		});
	} catch (err) {
		if (err instanceof DocumentImportError) throw err;
		const article = kind === 'Word document' ? 'a' : 'an';
		throw new DocumentImportError(`This file could not be read as ${article} ${kind}.`);
	}
	// Entry names are untrusted, so they are copied onto an object with no
	// prototype: a lookup by name then finds only real entries, never an
	// inherited "constructor" or "__proto__".
	return Object.assign(Object.create(null), files);
}

// The first value of an attribute on a single tag string, single or double
// quoted. Enough for the constrained, well-formed XML of EPUB packages.
function attr(tag: string, name: string): string | null {
	const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
	if (!match) return null;
	return decodeXml(match[1] ?? match[2] ?? '');
}

function tagText(xml: string, tag: string): string | null {
	const match = xml.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
	if (!match) return null;
	const text = decodeXml(match[1].replace(/<[^>]+>/g, '')).trim();
	return text === '' ? null : text;
}

// EPUB bodies are XHTML, where "<span/>" is an empty element, but they are
// parsed as HTML, which ignores the slash: the element stays open and wraps
// everything after it. Page-break markers written that way between paragraphs
// would nest the rest of the chapter one level deeper each. This rewrites a
// self-closed tag that is not void in HTML as an open and close pair. Comments,
// declarations, and the inside of script, style and other raw-text elements
// are left as they are, since their content is not markup. Attribute values
// holding a raw "<" are not well-formed XHTML and are not handled.
const HTML_VOID_TAGS = new Set([
	'area',
	'base',
	'br',
	'col',
	'embed',
	'hr',
	'img',
	'input',
	'keygen',
	'link',
	'meta',
	'param',
	'source',
	'track',
	'wbr'
]);
const RAW_TEXT_TAGS = new Set([
	'script',
	'style',
	'title',
	'textarea',
	'xmp',
	'iframe',
	'noembed',
	'noframes'
]);
// Attribute text with "<" excluded, so an unterminated tag or quote cannot make
// every later match scan to the end.
const START_TAG = /<([a-zA-Z][^\s/<>]*)((?:[^<>"']|"[^"<]*"|'[^'<]*')*)>/y;
const COMMENT_END = /-->|--!>/g;

// Whether a start tag's attribute text ends in a self-closing slash. A slash
// at the end of an unquoted value ("<a href=x/>") belongs to the value.
function selfClosed(attrs: string): boolean {
	if (!attrs.endsWith('/')) return false;
	let j = attrs.length - 2;
	while (j >= 0 && !/[\s"']/.test(attrs[j])) j--;
	if (
		attrs
			.slice(j + 1, -1)
			.slice(1)
			.includes('=')
	)
		return false;
	while (j >= 0 && /\s/.test(attrs[j])) j--;
	return attrs[j] !== '=';
}

export function closeSelfClosedTags(html: string): string {
	let out = '';
	let copied = 0;
	let i = html.indexOf('<');
	while (i !== -1) {
		let next: number;
		if (html.startsWith('<!--', i)) {
			// As in an HTML parser, "<!-->" and "<!--->" end at once.
			if (html.startsWith('>', i + 4)) next = i + 5;
			else if (html.startsWith('->', i + 4)) next = i + 6;
			else {
				COMMENT_END.lastIndex = i + 4;
				const end = COMMENT_END.exec(html);
				if (!end) break;
				next = end.index + end[0].length;
			}
		} else if (html.startsWith('<!', i) || html.startsWith('<?', i) || html.startsWith('</', i)) {
			// A declaration, a processing instruction, or an end tag.
			const end = html.indexOf('>', i);
			if (end === -1) break;
			next = end + 1;
		} else {
			START_TAG.lastIndex = i;
			const m = START_TAG.exec(html);
			if (!m) {
				i = html.indexOf('<', i + 1);
				continue;
			}
			next = START_TAG.lastIndex;
			const tag = m[1].toLowerCase();
			const attrs = m[2];
			if (selfClosed(attrs)) {
				if (!HTML_VOID_TAGS.has(tag)) {
					out += html.slice(copied, i) + `<${m[1]}${attrs.slice(0, -1)}></${m[1]}>`;
					copied = next;
				}
			} else if (tag === 'plaintext') {
				break;
			} else if (RAW_TEXT_TAGS.has(tag)) {
				const close = new RegExp(`</${tag}[\\s/>]`, 'gi');
				close.lastIndex = next;
				const end = close.exec(html);
				if (!end) break;
				next = end.index;
			}
		}
		i = html.indexOf('<', next);
	}
	return out + html.slice(copied);
}

function extractBody(html: string): string {
	const match = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
	return match ? match[1] : html;
}

// An EPUB href without its fragment, percent-decoded. A malformed escape is
// read as written, which is also how a zip stores a name containing "%".
function decodePath(href: string): string {
	const path = href.split('#')[0];
	try {
		return decodeURIComponent(path);
	} catch {
		return path;
	}
}

function posixDirname(path: string): string {
	const slash = path.lastIndexOf('/');
	return slash < 0 ? '' : path.slice(0, slash);
}

function posixResolve(dir: string, rel: string): string {
	const segments = dir === '' ? [] : dir.split('/');
	for (const part of rel.split('/')) {
		if (part === '' || part === '.') continue;
		if (part === '..') segments.pop();
		else segments.push(part);
	}
	return segments.join('/');
}
