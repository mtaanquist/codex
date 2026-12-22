import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { asc, eq } from 'drizzle-orm';
import { refusedEdits, scenes } from '../../src/lib/server/db/schema';
import { saveSceneBody } from '../../src/lib/server/scene-save';
import { textHash } from '../../src/lib/text-hash';
import { saveProtocolHeaders } from '../../src/lib/save-protocol';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase } from './test-db';
import { seedScene, seedStory, seedUser } from './seed';

// A device copy left with a save its page never heard back from asks the
// scene route whether that save landed, then drops the copy or sends it as built.

vi.mock('#lib/server/db', () => import('./mock-db'));
vi.mock('#lib/server/write-guard', () => ({ rateLimitWrites: () => {} }));
const { db } = (await import('#lib/server/db')) as unknown as { db: Database };
const route = await import('../../src/routes/api/scenes/[id=uuid]/+server');

let ownerId: string;
let otherId: string;
let sceneId: string;

const save = (bodyMd: string, before: string[], source: string, seq: number) =>
	saveSceneBody(db, sceneId, {
		bodyMd,
		anchors: null,
		baseHashes: before.map(textHash),
		overwrite: false,
		order: { source, seq }
	});

// What the route answers for this copy's save of sent (and sentTitle), as the user.
async function ask(source: string, seq: number, sent: string, user = ownerId, sentTitle?: string) {
	const query = new URLSearchParams({ source, seq: String(seq), sent: textHash(sent) });
	if (sentTitle !== undefined) query.set('sentTitle', textHash(sentTitle));
	try {
		const response = await route.GET({
			params: { id: sceneId },
			url: new URL(`http://localhost/api/scenes/${sceneId}?${query}`),
			locals: { user: { id: user }, session: null },
			setHeaders: () => {}
		} as never);
		return { status: response.status, ...(await response.json()) };
	} catch (thrown) {
		const status = (thrown as { status?: number }).status;
		if (typeof status !== 'number') throw thrown;
		return { status };
	}
}

const text = async () =>
	(await db.select({ bodyMd: scenes.bodyMd }).from(scenes).where(eq(scenes.id, sceneId)))[0].bodyMd;
const kept = async () =>
	(
		await db
			.select({ bodyMd: refusedEdits.bodyMd })
			.from(refusedEdits)
			.where(eq(refusedEdits.entityId, sceneId))
			.orderBy(asc(refusedEdits.createdAt))
	).map((row) => row.bodyMd);

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
	ownerId = (await seedUser(db)).id;
	otherId = (await seedUser(db)).id;
});

beforeEach(async () => {
	const story = await seedStory(db, ownerId);
	sceneId = (await seedScene(db, story.id, { bodyMd: 'Start.' })).id;
});

describe('landed saves', () => {
	it('tells a landed save, its base merged away in History', async () => {
		await save('Base.', ['Start.'], 'copy-a-page', 1);
		// Moments later, so History rolls both into one entry.
		await save('Sent.', ['Base.'], 'copy-a-page', 2);
		await save('Newer elsewhere.', ['Sent.'], 'copy-b-page', 1);
		expect(await ask('copy-a-page', 2, 'Sent.')).toMatchObject({
			status: 200,
			bodyMd: 'Newer elsewhere.',
			landed: true
		});
		// Typed over after that save went: those words are not on the server.
		expect(await ask('copy-a-page', 2, 'Sent, and more.')).toMatchObject({ landed: false });
	});

	it('keeps a save that never landed as a conflict copy when sent as built', async () => {
		await save('Base.', ['Start.'], 'copy-a-page', 1);
		// copy-a's "Sent." (seq 2) never arrived; newer text was saved over its base.
		await save('Newer elsewhere.', ['Base.'], 'copy-b-page', 1);
		expect(await ask('copy-a-page', 2, 'Sent.')).toMatchObject({ landed: false });
		const result = await save('Sent.', ['Base.', 'Sent.'], 'copy-c-page', 1);
		expect(result).toMatchObject({ ok: false, keptId: expect.any(String) });
		expect(await text()).toBe('Newer elsewhere.');
		expect(await kept()).toEqual(['Sent.']);
	});

	it('drops a landed copy whose base was restored elsewhere since', async () => {
		await save('Base.', ['Start.'], 'copy-a-page', 1);
		await save('Sent.', ['Base.'], 'copy-a-page', 2);
		await save('Base.', ['Sent.'], 'copy-b-page', 1);
		expect(await ask('copy-a-page', 2, 'Sent.')).toMatchObject({ bodyMd: 'Base.', landed: true });
	});

	it('tells an undo to older text apart, landed or not', async () => {
		await save('Yesterday.', ['Start.'], 'copy-old-page', 1);
		await save('Today.', ['Yesterday.'], 'copy-new-page', 1);
		// Not landed: sent as built on Today, the undo goes through.
		expect(await ask('copy-new-page', 2, 'Yesterday.')).toMatchObject({ landed: false });
		await save('Yesterday.', ['Today.', 'Yesterday.'], 'copy-new-page', 2);
		// Landed, then newer text on top: the copy is dropped, not put back.
		await save('Later.', ['Yesterday.'], 'copy-x-page', 1);
		expect(await ask('copy-new-page', 2, 'Yesterday.')).toMatchObject({ landed: true });
		expect(await text()).toBe('Later.');
	});

	it('tells a landed title apart from a rename that never landed', async () => {
		const rename = (title: string, titleBases: string[], source: string, seq: number) =>
			saveSceneBody(db, sceneId, {
				title,
				bodyMd: 'Start.',
				anchors: null,
				baseHashes: [textHash('Start.')],
				titleHashes: titleBases.map(textHash),
				overwrite: false,
				order: { source, seq }
			});
		await rename('Mine', [''], 'copy-a-page', 1);
		await rename('Newer', ['Mine'], 'copy-b-page', 1);
		const asked = (title: string) => ask('copy-a-page', 1, 'Start.', ownerId, title);
		// Landed, then renamed elsewhere: the newer name is not undone.
		expect(await asked('Mine')).toMatchObject({ title: 'Newer', titleLanded: true });
		// Renamed again after that save went: the rename is not on the server.
		expect(await asked('Mine again')).toMatchObject({ titleLanded: false });
		// A save that never landed: sent as built, it meets the title check.
		expect(await ask('copy-c-page', 1, 'Start.', ownerId, 'Lost')).toMatchObject({
			titleLanded: false
		});
		expect(await rename('Lost', ['Mine', 'Lost'], 'copy-c-page', 1)).toMatchObject({ ok: false });
	});

	it("answers only the scene's owner, and only a well-formed save", async () => {
		await save('Sent.', ['Start.'], 'copy-a-page', 1);
		expect(await ask('copy-a-page', 1, 'Sent.', otherId)).toEqual({ status: 404 });
		expect(await ask('bad', 1, 'Sent.')).toEqual({ status: 400 });
		expect(await ask('copy-a-page', 0, 'Sent.')).toEqual({ status: 400 });
	});

	it.each([
		['without bases, which would land over the whole scene', {}],
		[
			'with a title, which would rename the whole scene',
			{ baseHashes: [textHash('Start.')], title: 'Part' }
		]
	])('refuses a partial save %s', async (_label, extra) => {
		const request = new Request(`http://localhost/api/scenes/${sceneId}`, {
			method: 'PUT',
			headers: { 'content-type': 'application/json', ...saveProtocolHeaders },
			body: JSON.stringify({ bodyMd: 'A part.', partial: true, ...extra })
		});
		const status = await Promise.resolve(
			route.PUT({ params: { id: sceneId }, request, locals: { user: { id: ownerId } } } as never)
		)
			.then((response) => response.status)
			.catch((thrown: { status?: number }) => thrown.status);
		expect(status).toBe(400);
		expect(await text()).toBe('Start.');
	});

	it("refuses a device copy's save for another account than the one signed in", async () => {
		const request = new Request(`http://localhost/api/scenes/${sceneId}`, {
			method: 'PUT',
			headers: { 'content-type': 'application/json', ...saveProtocolHeaders },
			body: JSON.stringify({ bodyMd: 'Typed by another.', account: ownerId })
		});
		const response = await route.PUT({
			params: { id: sceneId },
			request,
			locals: { user: { id: otherId } }
		} as never);
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ wrongAccount: true });
		expect(await text()).toBe('Start.');
	});
});
