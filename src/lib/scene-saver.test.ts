import { describe, it, expect, vi, afterEach } from 'vitest';
import {
	createAutosave,
	OutdatedAppError,
	RetryConflictError,
	UnretryableSaveError
} from './autosave';
import {
	createSceneSaver,
	MAX_BASE_HASHES,
	SAVE_TIMEOUT_MS,
	saveTimeoutMs,
	SceneGoneError,
	SceneInTrashError,
	watchStoredScene
} from './scene-saver';
import { textHash } from './text-hash';
import { APP_OUTDATED_HEADER } from './save-protocol';
import { updated } from '$app/state';

vi.mock('$app/state', () => ({ updated: { check: vi.fn(async () => false) } }));

type Sent = {
	baseHashes: string[];
	titleHashes?: string[];
	title?: string | null;
	overwrite?: boolean;
	bodyMd: string;
	keepalive?: boolean;
	order: { source: string; seq: number };
};

// Each fetch is answered by the next queued responder; the request bodies are
// kept so the test can read what the saver sent.
function mockFetch(responders: (() => Response | Promise<Response>)[]) {
	const sent: Sent[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (_url: string, init: RequestInit) => {
			sent.push({ ...JSON.parse(String(init.body)), keepalive: init.keepalive });
			const next = responders.shift();
			if (!next) throw new Error('no response queued');
			return next();
		})
	);
	return sent;
}

const ok = () => new Response('{}', { status: 200 });
const conflict = (bodyMd: string) => () =>
	new Response(JSON.stringify({ conflict: true, bodyMd, title: null }), { status: 409 });
const networkError = () => {
	throw new TypeError('network');
};

afterEach(() => {
	vi.unstubAllGlobals();
});

const save = (bodyMd: string, keepalive = false) => ({ keepalive, title: null, bodyMd });

describe('createSceneSaver', () => {
	it('reports what landed, and not a save that was refused or superseded', async () => {
		mockFetch([
			ok,
			conflict('theirs'),
			() => new Response(JSON.stringify({ superseded: true }), { status: 200 })
		]);
		const landed = vi.fn();
		const saver = createSceneSaver('s', 'a', () => {}, 'Gate', landed);
		await saver.save({ keepalive: false, title: 'Iron Gate', bodyMd: 'ab' });
		expect(landed).toHaveBeenLastCalledWith({ bodyMd: 'ab', title: 'Iron Gate' });
		await expect(saver.save(save('abc'))).rejects.toThrow();
		saver.adopt('theirs');
		await saver.save({ keepalive: false, bodyMd: 'abcd' });
		expect(landed).toHaveBeenCalledTimes(1);
	});

	it('sends the title only when the writer changed it, with the fingerprint of the last saved one', async () => {
		const sent = mockFetch([ok, ok, ok]);
		const saver = createSceneSaver('s', 'a', () => {}, 'Gate');
		// Unchanged: a rename made in another window does not hold up the text.
		await saver.save({ keepalive: false, title: 'Gate', bodyMd: 'ab' });
		expect('title' in sent[0]).toBe(false);
		expect(sent[0].titleHashes).toBeUndefined();
		await saver.save({ keepalive: false, title: ' Iron Gate ', bodyMd: 'ab' });
		expect(sent[1]).toMatchObject({ title: ' Iron Gate ', titleHashes: [textHash('Gate')] });
		// Saved: the same title is not sent again.
		await saver.save({ keepalive: false, title: 'Iron Gate', bodyMd: 'abc' });
		expect('title' in sent[2]).toBe(false);
		// A conflict's title becomes the base once the writer settles it.
		saver.keepMine('abc', 'Wooden Gate');
		const after = mockFetch([ok]);
		await saver.save({ keepalive: false, title: 'Iron Gate', bodyMd: 'abc' });
		expect(after[0]).toMatchObject({
			title: 'Iron Gate',
			titleHashes: [textHash('Wooden Gate')],
			overwrite: true
		});
	});

	it("puts the writer's own text back over what it last saved", async () => {
		const sent = mockFetch([ok]);
		const saver = createSceneSaver('s', 'newer', () => {}, 'Gate');
		saver.keepMine();
		await saver.save({ keepalive: false, title: 'Gate', bodyMd: 'mine' });
		expect(sent[0]).toMatchObject({ baseHashes: [textHash('newer')], overwrite: true });
	});

	it('tells a title changed in this window from the one it opened with or saved', async () => {
		mockFetch([ok]);
		const saver = createSceneSaver('s', 'a', () => {}, 'Gate');
		expect(saver.titleEdited(' Gate ')).toBe(false);
		expect(saver.titleEdited('Iron Gate')).toBe(true);
		await saver.save({ keepalive: false, title: 'Iron Gate', bodyMd: 'a' });
		expect(saver.titleEdited('Iron Gate')).toBe(false);
		// After Keep mine the other window's title is the one held, so an
		// editor that takes it on sends no title and does not undo the rename.
		saver.keepMine('b', 'Wooden Gate');
		expect(saver.titleEdited('Wooden Gate')).toBe(false);
		const sent = mockFetch([ok]);
		await saver.save({ keepalive: false, title: 'Wooden Gate', bodyMd: 'a' });
		expect('title' in sent[0]).toBe(false);
	});

	it("takes this editor's conflict copies off the waiting list once the writer chooses", async () => {
		const urls: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) => {
				urls.push(url);
				if (url.endsWith('/settle')) return ok();
				return new Response(
					JSON.stringify({
						conflict: true,
						bodyMd: 'newer',
						title: null,
						keptId: `k${urls.length}`
					}),
					{ status: 409 }
				);
			})
		);
		const settled = vi.fn();
		const saver = createSceneSaver('s', 'a', () => {}, undefined, undefined, settled);
		await expect(saver.save(save('ab'))).rejects.toThrow();
		await expect(saver.save(save('abc'))).rejects.toThrow();
		expect(urls.filter((url) => url.endsWith('/settle'))).toEqual([]);
		saver.keepMine('newer');
		// Keep mine: only once the writer's text has landed.
		expect(urls.filter((url) => url.endsWith('/settle'))).toEqual([]);
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) => {
				urls.push(url);
				return ok();
			})
		);
		await saver.save(save('abc'));
		expect(urls.filter((url) => url.endsWith('/settle'))).toEqual([
			'/api/refused-edits/k1/settle',
			'/api/refused-edits/k2/settle'
		]);
		// Once both are settled, so the story's list reads them as settled.
		await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
	});

	it('settles the copy of a save refused before the base moved only once its retry lands', async () => {
		const urls: string[] = [];
		let answer = () =>
			new Response(JSON.stringify({ conflict: true, bodyMd: 'newer', title: null, keptId: 'k1' }), {
				status: 409
			});
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) => {
				urls.push(url);
				if (url.endsWith('/settle')) return ok();
				// The writer chose while this save was out.
				if (urls.length === 1) saver.keepMine('newer');
				return answer();
			})
		);
		const settles = () => urls.filter((url) => url.endsWith('/settle'));
		const saver = createSceneSaver('s', 'a', () => {});
		await expect(saver.save(save('ab'))).rejects.toThrow();
		expect(settles()).toEqual([]);
		// The retry is refused with the same text: the copy stays listed.
		await expect(saver.save(save('ab'))).rejects.toThrow();
		expect(settles()).toEqual([]);
		saver.keepMine('newer');
		answer = ok;
		await saver.save(save('ab'));
		expect(settles()).toEqual(['/api/refused-edits/k1/settle']);
	});

	it('keeps the copies of edits held after Load newer version listed until put back or dismissed', async () => {
		const urls: string[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) => {
				urls.push(url);
				if (url.endsWith('/settle')) return ok();
				return new Response(
					JSON.stringify({ conflict: true, bodyMd: 'newer', title: null, keptId: 'k1' }),
					{ status: 409 }
				);
			})
		);
		const settles = () => urls.filter((url) => url.endsWith('/settle'));
		const saver = createSceneSaver('s', 'a', () => {});
		await expect(saver.save(save('ab'))).rejects.toThrow();
		saver.holdCopies();
		saver.adopt('newer');
		// Held only on screen: a crash now must still leave the copy to choose on.
		expect(settles()).toEqual([]);
		saver.releaseHeld();
		expect(settles()).toEqual(['/api/refused-edits/k1/settle']);
	});

	it('settles nothing on a later save after Keep mine was refused again and the writer loaded the newer version', async () => {
		const urls: string[] = [];
		let refuse = true;
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) => {
				urls.push(url);
				if (url.endsWith('/settle') || !refuse) return ok();
				return new Response(
					JSON.stringify({
						conflict: true,
						bodyMd: 'newer',
						title: null,
						keptId: `k${urls.length}`
					}),
					{ status: 409 }
				);
			})
		);
		const settles = () => urls.filter((url) => url.endsWith('/settle'));
		const saver = createSceneSaver('s', 'a', () => {});
		await expect(saver.save(save('ab'))).rejects.toThrow();
		saver.keepMine('newer');
		await expect(saver.save(save('ab'))).rejects.toThrow();
		saver.holdCopies();
		saver.adopt('newer');
		refuse = false;
		await saver.save(save('newer, typed on'));
		expect(settles()).toEqual([]);
		// Put back or dismissed: both copies go.
		saver.releaseHeld();
		expect(settles()).toEqual(['/api/refused-edits/k1/settle', '/api/refused-edits/k2/settle']);
	});

	it('reports edits built before a merge or split as partial and leaves their copy listed', async () => {
		const urls: string[] = [];
		let partial = false;
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) => {
				urls.push(url);
				if (url.endsWith('/settle')) return ok();
				const id = partial ? 'k2' : 'k1';
				return new Response(
					JSON.stringify({ conflict: true, bodyMd: 'merged', title: null, keptId: id, partial }),
					{ status: 409 }
				);
			})
		);
		const reported: unknown[] = [];
		const saver = createSceneSaver('s', 'a', (next) => reported.push(next));
		await expect(saver.save(save('ab'))).rejects.toThrow();
		expect(reported.at(-1)).toMatchObject({ partial: false });
		saver.holdCopies();
		partial = true;
		await expect(saver.save(save('abc'))).rejects.toThrow();
		expect(reported.at(-1)).toMatchObject({ bodyMd: 'merged', partial: true });
		// Loading the newer text ends the conflict without settling the copies,
		// and a later Keep mine does not settle the held one either.
		saver.adopt('merged');
		saver.keepMine('merged');
		expect(urls.filter((url) => url.endsWith('/settle'))).toEqual([]);
	});

	it('lists its conflict copies, the one holding the latest refused text last', async () => {
		const ids = ['k1', 'k2', 'k1'];
		vi.stubGlobal(
			'fetch',
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({ conflict: true, bodyMd: 'newer', title: null, keptId: ids.shift() }),
						{ status: 409 }
					)
			)
		);
		const saver = createSceneSaver('s', 'a', () => {});
		await expect(saver.save(save('ab'))).rejects.toThrow();
		await expect(saver.save(save('abc'))).rejects.toThrow();
		expect(saver.copies()).toEqual(['k1', 'k2']);
		// Typed back to the first text: its copy is the latest again.
		await expect(saver.save(save('ab'))).rejects.toThrow();
		expect(saver.copies()).toEqual(['k2', 'k1']);
	});

	it('sends no title for an editor that does not edit it', async () => {
		const sent = mockFetch([ok]);
		await createSceneSaver('s', 'a', () => {}).save({ keepalive: false, bodyMd: 'ab' });
		expect('title' in sent[0]).toBe(false);
		expect(sent[0].titleHashes).toBeUndefined();
	});

	it('sends the last saved text as the base', async () => {
		const sent = mockFetch([ok, ok]);
		const saver = createSceneSaver('s', 'a', () => {});
		await saver.save(save('ab'));
		await saver.save(save('abc'));
		expect(sent[0].baseHashes).toEqual([textHash('a')]);
		expect(sent[1].baseHashes).toEqual([textHash('ab')]);
	});

	it('numbers its saves, so the server can drop an older one that arrives late', async () => {
		const sent = mockFetch([networkError, ok, ok]);
		const saver = createSceneSaver('s', 'a', () => {});
		await expect(saver.save(save('ab'))).rejects.toThrow();
		await saver.save(save('ab'));
		await saver.save(save('a', true));
		expect(sent.map((s) => s.order.seq)).toEqual([1, 2, 3]);
		expect(new Set(sent.map((s) => s.order.source)).size).toBe(1);
		// Another editor of the same scene is another copy.
		const other = mockFetch([ok]);
		await createSceneSaver('s', 'a', () => {}).save(save('b'));
		expect(other[0].order.source).not.toBe(sent[0].order.source);
	});

	it('does not build on a save the server dropped as older than one it holds', async () => {
		const superseded = () => new Response('{"superseded":true}', { status: 200 });
		const sent = mockFetch([superseded, ok]);
		const saver = createSceneSaver('s', 'a', () => {});
		await saver.save(save('ab'));
		await saver.save(save('abc'));
		// The dropped text is no longer one the server may hold.
		expect(sent[1].baseHashes).toEqual([textHash('a')]);
	});

	it('advances the base after a successful close-tab save', async () => {
		const sent = mockFetch([ok, ok]);
		const saver = createSceneSaver('s', 'a', () => {});
		await saver.save(save('ab', true));
		await saver.save(save('abc'));
		expect(sent[1].baseHashes).toEqual([textHash('ab')]);
	});

	it('keeps a save answered by a gateway error as an accepted base', async () => {
		const sent = mockFetch([() => new Response('', { status: 502 }), ok]);
		const saver = createSceneSaver('s', 'a', () => {});
		await expect(saver.save(save('ab'))).rejects.toThrow();
		await saver.save(save('abc'));
		expect(sent[1].baseHashes).toEqual([textHash('a'), textHash('ab')]);
	});

	it('keeps a save lost to a network error as an accepted base', async () => {
		const sent = mockFetch([networkError, ok]);
		const saver = createSceneSaver('s', 'a', () => {});
		await expect(saver.save(save('ab'))).rejects.toThrow();
		await saver.save(save('abc'));
		expect(sent[1].baseHashes).toEqual([textHash('a'), textHash('ab')]);
	});

	it('keeps an older unsettled save as a base through retries of the same text', async () => {
		const sent = mockFetch([networkError, networkError, networkError, networkError, ok]);
		const saver = createSceneSaver('s', 'a', () => {});
		await expect(saver.save(save('ab'))).rejects.toThrow();
		for (let i = 0; i < 3; i++) await expect(saver.save(save('abc'))).rejects.toThrow();
		await saver.save(save('abcd'));
		expect(sent[4].baseHashes).toEqual([textHash('a'), textHash('ab'), textHash('abc')]);
	});

	it('keeps the oldest of several timed-out saves, up to the cap', async () => {
		const bodies = ['b', 'c', 'd', 'e', 'f'];
		const sent = mockFetch([...bodies.map(() => networkError), ok]);
		const saver = createSceneSaver('s', 'a', () => {});
		for (const body of bodies) await expect(saver.save(save(body))).rejects.toThrow();
		await saver.save(save('g'));
		// The server may have applied 'b' late; it must still count as a base.
		expect(sent[5].baseHashes).toContain(textHash('b'));
	});

	it('never sends more fingerprints than the server accepts', async () => {
		const bodies = Array.from({ length: MAX_BASE_HASHES + 2 }, (_, i) => `t${i}`);
		const sent = mockFetch([...bodies.map(() => networkError), ok]);
		const saver = createSceneSaver('s', 'a', () => {});
		for (const body of bodies) await expect(saver.save(save(body))).rejects.toThrow();
		await saver.save(save('last'));
		expect(sent.at(-1)!.baseHashes).toHaveLength(MAX_BASE_HASHES);
	});

	it('gives up on a save with no answer, as a retryable network error', async () => {
		vi.useFakeTimers();
		try {
			vi.stubGlobal(
				'fetch',
				vi.fn(
					(_url: string, init: RequestInit) =>
						new Promise((_resolve, reject) => {
							init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
						})
				)
			);
			const saver = createSceneSaver('s', 'a', () => {});
			const saving = saver.save(save('ab'));
			const outcome = expect(saving).rejects.not.toBeInstanceOf(UnretryableSaveError);
			await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS + 1000);
			await outcome;
		} finally {
			vi.useRealTimers();
		}
	});

	it('caps the time a long scene gets at two minutes', () => {
		expect(saveTimeoutMs('short')).toBeLessThan(SAVE_TIMEOUT_MS + 100);
		expect(saveTimeoutMs('x'.repeat(1_000_000))).toBe(120_000);
	});

	it('gives a long scene more time before it gives up', async () => {
		vi.useFakeTimers();
		try {
			let aborted = false;
			vi.stubGlobal(
				'fetch',
				vi.fn(
					(_url: string, init: RequestInit) =>
						new Promise((_resolve, reject) => {
							init.signal?.addEventListener('abort', () => {
								aborted = true;
								reject(new Error('aborted'));
							});
						})
				)
			);
			const saver = createSceneSaver('s', 'a', () => {});
			const saving = saver.save(save('x'.repeat(100_000)));
			saving.catch(() => {});
			await vi.advanceTimersByTimeAsync(SAVE_TIMEOUT_MS + 1000);
			expect(aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(110_000);
			expect(aborted).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it('sends a close-tab save as keepalive only when the body fits the cap', async () => {
		const sent = mockFetch([ok, ok]);
		const saver = createSceneSaver('s', 'a', () => {});
		await saver.save(save('short', true));
		await saver.save(save('x'.repeat(70_000), true));
		expect(sent[0].keepalive).toBe(true);
		expect(sent[1].keepalive).toBe(false);
	});

	it('refuses a conflict with an error autosave does not retry', async () => {
		mockFetch([conflict('theirs')]);
		const saver = createSceneSaver('s', 'a', () => {});
		await expect(saver.save(save('mine'))).rejects.toBeInstanceOf(UnretryableSaveError);
	});

	it('refuses a 4xx as unretryable and a 5xx as retryable', async () => {
		mockFetch([
			() => new Response('{}', { status: 413 }),
			() => new Response('{}', { status: 503 })
		]);
		const saver = createSceneSaver('s', 'a', () => {});
		await expect(saver.save(save('b'))).rejects.toBeInstanceOf(UnretryableSaveError);
		const retryable = saver.save(save('c'));
		await expect(retryable).rejects.toThrow('save failed: 503');
		await expect(retryable).rejects.not.toBeInstanceOf(UnretryableSaveError);
	});

	it('keeps a save refused as from an outdated page to send again, and asks for the new build', async () => {
		mockFetch([
			() => new Response('{}', { status: 412, headers: { [APP_OUTDATED_HEADER]: '1' } }),
			() => new Response('{}', { status: 412 })
		]);
		const saver = createSceneSaver('s', 'a', () => {});
		const outdated = saver.save(save('b'));
		await expect(outdated).rejects.toThrow('the app was updated');
		await expect(outdated).rejects.not.toBeInstanceOf(UnretryableSaveError);
		await expect(outdated).rejects.toBeInstanceOf(OutdatedAppError);
		expect(updated.check).toHaveBeenCalledTimes(1);
		// Any other 412 keeps its meaning.
		await expect(saver.save(save('c'))).rejects.toBeInstanceOf(UnretryableSaveError);
		expect(updated.check).toHaveBeenCalledTimes(1);
	});

	it('tells a scene in the trash apart, and does not retry it', async () => {
		mockFetch([() => new Response('{}', { status: 410 })]);
		const saver = createSceneSaver('s', 'a', () => {});
		await expect(saver.save(save('b'))).rejects.toBeInstanceOf(SceneInTrashError);
	});

	it('tells a scene gone for good apart, and does not retry it', async () => {
		mockFetch([() => new Response('{}', { status: 404 })]);
		const saver = createSceneSaver('s', 'a', () => {});
		await expect(saver.save(save('b'))).rejects.toBeInstanceOf(SceneGoneError);
	});

	it('reports a conflict, and keepMine overwrites once', async () => {
		const sent = mockFetch([conflict('theirs'), ok, ok]);
		const seen: (string | null)[] = [];
		const saver = createSceneSaver('s', 'a', (c) => seen.push(c?.bodyMd ?? null));
		await expect(saver.save(save('mine'))).rejects.toThrow();
		saver.keepMine('theirs');
		await saver.save(save('mine'));
		await saver.save(save('mine2'));
		expect(seen).toEqual(['theirs', null]);
		expect(sent[1]).toMatchObject({ baseHashes: [textHash('theirs')], overwrite: true });
		expect(sent[2].overwrite).toBeUndefined();
	});

	it('builds on the stored text after adopting one with Windows line breaks', async () => {
		// The editor shows it with plain newlines; the server checks the
		// fingerprint of the text it stores, so that is the base to send.
		const sent = mockFetch([ok]);
		const saver = createSceneSaver('s', 'a', () => {});
		saver.adopt('Intro\r\nThe end.');
		await saver.save(save('Intro\nThe end.'));
		expect(sent[0].baseHashes).toEqual([textHash('Intro\r\nThe end.')]);
	});

	it('ignores a refusal for a save started before the conflict was settled', async () => {
		let answer!: (r: Response) => void;
		mockFetch([() => new Promise<Response>((r) => (answer = r))]);
		const seen: (string | null)[] = [];
		const saver = createSceneSaver('s', 'a', (c) => seen.push(c?.bodyMd ?? null));
		const stale = saver.save(save('mine'));
		saver.adopt('theirs');
		answer(conflict('theirs')());
		// Tried again on the new base, not held with no notice showing.
		await expect(stale).rejects.toBeInstanceOf(RetryConflictError);
		expect(seen).toEqual([null]);
	});

	it('sends an edit again when its refusal came back after Keep mine', async () => {
		vi.useFakeTimers();
		try {
			let answer!: (r: Response) => void;
			const sent = mockFetch([() => new Promise<Response>((r) => (answer = r)), ok]);
			const seen: (string | null)[] = [];
			const saver = createSceneSaver('s', 'a', (c) => seen.push(c?.bodyMd ?? null));
			const autosave = createAutosave({
				debounceMs: 10,
				save: ({ keepalive }) => saver.save(save('mine', keepalive))
			});
			autosave.schedule();
			await vi.advanceTimersByTimeAsync(10);
			saver.keepMine('theirs');
			answer(conflict('theirs')());
			await vi.advanceTimersByTimeAsync(5000);
			expect(sent).toHaveLength(2);
			expect(sent[1]).toMatchObject({ overwrite: true, baseHashes: [textHash('theirs')] });
			expect(autosave.isDirty()).toBe(false);
			expect(seen).toEqual([null]);
		} finally {
			vi.useRealTimers();
		}
	});

	it('retries a refusal whose body does not say what is stored', async () => {
		mockFetch([
			() => new Response('<html>proxy error</html>', { status: 409 }),
			() => new Response('{}', { status: 409 })
		]);
		const onConflict = vi.fn();
		const saver = createSceneSaver('s', 'a', onConflict);
		await expect(saver.save(save('b'))).rejects.toBeInstanceOf(RetryConflictError);
		await expect(saver.save(save('b'))).rejects.toBeInstanceOf(RetryConflictError);
		expect(onConflict).not.toHaveBeenCalled();
	});

	it('reports such a refusal as one to send again, not as offline', async () => {
		mockFetch([() => new Response('not json', { status: 409 })]);
		const saver = createSceneSaver('s', 'a', () => {});
		const autosave = createAutosave({
			debounceMs: 10,
			save: ({ keepalive }) => saver.save(save('b', keepalive))
		});
		autosave.schedule();
		expect(await autosave.settle()).toBe(false);
		expect(autosave.notSentReason()).toBe('retry');
		await autosave.teardown().catch(() => {});
	});

	it('settles the conflict when an edit sent while it showed is taken', async () => {
		// The writer reverted the title that clashed with a rename made
		// elsewhere; Load newer version sends the text first, and it lands.
		const sent = mockFetch([conflict('Old.'), ok]);
		const seen: (string | null)[] = [];
		const saver = createSceneSaver('s', 'Old.', (c) => seen.push(c?.bodyMd ?? null), 'Gate');
		await expect(
			saver.save({ keepalive: false, title: 'Iron Gate', bodyMd: 'Old. Mine.' })
		).rejects.toThrow();
		await saver.save({ keepalive: false, title: 'Gate', bodyMd: 'Old. Mine.' });
		expect('title' in sent[1]).toBe(false);
		expect(seen).toEqual(['Old.', null]);
		expect(saver.bodyEdited('Old. Mine.')).toBe(false);
	});

	it('tells text changed in this window from the text it opened with or saved', async () => {
		mockFetch([ok]);
		const saver = createSceneSaver('s', 'Old.', () => {});
		expect(saver.bodyEdited('Old.')).toBe(false);
		expect(saver.bodyEdited('Old. New.')).toBe(true);
		await saver.save(save('Old. New.'));
		expect(saver.bodyEdited('Old. New.')).toBe(false);
		expect(saver.bodyEdited('Old.')).toBe(true);
		// Keep mine on the other window's text: that is what the server holds.
		saver.keepMine('Theirs.');
		expect(saver.bodyEdited('Theirs.')).toBe(false);
		// The editor shows stored Windows line breaks as plain newlines.
		saver.adopt('One\r\nTwo');
		expect(saver.bodyEdited('One\nTwo')).toBe(false);
	});

	it('does not count a save refused as a conflict as saved text', async () => {
		mockFetch([conflict('Theirs.')]);
		const saver = createSceneSaver('s', 'Old.', () => {});
		await expect(saver.save(save('Old. Mine.'))).rejects.toThrow();
		expect(saver.bodyEdited('Old. Mine.')).toBe(true);
		expect(saver.bodyEdited('Old.')).toBe(false);
	});

	it('ignores the success of a save started before the conflict was settled', async () => {
		let answer!: (r: Response) => void;
		const sent = mockFetch([() => new Promise<Response>((r) => (answer = r)), ok]);
		const saver = createSceneSaver('s', 'a', () => {});
		const stale = saver.save(save('mine'));
		saver.keepMine('theirs');
		answer(ok());
		await stale;
		// The choice to overwrite still stands, from the text it was made on.
		await saver.save(save('mine, and on'));
		expect(sent[1]).toMatchObject({ overwrite: true, baseHashes: [textHash('theirs')] });
	});

	it('rebases onto an accepted suggestion made on the text it saved', async () => {
		const sent = mockFetch([ok]);
		const saver = createSceneSaver('s', 'a', () => {});
		saver.rebase('a, accepted', textHash('a'));
		await saver.save(save('a, accepted, typed'));
		expect(sent[0].baseHashes).toEqual([textHash('a, accepted')]);
	});

	it('knows the text it saved and a save still on its way, and no other', async () => {
		mockFetch([ok]);
		const saver = createSceneSaver('s', 'a', () => {});
		expect(saver.knows(textHash('a'))).toBe(true);
		expect(saver.knows(textHash('elsewhere'))).toBe(false);
		await saver.save(save('b'));
		expect(saver.knows(textHash('b'))).toBe(true);
		expect(saver.knows(textHash('a'))).toBe(false);
	});

	it('does not rebase when the accept was applied to text from another window', async () => {
		const sent = mockFetch([ok]);
		const saver = createSceneSaver('s', 'a', () => {});
		saver.rebase('elsewhere, accepted', textHash('elsewhere'));
		await saver.save(save('a, accepted'));
		expect(sent[0].baseHashes).toEqual([textHash('a')]);
	});
});

describe('watchStoredScene', () => {
	it('loads newer text on return only while nothing is unsaved', async () => {
		const stored = { bodyMd: 'theirs', title: 'Gate' };
		const fetch = vi.fn(async () => new Response(JSON.stringify(stored), { status: 200 }));
		vi.stubGlobal('fetch', fetch);
		const doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
		vi.stubGlobal('document', doc);
		vi.stubGlobal('window', new EventTarget());
		let idle = true;
		let version = 1;
		const shown: unknown[] = [];
		let trashed: boolean | null = null;
		const { stop, check } = watchStoredScene('s', {
			idle: () => idle,
			version: () => String(version),
			known: () => 'k1',
			show: (s) => shown.push(s),
			inTrash: (t) => (trashed = t)
		});
		const pageshow = (persisted: boolean) =>
			window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
		// Each event below comes long enough after the last check.
		let now = 0;
		vi.spyOn(Date, 'now').mockImplementation(() => (now += 30_000));
		const settle = () => new Promise((resolve) => setTimeout(resolve));

		// Still hidden: nothing is fetched.
		doc.dispatchEvent(new Event('visibilitychange'));
		expect(fetch).not.toHaveBeenCalled();

		doc.visibilityState = 'visible';
		doc.dispatchEvent(new Event('visibilitychange'));
		await settle();
		expect(shown).toEqual([stored]);

		// A normal load already has the stored text.
		pageshow(false);
		await settle();
		expect(fetch).toHaveBeenCalledTimes(1);

		// Unsaved edits: they go out as usual, nothing is loaded.
		idle = false;
		pageshow(true);
		await settle();
		expect(fetch).toHaveBeenCalledTimes(1);

		// Typed while the fetch was out: the edit wins.
		idle = true;
		fetch.mockImplementationOnce(async () => {
			idle = false;
			return new Response(JSON.stringify(stored), { status: 200 });
		});
		window.dispatchEvent(new Event('online'));
		await settle();
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(shown).toHaveLength(1);

		// A save landed while a slow fetch was out: its older answer is dropped.
		idle = true;
		fetch.mockImplementationOnce(async () => {
			version++;
			return new Response(JSON.stringify(stored), { status: 200 });
		});
		pageshow(true);
		await settle();
		expect(fetch).toHaveBeenCalledTimes(3);
		expect(shown).toHaveLength(1);

		// Trashed or merged away elsewhere: the notice shows before any typing.
		fetch.mockImplementationOnce(async () => new Response('{}', { status: 410 }));
		pageshow(true);
		await settle();
		expect(trashed).toBe(true);
		expect(shown).toHaveLength(1);

		// Restored elsewhere: the notice goes. check also runs on its own (a
		// page-hide save answered late).
		await check();
		expect(trashed).toBe(false);
		expect(fetch).toHaveBeenCalledTimes(5);
		expect(fetch).toHaveBeenLastCalledWith('/api/scenes/s?known=k1');

		// Unchanged: the answer carries no text, and nothing is shown.
		const seen = shown.length;
		fetch.mockImplementationOnce(async () => new Response('{"unchanged":true}', { status: 200 }));
		await check();
		expect(shown).toHaveLength(seen);
		expect(fetch).toHaveBeenCalledTimes(6);

		// Events closer together than that check once.
		now += 30_000;
		vi.spyOn(Date, 'now').mockImplementation(() => now);
		doc.dispatchEvent(new Event('visibilitychange'));
		await settle();
		doc.dispatchEvent(new Event('visibilitychange'));
		await settle();
		expect(fetch).toHaveBeenCalledTimes(7);

		stop();
		now += 30_000;
		doc.dispatchEvent(new Event('visibilitychange'));
		expect(fetch).toHaveBeenCalledTimes(7);
		vi.restoreAllMocks();
	});
});
