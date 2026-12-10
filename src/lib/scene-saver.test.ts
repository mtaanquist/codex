import { describe, it, expect, vi, afterEach } from 'vitest';
import { UnretryableSaveError } from './autosave';
import { createSceneSaver, MAX_BASE_HASHES, SAVE_TIMEOUT_MS, saveTimeoutMs } from './scene-saver';
import { textHash } from './text-hash';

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
		await expect(stale).rejects.toThrow();
		expect(seen).toEqual([null]);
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
