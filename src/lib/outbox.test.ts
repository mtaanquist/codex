import { describe, it, expect, vi } from 'vitest';
import {
	eitherSignal,
	sessionFor,
	inWords,
	replayOutbox,
	waiting,
	type Notice,
	type OutboxStore,
	type QueuedOp,
	type RecordCopy,
	type SceneCopy
} from './outbox';
import type { OpResult, SyncOp } from './server/sync-ops';
import { APP_OUTDATED_HEADER } from './save-protocol';
import { textHash } from './text-hash';

vi.mock('$app/state', () => ({ updated: { check: vi.fn(async () => false) } }));

const STORY = '00000000-0000-4000-8000-000000000001';
const S1 = '00000000-0000-4000-8000-0000000000a1';
const S2 = '00000000-0000-4000-8000-0000000000a2';

function memoryOutbox(
	queued: QueuedOp[],
	copies: SceneCopy[],
	scenes: string[] = [],
	records: RecordCopy[] = []
) {
	const kept = {
		ops: [...queued],
		copies: [...copies],
		records: [...records],
		notices: [] as Notice[],
		saved: [] as unknown[],
		forgotten: [] as string[],
		// Failed sends per op seq or copy target.
		attempts: new Map<number | string, number>()
	};
	const fail = (key: number | string) => {
		kept.attempts.set(key, (kept.attempts.get(key) ?? 0) + 1);
		return Promise.resolve(kept.attempts.get(key)!);
	};
	const store: OutboxStore = {
		ops: async () => [...kept.ops],
		dropOp: async (_, seq) => void (kept.ops = kept.ops.filter((q) => q.seq !== seq)),
		copies: async () => [...kept.copies],
		records: async () => [...kept.records],
		dropCopy: async (copy) => {
			kept.copies = kept.copies.filter((c) => c !== copy);
			kept.records = kept.records.filter((c) => c !== copy);
		},
		park: async (copy) => ((copy.parked = true), 'parked' as const),
		sending: async (copy) =>
			(copy.sent = { source: copy.sent?.source ?? 'outboxsrc', seq: (copy.sent?.seq ?? 0) + 1 }),
		scene: async (_, sceneId) =>
			scenes.includes(sceneId) ? { storyId: STORY, chapterId: null } : null,
		notice: async (_, notice) => void kept.notices.push(notice),
		saved: async (_, sceneId, fields) => void kept.saved.push([sceneId, fields]),
		forget: async (_, sceneId) => void kept.forgotten.push(sceneId),
		opFailed: (_, seq) => fail(seq),
		copyFailed: (copy) => fail(copy.target),
		remade: async (copy) => {
			const empty = [textHash('')];
			kept.copies = kept.copies.map((c) =>
				c === copy ? { ...c, baseHashes: empty, titleHashes: empty } : c
			);
		}
	};
	return { kept, store };
}

const copy = (sceneId: string, bodyMd: string, savedAt = 1): SceneCopy => ({
	account: 'a',
	target: `scene:${sceneId}`,
	source: `src${sceneId.slice(-4)}xxxx`,
	data: { bodyMd, title: 'Old' },
	baseHashes: [textHash('before')],
	titleHashes: [textHash('Old')],
	order: { source: `src${sceneId.slice(-4)}xxxx`, seq: 3 },
	savedAt
});

let seq = 0;
const queued = (op: Record<string, unknown>): QueuedOp => ({
	seq: ++seq,
	op: { id: crypto.randomUUID(), storyId: STORY, ...op } as SyncOp
});

// A server that answers ops with answer(op) (null: stops there) and scene
// saves with put.
// stored: the scene as a GET reads it (a network error without).
function server(
	answer: (op: SyncOp) => Omit<OpResult, 'id'> | null,
	put: () => Response = () => Response.json({ savedAt: 'now' }),
	stored?: { bodyMd: string; title: string | null; landed: boolean; titleLanded?: boolean }
) {
	const calls: { url: string; body: Record<string, unknown> }[] = [];
	const fetcher = (async (url: string, init: RequestInit) => {
		if (init.method === undefined) {
			if (!stored) throw new TypeError('network');
			return Response.json(stored);
		}
		const body = JSON.parse(String(init.body)) as Record<string, unknown>;
		calls.push({ url, body });
		if (url !== '/api/sync/ops') return put();
		const results = [];
		for (const op of body.ops as SyncOp[]) {
			const result = answer(op);
			if (!result) break;
			results.push({ id: op.id, ...result });
		}
		return Response.json({ results });
	}) as unknown as typeof fetch;
	return { calls, fetcher };
}
const applied = () => ({ status: 'applied' as const });

describe('replayOutbox', () => {
	it('sends the ops in order, keeps scenes for their text, then the text', async () => {
		const create = queued({ type: 'scene.create', sceneId: S2, chapterId: null });
		const rename = queued({ type: 'chapter.rename', chapterId: S1, title: 'Two' });
		const { kept, store } = memoryOutbox(
			[create, rename],
			[copy(S1, 'mine'), copy(S2, 'new')],
			[S1]
		);
		const { calls, fetcher } = server(applied);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		const ops = calls[0].body.ops as SyncOp[];
		expect(ops.map((op) => op.type)).toEqual(['scene.create', 'chapter.rename', 'scene.keep']);
		expect(calls[0].body.account).toBe('a');
		expect(calls.slice(1).map((call) => [call.url, call.body.bodyMd])).toEqual([
			[`/api/scenes/${S1}`, 'mine'],
			[`/api/scenes/${S2}`, 'new']
		]);
		// Built on what the copy was built on; the unchanged title stays out.
		expect(calls[1].body.baseHashes).toEqual([textHash('before')]);
		expect(calls[1].body.title).toBeUndefined();
		expect(kept).toMatchObject({ ops: [], copies: [], notices: [] });
		// The offline copy follows what landed.
		expect(kept.saved).toEqual([
			[S1, { bodyMd: 'mine' }],
			[S2, { bodyMd: 'new' }]
		]);
	});

	it('still sends no scene.keep on the next replay when the text did not go the first time', async () => {
		const trash = queued({ type: 'scene.trash', sceneId: S1 });
		const { kept, store } = memoryOutbox([trash], [copy(S1, 'mine')], [S1]);
		let status = 503;
		const { calls, fetcher } = server(applied, () =>
			status === 200 ? Response.json({ savedAt: 'now' }) : new Response('down', { status })
		);
		expect(await replayOutbox('a', store, fetcher)).toBe('offline');
		// The trash applied, but stays queued while the scene's text waits.
		expect(kept.ops).toHaveLength(1);
		expect(kept.copies).toHaveLength(1);
		status = 200;
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		const types = calls
			.filter((call) => call.url === '/api/sync/ops')
			.flatMap((call) => (call.body.ops as SyncOp[]).map((op) => op.type));
		expect(types).not.toContain('scene.keep');
		expect(kept).toMatchObject({ ops: [], copies: [] });
	});

	it('keeps a trash queued while an open editor holds the scene’s text', async () => {
		const trash = queued({ type: 'scene.trash', sceneId: S1 });
		const mine = copy(S1, 'mine');
		const { kept, store } = memoryOutbox([trash], [mine], [S1]);
		const { calls, fetcher } = server(applied);
		const live = new Set([`codex-local:${mine.source}`]);
		expect(await replayOutbox('a', store, fetcher, live)).toBe('offline');
		expect(kept.ops).toHaveLength(1);
		// The editor closed with its text still here: no scene.keep.
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		const types = calls
			.filter((call) => call.url === '/api/sync/ops')
			.flatMap((call) => (call.body.ops as SyncOp[]).map((op) => op.type));
		expect(types).not.toContain('scene.keep');
		expect(kept.ops).toEqual([]);
	});

	it('drops a refused trash at once, so its notice is not added again', async () => {
		const trash = queued({ type: 'scene.trash', sceneId: S1 });
		const { kept, store } = memoryOutbox([trash], [copy(S1, 'mine')], [S1]);
		const { fetcher } = server(
			(op) =>
				op.type === 'scene.trash' ? { status: 'refused', message: 'Not yours.' } : applied(),
			() => new Response('down', { status: 503 })
		);
		await replayOutbox('a', store, fetcher);
		await replayOutbox('a', store, fetcher);
		expect(kept.ops).toEqual([]);
		expect(kept.notices.filter((n) => n.message === 'Not yours.')).toHaveLength(1);
	});

	it('sends no scene.keep for a scene trashed on this device, so it stays trashed', async () => {
		const trash = queued({ type: 'scene.trash', sceneId: S1 });
		const restore = queued({ type: 'scene.restore', sceneId: S2 });
		const trashAgain = queued({ type: 'scene.trash', sceneId: S2 });
		const back = queued({ type: 'scene.restore', sceneId: S2 });
		const { store } = memoryOutbox(
			[trash, restore, trashAgain, back],
			[copy(S1, 'mine'), copy(S2, 'theirs')],
			[S1, S2]
		);
		const { calls, fetcher } = server(applied);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		const ops = calls[0].body.ops as SyncOp[];
		expect(ops.filter((op) => op.type === 'scene.keep').map((op) => op.sceneId)).toEqual([S2]);
		// The trashed scene's text still goes, to its History.
		expect(calls.slice(1).map((call) => call.url)).toContain(`/api/scenes/${S1}`);
	});

	it('holds a scene’s text while the op that makes it failed, and keeps both', async () => {
		const create = queued({ type: 'scene.create', sceneId: S2, chapterId: null });
		const { kept, store } = memoryOutbox([create], [copy(S2, 'new')]);
		const { calls, fetcher } = server(() => ({ status: 'failed', message: 'later' }));
		expect(await replayOutbox('a', store, fetcher)).toBe('offline');
		expect(calls).toHaveLength(1);
		expect(kept.ops).toHaveLength(1);
		expect(kept.copies).toHaveLength(1);
	});

	it('keeps the ops the server did not get to', async () => {
		const ops = [
			queued({ type: 'scene.trash', sceneId: S1 }),
			queued({ type: 'scene.restore', sceneId: S1 })
		];
		const { kept, store } = memoryOutbox(ops, []);
		let answered = 0;
		const { fetcher } = server(() => (answered++ === 0 ? applied() : null));
		expect(await replayOutbox('a', store, fetcher)).toBe('offline');
		expect(kept.ops.map((q) => q.op.type)).toEqual(['scene.restore']);
	});

	it('sends a scene made again on an empty base, and says so', async () => {
		const { kept, store } = memoryOutbox([], [copy(S1, 'mine')], [S1]);
		const { calls, fetcher } = server(() => ({
			status: 'changed',
			message: 'made again',
			recreated: true
		}));
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(calls[1].body.baseHashes).toEqual([textHash('')]);
		expect(calls[1].body.title).toBe('Old');
		expect(kept.notices.map((n) => n.message)).toEqual(['made again']);
	});

	// #2711 item 2: cut off after the keep, before the text.
	it('sends a scene made again on an empty base in the next replay too', async () => {
		const { kept, store } = memoryOutbox([], [copy(S1, 'mine')], [S1]);
		let puts = 0;
		let keeps = 0;
		const { calls, fetcher } = server(
			() =>
				keeps++ === 0 ? { status: 'changed', message: 'made again', recreated: true } : applied(),
			() => {
				if (puts++ === 0) throw new TypeError('offline');
				return Response.json({ savedAt: 'now' });
			},
			{ bodyMd: '', title: null, landed: false }
		);
		expect(await replayOutbox('a', store, fetcher)).toBe('offline');
		expect(kept.copies[0].baseHashes).toEqual([textHash('')]);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(calls.at(-1)?.body).toMatchObject({ bodyMd: 'mine', baseHashes: [textHash('')] });
	});

	it('sends to an empty scene it did not make again on its own bases, so an emptying elsewhere is kept', async () => {
		const { store } = memoryOutbox([], [copy(S1, 'mine')], [S1]);
		const stored = { bodyMd: '', title: null, landed: false };
		const { calls, fetcher } = server(applied, undefined, stored);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(calls[1].body).toMatchObject({ bodyMd: 'mine', baseHashes: [textHash('before')] });
	});

	it('keeps the words of what could not land', async () => {
		const reply = queued({ type: 'thread.reply', threadId: S2, body: 'My reply' });
		const { kept, store } = memoryOutbox([reply], [copy(S1, 'mine')], [S1]);
		const { calls, fetcher } = server(
			(op) =>
				op.type === 'scene.keep'
					? { status: 'refused', message: 'story deleted' }
					: { status: 'skipped', message: 'thread gone', body: 'My reply' },
			() =>
				Response.json(
					{ message: 'Scene not found' },
					{ status: 404, headers: { 'x-codex-app': '1' } }
				)
		);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		// The keep was refused; the save says the scene cannot take the text.
		expect(calls).toHaveLength(2);
		expect(kept.notices.map((n) => [n.message, n.text])).toEqual([
			['thread gone', 'My reply'],
			[expect.stringContaining('deleted for good'), 'Old\n\nmine']
		]);
		expect(kept.copies).toEqual([]);
	});

	it('says when offline text repeats a version the writer already set aside', async () => {
		const { kept, store } = memoryOutbox([], [copy(S1, 'mine')]);
		const put = () => Response.json({ conflict: true, setAside: true }, { status: 409 });
		expect(await replayOutbox('a', store, server(applied, put).fetcher)).toBe('done');
		expect(kept.notices.map((n) => n.message)).toEqual([
			expect.stringContaining('already set aside')
		]);
		expect(kept.copies).toEqual([]);
	});

	it('still sends the text of a scene whose keep was refused: a story in the trash keeps it', async () => {
		const { kept, store } = memoryOutbox([], [copy(S1, 'mine')], [S1]);
		const { calls, fetcher } = server(
			() => ({ status: 'refused', message: 'story in the trash' }),
			() => Response.json({ message: 'in the trash' }, { status: 410 })
		);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(calls.map((call) => call.url)).toEqual(['/api/sync/ops', `/api/scenes/${S1}`]);
		expect(kept.notices.map((n) => n.message)).toEqual([
			expect.stringContaining('is in the trash, or its story is')
		]);
		expect(kept.copies).toEqual([]);
	});

	it('sends the text of a scene merged elsewhere to the merged scene, as a partial copy', async () => {
		const { kept, store } = memoryOutbox([], [copy(S1, 'mine')], [S1]);
		const { calls, fetcher } = server(
			() => ({ status: 'changed', message: 'merged into Two', mergedInto: S2 }),
			() => Response.json({ conflict: true }, { status: 409 })
		);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(calls[1].url).toBe(`/api/scenes/${S2}`);
		expect(calls[1].body).toMatchObject({ partial: true, bodyMd: 'mine' });
		expect(calls[1].body.title).toBeUndefined();
		// Only the keep's notice: the copy waiting there is what it announced.
		expect(kept.notices.map((n) => n.message)).toEqual(['merged into Two']);
		expect(kept.copies).toEqual([]);
		// Its text through, the merged-away scene leaves the offline view.
		expect(kept.forgotten).toEqual([S1]);
	});

	it('keeps the row of a scene merged elsewhere while its text has not gone', async () => {
		const { kept, store } = memoryOutbox([], [copy(S1, 'mine')], [S1]);
		const { fetcher } = server(
			() => ({ status: 'changed', message: 'merged into Two', mergedInto: S2 }),
			() => new Response('down', { status: 503 })
		);
		expect(await replayOutbox('a', store, fetcher)).toBe('offline');
		expect(kept.copies).toHaveLength(1);
		expect(kept.forgotten).toEqual([]);
	});

	it('sends nothing to the merged scene for a title-only offline edit, and tells the name', async () => {
		const renamed = { ...copy(S1, 'before'), data: { bodyMd: 'before', title: 'New name' } };
		const { kept, store } = memoryOutbox([], [renamed], [S1]);
		store.scene = async () => ({ storyId: STORY, chapterId: null, title: 'Old name' });
		const { calls, fetcher } = server(() => ({
			status: 'changed',
			message: 'merged into Two',
			mergedInto: S2
		}));
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(calls).toHaveLength(1);
		expect(kept.notices.at(-1)).toMatchObject({
			message: expect.stringMatching(/^“Old name” was merged/),
			text: 'New name'
		});
		expect(kept.copies).toEqual([]);
	});

	it('sends to the merged scene text whose save may never have landed', async () => {
		// 'typed' went in a save with no answer: in the bases, but not the base.
		const unsure = { ...copy(S1, 'typed'), baseHashes: [textHash('before'), textHash('typed')] };
		const { kept, store } = memoryOutbox([], [unsure], [S1]);
		const { calls, fetcher } = server(
			() => ({ status: 'changed', message: 'merged into Two', mergedInto: S2 }),
			() => Response.json({ conflict: true }, { status: 409 })
		);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(calls[1]).toMatchObject({ url: `/api/scenes/${S2}`, body: { bodyMd: 'typed' } });
		expect(kept.notices.map((n) => n.message)).toEqual(['merged into Two']);
	});

	it('sends to the merged scene text typed back to its base after a save with no answer', async () => {
		// 'typed' went with no answer and may have landed; the writer then typed back.
		const back = { ...copy(S1, 'before'), baseHashes: [textHash('before'), textHash('typed')] };
		const { store } = memoryOutbox([], [back], [S1]);
		const { calls, fetcher } = server(
			() => ({ status: 'changed', message: 'merged into Two', mergedInto: S2 }),
			() => Response.json({ conflict: true }, { status: 409 })
		);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(calls[1]).toMatchObject({ url: `/api/scenes/${S2}`, body: { bodyMd: 'before' } });
	});

	it('tells a rename lost to a merge when the text goes there too', async () => {
		const both = { ...copy(S1, 'mine'), data: { bodyMd: 'mine', title: 'New name' } };
		const { kept, store } = memoryOutbox([], [both], [S1]);
		const { calls, fetcher } = server(
			() => ({ status: 'changed', message: 'merged into Two', mergedInto: S2 }),
			() => Response.json({ conflict: true }, { status: 409 })
		);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(calls[1].body).toMatchObject({ bodyMd: 'mine', partial: true });
		expect(kept.notices.at(-1)).toMatchObject({ text: 'New name' });
	});

	it('tells a scene.keep that was skipped', async () => {
		const { kept, store } = memoryOutbox([], [copy(S1, 'mine')], [S1]);
		const { fetcher } = server(
			() => ({ status: 'skipped', message: 'merged, now in the trash' }),
			() => Response.json({ message: 'in the trash' }, { status: 410 })
		);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		// One notice with its text's own: where the text is kept.
		expect(kept.notices.map((n) => n.message)).toEqual([
			expect.stringMatching(/^merged, now in the trash .*is in the trash, or its story is/)
		]);
	});

	it('tells a skipped scene.keep alone when its text is through or waits', async () => {
		for (const [put, result] of [
			[() => Response.json({ savedAt: new Date().toISOString() }), 'done'],
			[() => new Response('', { status: 503 }), 'offline']
		] as const) {
			const { kept, store } = memoryOutbox([], [copy(S1, 'mine')], [S1]);
			const { fetcher } = server(() => ({ status: 'skipped', message: 'merged, now gone' }), put);
			expect(await replayOutbox('a', store, fetcher)).toBe(result);
			expect(kept.notices.map((n) => n.message)).toEqual(['merged, now gone']);
		}
	});

	it('sends offline text after an offline accept on its own bases, so it meets the conflict check', async () => {
		// The accept is only queued: the device's text never holds it.
		const accept = queued({ type: 'suggestion.accept', suggestionId: S2, stamp: 'x' });
		const { kept, store } = memoryOutbox([accept], [copy(S1, 'mine')], [S1]);
		const { calls, fetcher } = server(applied, () =>
			Response.json({ conflict: true }, { status: 409 })
		);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(calls[1].body.baseHashes).toEqual(copy(S1, 'mine').baseHashes);
		expect(kept.notices.map((n) => n.message)).toEqual([
			expect.stringContaining('Both versions are kept')
		]);
		expect(kept.ops).toEqual([]);
	});

	it('drops what the server refuses as sent, keeping its words, and goes on', async () => {
		const long = queued({ type: 'chapter.rename', chapterId: S1, title: 'x'.repeat(600) });
		const trash = queued({ type: 'scene.trash', sceneId: S2 });
		const { kept, store } = memoryOutbox([long, trash], [copy(S1, 'mine')]);
		const sent: string[][] = [];
		const fetcher = (async (url: string, init: RequestInit) => {
			const body = JSON.parse(String(init.body)) as { ops?: SyncOp[] };
			if (url !== '/api/sync/ops') return Response.json({ message: 'too long' }, { status: 413 });
			const ops = body.ops!;
			sent.push(ops.map((op) => op.type));
			if (ops.some((op) => op.type === 'chapter.rename')) {
				return Response.json({ message: 'bad' }, { status: 400 });
			}
			return Response.json({ results: ops.map((op) => ({ id: op.id, status: 'applied' })) });
		}) as unknown as typeof fetch;
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(sent).toEqual([['chapter.rename', 'scene.trash'], ['chapter.rename'], ['scene.trash']]);
		expect(kept.ops).toEqual([]);
		expect(kept.copies).toEqual([]);
		expect(kept.notices.map((n) => n.text)).toEqual(['x'.repeat(600), 'Old\n\nmine']);
	});

	it('keeps the ops on a 4xx that is not the app refusing them, and sends the text', async () => {
		for (const answer of [
			() => new Response('', { status: 429 }),
			() => Response.json({ message: 'challenge' }, { status: 403 }),
			() => new Response('<html>Bad request</html>', { status: 400 }),
			() => new Response('<html>Not found</html>', { status: 404 })
		]) {
			const trash = queued({ type: 'scene.trash', sceneId: S2 });
			const { kept, store } = memoryOutbox([trash], [copy(S1, 'mine')]);
			const fetcher = (async (url: string) =>
				url === '/api/sync/ops'
					? answer()
					: Response.json({ savedAt: 'now' })) as unknown as typeof fetch;
			expect(await replayOutbox('a', store, fetcher)).toBe('offline');
			expect(kept.ops).toHaveLength(1);
			expect(kept.attempts.get(trash.seq)).toBe(1);
			expect(kept.copies).toEqual([]);
			expect(kept.notices).toEqual([]);
		}
	});

	it('keeps a scene text when only its save gets a 4xx that is not the app refusing it', async () => {
		const { kept, store } = memoryOutbox([], [copy(S1, 'mine')]);
		const fetcher = (async () =>
			new Response('<html>Forbidden</html>', { status: 403 })) as unknown as typeof fetch;
		expect(await replayOutbox('a', store, fetcher)).toBe('offline');
		expect(kept.copies).toHaveLength(1);
		expect(kept.notices).toEqual([]);
	});

	it('goes on past a scene text a proxy refuses, and says so after three tries', async () => {
		const big = copy(S1, 'long', 1);
		const { kept, store } = memoryOutbox([], [big, copy(S2, 'short', 2)]);
		const fetcher = (async (url: string) =>
			url === `/api/scenes/${S1}`
				? new Response('<html>413 Request Entity Too Large</html>', { status: 413 })
				: Response.json(
						url === '/api/sync/ops' ? { results: [] } : { savedAt: 'now' }
					)) as unknown as typeof fetch;
		for (let round = 1; round <= 4; round++) {
			expect(await replayOutbox('a', store, fetcher)).toBe('offline');
			expect(kept.copies).toEqual([big]);
			expect(kept.notices).toHaveLength(round < 3 ? 0 : 1);
		}
		expect(kept.saved).toEqual([[S2, { bodyMd: 'short' }]]);
		expect(kept.notices[0].message).toBe(
			'Could not send “Old” (HTTP 413). It stays on this device and will be tried again.'
		);
	});

	it('sends nothing after an op that failed, sent apart or in a later request', async () => {
		const long = queued({ type: 'chapter.rename', chapterId: S1, title: 'x'.repeat(600) });
		const trash = queued({ type: 'scene.trash', sceneId: S2 });
		const restore = queued({ type: 'scene.restore', sceneId: S2 });
		const { kept, store } = memoryOutbox([long, trash, restore], []);
		const sent: string[][] = [];
		const fetcher = (async (_url: string, init: RequestInit) => {
			const ops = (JSON.parse(String(init.body)) as { ops: SyncOp[] }).ops;
			sent.push(ops.map((op) => op.type));
			if (ops.length > 1) return Response.json({ message: 'bad' }, { status: 400 });
			const status = ops[0].type === 'scene.trash' ? 'failed' : 'applied';
			return Response.json({ results: [{ id: ops[0].id, status, message: 'busy' }] });
		}) as unknown as typeof fetch;
		expect(await replayOutbox('a', store, fetcher)).toBe('offline');
		// The restore waits behind the trash, as the server holds it in one request.
		expect(sent).toEqual([
			['chapter.rename', 'scene.trash', 'scene.restore'],
			['chapter.rename'],
			['scene.trash']
		]);
		expect(kept.ops).toEqual([trash, restore]);
		expect(kept.notices).toEqual([]);
	});

	it('holds the ops after a stuck one, but not the text of a scene it does not make', async () => {
		const trash = queued({ type: 'scene.trash', sceneId: S2 });
		const rename = queued({ type: 'chapter.rename', chapterId: S2, title: 'Two' });
		const { kept, store } = memoryOutbox([trash, rename], [copy(S1, 'mine')], [S1]);
		const { calls, fetcher } = server((op) =>
			op.type === 'scene.trash'
				? { status: 'failed', message: 'busy' }
				: op.type === 'scene.keep'
					? applied()
					: null
		);
		expect(await replayOutbox('a', store, fetcher)).toBe('offline');
		expect(calls.map((call) => call.url)).toEqual([
			'/api/sync/ops',
			'/api/sync/ops',
			`/api/scenes/${S1}`
		]);
		expect((calls[1].body.ops as SyncOp[]).map((op) => op.type)).toEqual(['scene.keep']);
		expect(kept.ops).toEqual([trash, rename]);
		expect(kept.copies).toEqual([]);
		// Only the op the queue stopped at counts a try.
		expect([...kept.attempts]).toEqual([[trash.seq, 1]]);
	});

	it('counts no try when the connection fails', async () => {
		const trash = queued({ type: 'scene.trash', sceneId: S2 });
		const { kept, store } = memoryOutbox([trash], [copy(S1, 'mine')]);
		const fetcher = (async () => {
			throw new TypeError('failed to fetch');
		}) as unknown as typeof fetch;
		expect(await replayOutbox('a', store, fetcher)).toBe('offline');
		expect(kept.attempts.size).toBe(0);
	});

	it('lets the conflict copy keep a text changed elsewhere', async () => {
		const { kept, store } = memoryOutbox([], [copy(S1, 'mine')]);
		const { fetcher } = server(applied, () => Response.json({ conflict: true }, { status: 409 }));
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(kept.copies).toEqual([]);
		expect(kept.notices[0].message).toContain('Both versions are kept');
	});

	it('keeps a scene text a proxy or gateway answered with its own page', async () => {
		for (const put of [
			() => new Response('<html>Sign in</html>'),
			() => Response.json({ ok: true }),
			() => new Response('<html>Conflict</html>', { status: 409 }),
			() => new Response('<html>Gone</html>', { status: 410 }),
			() => new Response('<html>Not found</html>', { status: 404 })
		]) {
			const { kept, store } = memoryOutbox([], [copy(S1, 'mine')]);
			expect(await replayOutbox('a', store, server(applied, put).fetcher)).toBe('offline');
			expect(kept.copies).toHaveLength(1);
			expect(kept.saved).toEqual([]);
		}
	});

	it('does not send a title one of its saves held when the stored scene cannot be read', async () => {
		const pending = {
			...copy(S1, 'mine'),
			data: { bodyMd: 'mine', title: 'Pending' },
			titleHashes: [textHash('Old'), textHash('Pending')]
		};
		const { store } = memoryOutbox([], [pending]);
		const { calls, fetcher } = server(applied);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(calls[1].body.title).toBeUndefined();
	});

	it('keeps the copy, and sends nothing, when the server never says what it holds', async () => {
		const limit = new AbortController();
		const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
		const { kept, store } = memoryOutbox([], [copy(S1, 'mine')]);
		const { calls, fetcher } = server(applied);
		const silent = (async (url: string, init: RequestInit) => {
			if (init.method) return fetcher(url, init);
			limit.abort();
			throw init.signal!.reason;
		}) as typeof fetch;
		expect(await replayOutbox('a', store, silent)).toBe('offline');
		timeout.mockRestore();
		expect(calls.filter((call) => call.url.startsWith('/api/scenes/'))).toEqual([]);
		expect(kept.copies).toHaveLength(1);
	});

	it('sends only a title changed offline, over text changed elsewhere', async () => {
		const renamed = { ...copy(S1, 'before'), data: { bodyMd: 'before', title: 'New' } };
		const { kept, store } = memoryOutbox([], [renamed]);
		const stored = { bodyMd: 'Changed elsewhere.', title: 'Old', landed: false };
		const { calls, fetcher } = server(applied, undefined, stored);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(calls.slice(1).map((call) => call.body)).toEqual([
			expect.objectContaining({
				bodyMd: 'Changed elsewhere.',
				baseHashes: [textHash('Changed elsewhere.')],
				title: 'New'
			})
		]);
		expect(kept).toMatchObject({ copies: [], notices: [] });
	});

	it('sends a rename whose save never landed, not one that did', async () => {
		// "New" went in a save the page never heard back from.
		const renamed = {
			...copy(S1, 'before'),
			data: { bodyMd: 'before', title: 'New' },
			titleHashes: [textHash('Old'), textHash('New')]
		};
		const lost = memoryOutbox([], [renamed]);
		const notLanded = server(applied, undefined, { bodyMd: 'before', title: 'Old', landed: false });
		expect(await replayOutbox('a', lost.store, notLanded.fetcher)).toBe('done');
		expect(notLanded.calls[1].body).toMatchObject({
			title: 'New',
			titleHashes: renamed.titleHashes
		});
		const took = memoryOutbox([], [renamed]);
		const newer = { bodyMd: 'before', title: 'Newer', landed: false, titleLanded: true };
		const landed = server(applied, undefined, newer);
		expect(await replayOutbox('a', took.store, landed.fetcher)).toBe('done');
		expect(landed.calls.slice(1)).toEqual([]);
		expect(took.kept).toMatchObject({ copies: [], notices: [] });
	});

	it('does not put back text whose save landed after all, and sends it as built otherwise', async () => {
		// The page closed with this save out; the server took it, then newer text.
		const landed = { ...copy(S1, 'mine'), baseHashes: [textHash('before'), textHash('mine')] };
		const newer = { bodyMd: 'mine, and more', title: 'Old', landed: true };
		const first = memoryOutbox([], [landed]);
		const { calls, fetcher } = server(applied, undefined, newer);
		expect(await replayOutbox('a', first.store, fetcher)).toBe('done');
		expect(calls.slice(1)).toEqual([]);
		expect(first.kept).toMatchObject({ copies: [], notices: [] });
		// Not landed (or not known): it goes as it was built, for the conflict check.
		for (const unsure of [{ ...newer, landed: false }, undefined]) {
			const again = memoryOutbox([], [landed]);
			const sent = server(applied, undefined, unsure);
			expect(await replayOutbox('a', again.store, sent.fetcher)).toBe('done');
			expect(sent.calls.slice(1).map((call) => call.body.bodyMd)).toEqual(['mine']);
			expect(sent.calls[1].body.baseHashes).toEqual(landed.baseHashes);
		}
	});

	it('keeps everything when signed out, outdated, offline or for another account', async () => {
		const login = new Response('<html>');
		Object.defineProperty(login, 'redirected', { value: true });
		Object.defineProperty(login, 'url', { value: 'http://x/login' });
		const answers: [Response | Error, string][] = [
			[login, 'signed-out'],
			[new Response('', { status: 412, headers: { [APP_OUTDATED_HEADER]: '1' } }), 'outdated'],
			[new TypeError('failed to fetch'), 'offline'],
			[Response.json({ wrongAccount: true }, { status: 409 }), 'wrong-account']
		];
		for (const [answer, result] of answers) {
			const { kept, store } = memoryOutbox(
				[queued({ type: 'scene.trash', sceneId: S1 })],
				[copy(S1, 'mine')]
			);
			const fetcher = (async () => {
				if (answer instanceof Error) throw answer;
				return answer;
			}) as unknown as typeof fetch;
			expect(await replayOutbox('a', store, fetcher)).toBe(result);
			expect(kept.ops).toHaveLength(1);
			expect(kept.copies).toHaveLength(1);
		}
	});

	it('keeps a scene text the server refuses as another account’s', async () => {
		const { kept, store } = memoryOutbox([], [copy(S1, 'mine')]);
		const { calls, fetcher } = server(applied, () =>
			Response.json({ wrongAccount: true }, { status: 409 })
		);
		expect(await replayOutbox('a', store, fetcher)).toBe('wrong-account');
		expect(calls.at(-1)?.body.account).toBe('a');
		expect(kept.copies).toHaveLength(1);
		expect(kept.notices).toEqual([]);
	});

	it('leaves the copy of an editor still open to that editor', async () => {
		const open = copy(S1, 'typing');
		const { kept, store } = memoryOutbox([], [open]);
		const { calls, fetcher } = server(applied);
		const live = new Set([`codex-local:${open.source}`]);
		expect(await replayOutbox('a', store, fetcher, live)).toBe('done');
		expect(calls).toHaveLength(0);
		expect(kept.copies).toHaveLength(1);
		// Left by a page now gone, for an editor open in this tab to put back.
		expect(await replayOutbox('a', store, fetcher, new Set([open.target]))).toBe('done');
		expect(calls).toHaveLength(0);
	});
});

describe('replayOutbox, the outbox’s own sends', () => {
	it('records its send on the copy before it goes, and numbers the next one after it', async () => {
		const left = copy(S1, 'mine');
		const { kept, store } = memoryOutbox([], [left]);
		let recorded: unknown;
		const sending = store.sending;
		store.sending = async (c) => (recorded = await sending(c));
		const { calls, fetcher } = server(applied, () => new Response('down', { status: 503 }));
		expect(await replayOutbox('a', store, fetcher)).toBe('offline');
		// Its own source, not the copy's: the copy's page may still save under that.
		expect(calls[1].body.order).toEqual({ source: 'outboxsrc', seq: 1 });
		expect(recorded).toEqual({ source: 'outboxsrc', seq: 1 });
		expect(kept.copies[0].sent).toEqual({ source: 'outboxsrc', seq: 1 });
		await replayOutbox('a', store, fetcher);
		expect(calls.at(-1)?.body.order).toEqual({ source: 'outboxsrc', seq: 2 });
	});

	it('drops a copy whose earlier send landed with its answer lost, asking for that send', async () => {
		// Its first send landed, its answer lost; a second was refused since.
		const left = { ...copy(S1, 'mine'), sent: { source: 'outboxsrc', seq: 2 } };
		const { kept, store } = memoryOutbox([], [left]);
		const asked: string[] = [];
		const fetcher = (async (url: string, init: RequestInit) => {
			if (init.method === undefined) {
				const query = new URL(url, 'http://x').searchParams;
				asked.push(`${query.get('source')}:${query.get('seq')}`);
				const landed = query.get('source') === 'outboxsrc';
				return Response.json({ bodyMd: 'newer', title: 'Old', landed });
			}
			if (url === '/api/sync/ops') return Response.json({ results: [] });
			throw new Error(`sent ${url}`);
		}) as unknown as typeof fetch;
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(asked).toEqual([`${left.source}:3`, 'outboxsrc:1']);
		expect(kept).toMatchObject({ copies: [], notices: [] });
	});

	it('sends nothing for a copy written again since it was read, and leaves it to its page', async () => {
		const { kept, store } = memoryOutbox([], [copy(S1, 'mine')]);
		store.sending = async () => null;
		const { calls, fetcher } = server(applied);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(calls).toHaveLength(1);
		expect(kept.copies).toHaveLength(1);
		expect(kept.attempts.size).toBe(0);
	});

	it('sends nothing for a copy whose editor opened while the replay ran', async () => {
		const scene = copy(S1, 'mine');
		const { kept, store } = memoryOutbox(
			[],
			[scene],
			[],
			[
				{
					...scene,
					titleHashes: undefined,
					target: 'note:n1',
					data: { title: null, bodyMd: 'x' }
				} as RecordCopy
			]
		);
		const { calls, fetcher } = server(applied);
		const opened = async () => new Set([`scene:${S1}`, 'note:n1']);
		expect(await replayOutbox('a', store, fetcher, new Set(), opened)).toBe('done');
		expect(calls.map((call) => call.url)).toEqual(['/api/sync/ops']);
		expect(kept.copies).toHaveLength(1);
		expect(kept.records).toHaveLength(1);
	});
});

describe('replayOutbox, notes and entries', () => {
	const N1 = '00000000-0000-4000-8000-0000000000b1';
	const C1 = '00000000-0000-4000-8000-0000000000c1';
	const record = (target: string, data: RecordCopy['data']): RecordCopy => ({
		account: 'a',
		target,
		source: 'notepagexxxx',
		data,
		baseHashes: [textHash('base')],
		order: { source: 'notepagexxxx', seq: 2 },
		savedAt: 1
	});
	const note = () => record(`note:${N1}`, { title: 'Plan', bodyMd: 'Typed offline.' });
	const character = (storyId = STORY) =>
		record(`characters:${C1}:${storyId}`, {
			name: 'Ada',
			tags: ['A'],
			summaryMd: null,
			bodyMd: 'Bio.',
			details: [],
			categoryId: null,
			...(storyId ? { storyNotesMd: 'In this book.' } : {})
		});
	// A server for record saves: GETs answer landed, PUTs answer put().
	function recordServer(put: () => Response, landed = false) {
		const calls: { url: string; body: Record<string, unknown> }[] = [];
		const asked: string[] = [];
		const fetcher = (async (url: string, init: RequestInit) => {
			if (init.method === undefined) {
				asked.push(url);
				return Response.json({ landed });
			}
			const body = JSON.parse(String(init.body)) as Record<string, unknown>;
			if (url === '/api/sync/ops') return Response.json({ results: [] });
			calls.push({ url, body });
			return put();
		}) as unknown as typeof fetch;
		return { calls, asked, fetcher };
	}
	const saved = () => Response.json({ savedAt: 'now' });

	it('sends what makes a note typed offline and never stored', async () => {
		const create = {
			storyId: STORY,
			universeId: null,
			origin: { kind: 'page', id: null, name: 'Library' }
		};
		const typed = record(`note:${N1}`, {
			title: 'Plan',
			bodyMd: 'Typed offline.',
			create
		} as never);
		const { store } = memoryOutbox([], [], [], [typed]);
		const server = recordServer(saved);
		await replayOutbox('a', store, server.fetcher, new Set());
		expect(server.calls.map((call) => call.body.create)).toEqual([create]);
	});

	it('keeps the words of a new note the server refuses in the notice', async () => {
		const typed = record(`note:${N1}`, {
			title: 'Plan',
			bodyMd: 'Far too long.',
			create: { storyId: null, universeId: null, origin: { kind: 'page', id: null, name: 'L' } }
		} as never);
		const { kept, store } = memoryOutbox([], [], [], [typed]);
		const server = recordServer(() =>
			Response.json({ message: 'that is too long to save' }, { status: 413 })
		);
		await replayOutbox('a', store, server.fetcher, new Set());
		expect(kept.notices).toMatchObject([{ text: 'Plan\n\nFar too long.' }]);
		expect(kept.records).toEqual([]);
	});

	it('sends a note and an entry through their editors’ saves, on their bases', async () => {
		const lore = record(`lore:${C1}:`, {
			name: 'Magic',
			tags: ['spell'],
			summaryMd: 'S',
			bodyMd: 'Rules.',
			details: []
		});
		const { kept, store } = memoryOutbox([], [], [], [note(), character(), lore]);
		const { calls, asked, fetcher } = recordServer(saved);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(asked[0]).toBe(
			`/api/notes/${N1}?source=notepagexxxx&seq=2&sent=${textHash(JSON.stringify(['Plan', 'Typed offline.']))}`
		);
		expect(calls).toEqual([
			{
				url: `/api/notes/${N1}`,
				body: {
					title: 'Plan',
					bodyMd: 'Typed offline.',
					baseHashes: [textHash('base')],
					order: { source: 'outboxsrc', seq: 1 },
					account: 'a'
				}
			},
			{
				url: `/api/characters/${C1}`,
				body: {
					name: 'Ada',
					aliases: ['A'],
					summaryMd: null,
					bodyMd: 'Bio.',
					details: [],
					categoryId: null,
					storyId: STORY,
					storyNotesMd: 'In this book.',
					baseHashes: [textHash('base')],
					order: { source: 'outboxsrc', seq: 1 },
					account: 'a'
				}
			},
			{
				url: `/api/lore/${C1}`,
				body: {
					name: 'Magic',
					keywords: ['spell'],
					summaryMd: 'S',
					bodyMd: 'Rules.',
					details: [],
					categoryId: null,
					baseHashes: [textHash('base')],
					order: { source: 'outboxsrc', seq: 1 },
					account: 'a'
				}
			}
		]);
		expect(kept).toMatchObject({ records: [], notices: [] });
	});

	it('drops a copy whose save landed, its answer lost, without sending it', async () => {
		const { kept, store } = memoryOutbox([], [], [], [note()]);
		const { calls, fetcher } = recordServer(saved, true);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(calls).toEqual([]);
		expect(kept).toMatchObject({ records: [], notices: [] });
	});

	it('parks every field of a copy changed elsewhere, refused or gone, for its editor, and says so', async () => {
		const app = { headers: { 'x-codex-app': '1' } };
		const answers: [Response, RegExp][] = [
			[Response.json({ conflict: true }, { status: 409 }), /changed elsewhere.*compare/],
			[Response.json({ message: 'That note does not exist.' }, { status: 404, ...app }), /trash/],
			[Response.json({ message: 'Too long' }, { status: 413 }), /did not accept/]
		];
		for (const [answer, said] of answers) {
			const left = note();
			const { kept, store } = memoryOutbox([], [], [], [left]);
			const { calls, fetcher } = recordServer(() => answer.clone());
			expect(await replayOutbox('a', store, fetcher)).toBe('done');
			// Nothing dropped: the whole copy waits for its editor's restore.
			expect(kept.records).toEqual([
				{ ...note(), sent: { source: 'outboxsrc', seq: 1 }, parked: true }
			]);
			expect(kept.notices).toEqual([
				expect.objectContaining({ message: expect.stringMatching(said) })
			]);
			// Not sent again, nor told again.
			expect(await replayOutbox('a', store, fetcher)).toBe('done');
			expect(calls).toHaveLength(1);
			expect(kept.notices).toHaveLength(1);
		}
	});

	it('says nothing of a copy deleted or written again before it could be parked, and is done', async () => {
		const { kept, store } = memoryOutbox([], [], [], [note()]);
		store.park = async () => 'gone';
		const { fetcher } = recordServer(() => Response.json({ conflict: true }, { status: 409 }));
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(kept.notices).toEqual([]);
	});

	it('sends a copy whose park could not be written no more from this page, and says so once', async () => {
		const { kept, store } = memoryOutbox([], [], [], [{ ...note(), savedAt: 77 }]);
		store.park = async () => 'failed';
		const { calls, fetcher } = recordServer(() =>
			Response.json({ conflict: true }, { status: 409 })
		);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(calls).toHaveLength(1);
		expect(kept.records).toHaveLength(1);
		expect(kept.notices).toHaveLength(1);
	});

	it('takes a scene’s JSON 404 without the app’s mark for a proxy’s, and keeps its text', async () => {
		const { kept, store } = memoryOutbox([], [copy(S1, 'mine')]);
		const { fetcher } = server(applied, () =>
			Response.json({ message: 'Not found' }, { status: 404 })
		);
		expect(await replayOutbox('a', store, fetcher)).toBe('offline');
		expect(kept.copies).toHaveLength(1);
		expect(kept.notices).toEqual([]);
	});

	it('takes a JSON 404 without the app’s mark for a proxy’s, and keeps sending', async () => {
		const { kept, store } = memoryOutbox([], [], [], [note()]);
		const { fetcher } = recordServer(() =>
			Response.json({ message: 'Not found' }, { status: 404 })
		);
		expect(await replayOutbox('a', store, fetcher)).toBe('offline');
		expect(kept.records[0].parked).toBeUndefined();
		expect(kept.attempts.get(`note:${N1}`)).toBe(1);
	});

	it('keeps a copy an answer did not take, and says so after three tries', async () => {
		const { kept, store } = memoryOutbox([], [], [], [character('')]);
		const { fetcher } = recordServer(() => new Response('<html>', { status: 404 }));
		for (let i = 0; i < 3; i++) expect(await replayOutbox('a', store, fetcher)).toBe('offline');
		expect(kept.records).toHaveLength(1);
		expect(kept.notices).toEqual([
			expect.objectContaining({ message: expect.stringContaining('“Ada”') })
		]);
	});

	it('keeps everything when offline or for another account, and leaves open editors alone', async () => {
		const { kept, store } = memoryOutbox([], [], [], [note()]);
		const offline = (async (_url: string, init: RequestInit) => {
			if (init.method === undefined || init.method === 'PUT') throw new TypeError('offline');
			return Response.json({ results: [] });
		}) as unknown as typeof fetch;
		expect(await replayOutbox('a', store, offline)).toBe('offline');
		const other = recordServer(() => Response.json({ wrongAccount: true }, { status: 409 }));
		expect(await replayOutbox('a', store, other.fetcher)).toBe('wrong-account');
		const open = recordServer(saved);
		expect(await replayOutbox('a', store, open.fetcher, new Set([`note:${N1}`]))).toBe('done');
		expect(open.calls).toEqual([]);
		expect(kept.records).toHaveLength(1);
		expect(kept.notices).toEqual([]);
	});
});

describe('eitherSignal', () => {
	it('aborts when either signal does, with its reason, and lets go of both once released', () => {
		for (const which of [0, 1]) {
			const pair = [new AbortController(), new AbortController()];
			const both = eitherSignal(pair[0].signal, pair[1].signal);
			expect(both.signal.aborted).toBe(false);
			pair[which].abort('why');
			expect(both.signal.aborted).toBe(true);
			expect(both.signal.reason).toBe('why');
		}
		expect(
			eitherSignal(AbortSignal.abort('now'), new AbortController().signal).signal.aborted
		).toBe(true);
		const pair = [new AbortController(), new AbortController()];
		const removed = vi.spyOn(pair[0].signal, 'removeEventListener');
		const both = eitherSignal(pair[0].signal, pair[1].signal);
		both.release();
		expect(removed).toHaveBeenCalledTimes(1);
		pair[0].abort();
		expect(both.signal.aborted).toBe(false);
	});
});

describe('sessionFor', () => {
	it("asks with an empty send, and tells this account's session from another's, and proves nothing without the app's answer", async () => {
		const bodies: unknown[] = [];
		const answer = (response: Response | Error) =>
			vi.stubGlobal('fetch', async (_: unknown, init: RequestInit) => {
				bodies.push(JSON.parse(String(init.body)));
				if (response instanceof Error) throw response;
				return response;
			});
		try {
			answer(Response.json({ wrongAccount: true }, { status: 409 }));
			expect(await sessionFor('a')).toBe('elsewhere');
			expect(bodies).toEqual([{ account: 'a', ops: [] }]);
			answer(Response.json({ results: [] }));
			expect(await sessionFor('a')).toBe('mine');
			// Signed in again since the page loaded.
			answer(Response.json({ results: [], session: 's2' }));
			expect(await sessionFor('a', undefined, 's2')).toBe('mine');
			answer(Response.json({ results: [], session: 's2' }));
			expect(await sessionFor('a', undefined, 's1')).toBe('renewed');
			// Cannot tell: as before the check.
			answer(new TypeError('offline'));
			expect(await sessionFor('a')).toBe('unknown');
			// A proxy's 409 does not say another account is signed in.
			answer(new Response('<html>Conflict</html>', { status: 409 }));
			expect(await sessionFor('a')).toBe('unknown');
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe('waiting', () => {
	it('counts scenes once, other changes apart, and notes and entries', () => {
		const ops = [
			queued({ type: 'scene.trash', sceneId: S1 }),
			queued({ type: 'thread.resolve', threadId: S2 })
		];
		const review = { ...copy(S2, 'z'), target: `review:${S2}` };
		const opened = ['note:n1', 'note:n1:held', 'places:p1:s1', 'places:p1::held', 'lore:l1:'];
		expect(waiting(ops, [copy(S1, 'x'), copy(S2, 'y'), review], opened)).toEqual({
			scenes: 2,
			other: 1,
			notes: 1,
			entries: 2
		});
	});

	it('names the scene of a review edit from the offline copy', async () => {
		const review = {
			...copy(S1, 'reviewed'),
			target: `review:${S1}`,
			data: { bodyMd: 'reviewed' }
		};
		const { kept, store } = memoryOutbox([], [review]);
		store.scene = async () => ({ storyId: STORY, chapterId: null, title: 'The Harbour' });
		const { fetcher } = server(applied, () => Response.json({ conflict: true }, { status: 409 }));
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(kept.notices[0].message).toMatch(/^“The Harbour” was also changed elsewhere/);
	});

	it('sends a review edit left on the device through the scene save', async () => {
		const review = { ...copy(S1, 'reviewed'), target: `review:${S1}` };
		const { kept, store } = memoryOutbox([], [review]);
		const { calls, fetcher } = server(applied);
		expect(await replayOutbox('a', store, fetcher)).toBe('done');
		expect(calls.at(-1)).toMatchObject({ url: `/api/scenes/${S1}`, body: { bodyMd: 'reviewed' } });
		expect(kept.copies).toEqual([]);
	});
});

describe('inWords', () => {
	it('names what there is, in a list', () => {
		expect(inWords([[0, 'scene', 'scenes']])).toBe('');
		expect(inWords([[1, 'note', 'notes']])).toBe('1 note');
		expect(
			inWords([
				[2, 'scene', 'scenes'],
				[0, 'x', 'xs'],
				[1, 'note', 'notes'],
				[3, 'entry', 'entries']
			])
		).toBe('2 scenes, 1 note and 3 entries');
	});
});
