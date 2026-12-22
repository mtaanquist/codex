import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import { characters, notes, refusedEdits } from '../../src/lib/server/db/schema';
import {
	entityFields,
	entityFieldsText,
	noteFields,
	noteFieldsText
} from '../../src/lib/record-fields';
import { textHash } from '../../src/lib/text-hash';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';
import { seedStory, seedUser } from './seed';

// A note's or entry's device copy left with a save its page (or the outbox)
// never heard back from asks whether that save landed (#2698), as scenes do.

vi.mock('#lib/server/db', () => import('./mock-db'));
vi.mock('#lib/server/write-guard', () => ({ rateLimitWrites: () => {} }));
const { db } = (await import('#lib/server/db')) as unknown as { db: Database };
const noteRoute = await import('../../src/routes/api/notes/[id=uuid]/+server');
const characterRoute = await import('../../src/routes/api/characters/[id=uuid]/+server');

let ownerId: string;
let otherId: string;
let storyId: string;
let noteId: string;
let characterId: string;

type Route = typeof noteRoute | typeof characterRoute;

const call = async (thunk: () => Response | Promise<Response>) => {
	try {
		const response = await thunk();
		return { status: response.status, ...(await response.json()) };
	} catch (thrown) {
		const status = (thrown as { status?: number }).status;
		if (typeof status !== 'number') throw thrown;
		return { status };
	}
};

const put = (route: Route, id: string, body: Record<string, unknown>, user = ownerId) =>
	call(() =>
		route.PUT({
			params: { id },
			request: new Request(`http://localhost/x/${id}`, {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			}),
			locals: { user: { id: user } }
		} as never)
	);

const ask = (
	route: Route,
	id: string,
	source: string,
	seq: number,
	text: string,
	user = ownerId,
	story?: string
) =>
	call(() =>
		route.GET({
			params: { id },
			url: new URL(
				`http://localhost/x/${id}?${new URLSearchParams({ source, seq: String(seq), sent: textHash(text), ...(story ? { story } : {}) })}`
			),
			locals: { user: { id: user } }
		} as never)
	);

const noteText = (bodyMd: string) => noteFieldsText(noteFields('Plan', bodyMd));
const saveNote = (bodyMd: string, before: string[], source: string, seq: number) =>
	put(noteRoute, noteId, {
		title: 'Plan',
		bodyMd,
		baseHashes: before.map((text) => textHash(noteText(text))),
		order: { source, seq }
	});

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
	ownerId = (await seedUser(db)).id;
	otherId = (await seedUser(db)).id;
});

beforeEach(async () => {
	const story = await seedStory(db, ownerId);
	storyId = story.id;
	[{ id: noteId }] = await db
		.insert(notes)
		.values({ ownerId, universeId: story.universeId, storyId, title: 'Plan', bodyMd: 'Start.' })
		.returning({ id: notes.id });
	[{ id: characterId }] = await db
		.insert(characters)
		.values({ ownerId, universeId: story.universeId, name: 'Ada', bodyMd: 'Start.' })
		.returning({ id: characters.id });
});

describe('landed note saves', () => {
	it('tells a landed save once newer fields were saved elsewhere', async () => {
		expect(await saveNote('Sent.', ['Start.'], 'copy-a-page', 1)).toMatchObject({ status: 200 });
		await saveNote('Newer elsewhere.', ['Sent.'], 'copy-b-page', 1);
		expect(await ask(noteRoute, noteId, 'copy-a-page', 1, noteText('Sent.'))).toEqual({
			status: 200,
			landed: true,
			// The page takes back the fields held now, not the older ones it read.
			fields: noteFields('Plan', 'Newer elsewhere.')
		});
		// Typed over after that save went, or a save never made: not landed.
		expect(await ask(noteRoute, noteId, 'copy-a-page', 1, noteText('Sent, and more.'))).toEqual({
			status: 200,
			landed: false
		});
		expect(await ask(noteRoute, noteId, 'copy-c-page', 1, noteText('Lost.'))).toMatchObject({
			landed: false
		});
	});

	it('records no refused or superseded save', async () => {
		await saveNote('Newer elsewhere.', ['Start.'], 'copy-b-page', 1);
		expect(await saveNote('Refused.', ['Start.'], 'copy-a-page', 1)).toMatchObject({
			status: 409,
			conflict: true
		});
		expect(await ask(noteRoute, noteId, 'copy-a-page', 1, noteText('Refused.'))).toMatchObject({
			landed: false
		});
		expect(
			await db.select().from(refusedEdits).where(eq(refusedEdits.entityId, noteId))
		).toHaveLength(1);
		expect(await saveNote('Older.', ['Newer elsewhere.'], 'copy-b-page', 1)).toMatchObject({
			superseded: true
		});
		expect(await ask(noteRoute, noteId, 'copy-b-page', 1, noteText('Older.'))).toMatchObject({
			landed: false
		});
	});

	it('keeps a resend of the same words once, and newer words as their own conflict copy', async () => {
		await saveNote('Newer elsewhere.', ['Start.'], 'copy-b-page', 1);
		const kept = () => db.select().from(refusedEdits).where(eq(refusedEdits.entityId, noteId));
		expect(await saveNote('Mine.', ['Start.'], 'outbox-page', 1)).toMatchObject({ status: 409 });
		// The editor resends the parked copy as it was: no second copy.
		expect(await saveNote('Mine.', ['Start.'], 'editor-page', 1)).toMatchObject({ status: 409 });
		expect(await kept()).toHaveLength(1);
		// Merged with what changed since, or typed on: those words are kept too.
		expect(await saveNote('Mine, merged.', ['Start.'], 'editor-page', 2)).toMatchObject({
			status: 409
		});
		expect(await kept()).toHaveLength(2);
	});

	it("answers only the note's owner, only a well-formed save, and no other account's send", async () => {
		await saveNote('Sent.', ['Start.'], 'copy-a-page', 1);
		const sent = noteText('Sent.');
		expect(await ask(noteRoute, noteId, 'copy-a-page', 1, sent, otherId)).toEqual({ status: 404 });
		expect(await ask(noteRoute, noteId, 'bad', 1, sent)).toEqual({ status: 400 });
		expect(await ask(noteRoute, noteId, 'copy-a-page', 0, sent)).toEqual({ status: 400 });
		expect(
			await put(noteRoute, noteId, { bodyMd: 'Typed by another.', account: ownerId }, otherId)
		).toEqual({ status: 409, wrongAccount: true });
	});
});

describe('landed entry saves', () => {
	const fields = (bodyMd: string) =>
		entityFields({
			name: 'Ada',
			tags: [],
			summaryMd: null,
			bodyMd,
			details: [],
			categoryId: null,
			storyNotesMd: 'In this book.'
		});
	const save = (bodyMd: string, before: string, source: string) =>
		put(characterRoute, characterId, {
			name: 'Ada',
			aliases: [],
			summaryMd: null,
			bodyMd,
			details: [],
			categoryId: null,
			storyId,
			storyNotesMd: 'In this book.',
			baseHashes: [textHash(entityFieldsText({ ...fields(before), storyNotesMd: '' }))],
			order: { source, seq: 1 }
		});

	it('records the fields a save carried, story notes included', async () => {
		expect(await save('Sent.', 'Start.', 'copy-a-page')).toMatchObject({ status: 200 });
		await put(characterRoute, characterId, {
			name: 'Ada',
			aliases: [],
			summaryMd: null,
			bodyMd: 'Newer elsewhere.',
			details: [],
			categoryId: null,
			order: { source: 'copy-b-page', seq: 1 }
		});
		const asked = (bodyMd: string, user = ownerId) =>
			ask(characterRoute, characterId, 'copy-a-page', 1, entityFieldsText(fields(bodyMd)), user);
		expect(await asked('Sent.')).toMatchObject({
			status: 200,
			landed: true,
			fields: { bodyMd: 'Newer elsewhere.' }
		});
		expect(
			await ask(
				characterRoute,
				characterId,
				'copy-a-page',
				1,
				entityFieldsText(fields('Sent.')),
				ownerId,
				storyId
			)
		).toEqual({ status: 200, landed: true, fields: fields('Newer elsewhere.') });
		expect(await asked('Other.')).toEqual({ status: 200, landed: false });
		expect(await asked('Sent.', otherId)).toEqual({ status: 404 });
	});

	it("refuses another account's send from a device copy", async () => {
		expect(
			await put(
				characterRoute,
				characterId,
				{ name: 'Eve', bodyMd: 'Typed by another.', account: ownerId },
				otherId
			)
		).toEqual({ status: 409, wrongAccount: true });
	});
});
