import { describe, it, expect } from 'vitest';
import {
	FORMS_PER_USER,
	USERS_KEPT,
	inSaveOrder as inOrder,
	readSaveOrder,
	saveInOrder,
	savedOrderCounts,
	type SaveOrder
} from './autosave-order';

// A plain save of form `form` for the user before the colon.
function inSaveOrder<T>(
	key: string,
	seq: number,
	run: () => Promise<T>,
	opts: Parameters<typeof inOrder>[3] & Partial<SaveOrder> = {}
) {
	const [user, form] = key.split(':');
	return inOrder(user, { form, seq, press: opts.press ?? false }, run, opts);
}

function post(body: string, headers: Record<string, string> = {}) {
	return new Request('http://localhost/account/assistant?/saveEmbeddings', {
		method: 'POST',
		headers: {
			'content-type': 'application/x-www-form-urlencoded',
			'x-sveltekit-action': 'true',
			...headers
		},
		body
	});
}

describe('readSaveOrder', () => {
	it("reads an autosave's form and number, and leaves the body for the action", async () => {
		const request = post('model=a&autosave-order=k3x9.12');
		expect(await readSaveOrder(request)).toEqual({ form: 'k3x9', seq: 12, press: false });
		expect((await request.formData()).get('model')).toBe('a');
	});

	it('reads a press', async () => {
		expect(await readSaveOrder(post('autosave-order=k3x9.12.press'))).toEqual({
			form: 'k3x9',
			seq: 12,
			press: true
		});
	});

	// #1961: kit answers a body over BODY_SIZE_LIMIT with its own 413.
	it('leaves a body it cannot read to kit', async () => {
		const body = new ReadableStream({
			pull(controller) {
				controller.error(new Error('Content-length of 99 exceeds limit of 10 bytes.'));
			}
		});
		const request = new Request('http://localhost/account?/saveEmbeddings', {
			method: 'POST',
			headers: {
				'content-type': 'application/x-www-form-urlencoded',
				'x-sveltekit-action': 'true'
			},
			body,
			duplex: 'half'
		} as RequestInit);
		expect(await readSaveOrder(request)).toBeNull();
	});

	it('ignores a post without one, or one that is not a form action', async () => {
		expect(await readSaveOrder(post('model=a'))).toBeNull();
		expect(await readSaveOrder(post('autosave-order=bad'))).toBeNull();
		const upload = post('x', { 'content-type': 'multipart/form-data; boundary=x' });
		expect(await readSaveOrder(upload)).toBeNull();
		const plain = new Request('http://localhost/x', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: 'autosave-order=k.1'
		});
		expect(await readSaveOrder(plain)).toBeNull();
	});
});

describe('inSaveOrder', () => {
	it('runs a save after an earlier one of the same form still running', async () => {
		const ran: string[] = [];
		let finishFirst!: () => void;
		const first = inSaveOrder('u:wait', 1, async () => {
			await new Promise<void>((resolve) => (finishFirst = resolve));
			ran.push('first');
		});
		const second = inSaveOrder('u:wait', 2, async () => {
			ran.push('second');
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(ran).toEqual([]);
		finishFirst();
		await Promise.all([first, second]);
		expect(ran).toEqual(['first', 'second']);
	});

	// #1946: a save the browser gave up on, arriving after the next.
	it('refuses a save older than one already seen', async () => {
		expect(await inSaveOrder('u:late', 5, async () => 'new')).toBe('new');
		let ran = false;
		expect(await inSaveOrder('u:late', 4, async () => (ran = true))).toBeNull();
		expect(ran).toBe(false);
	});

	it('runs the next save after one that threw', async () => {
		await expect(
			inSaveOrder('u:threw', 1, async () => {
				throw new Error('boom');
			})
		).rejects.toThrow('boom');
		expect(await inSaveOrder('u:threw', 2, async () => 'ok')).toBe('ok');
	});

	// #1957: a save the browser has given up on does not run once its turn
	// comes, minutes later.
	it('does not run a waiting save once the browser has gone', async () => {
		let finishFirst!: () => void;
		const first = inSaveOrder('u:gone', 1, () => new Promise<void>((r) => (finishFirst = r)));
		const browser = new AbortController();
		let ran = false;
		const second = inSaveOrder('u:gone', 2, async () => (ran = true), {
			signal: browser.signal
		});
		browser.abort();
		expect(await second).toBeNull();
		finishFirst();
		await first;
		expect(ran).toBe(false);
	});

	it('does not wait for the earlier save when the browser has already gone', async () => {
		let finishFirst!: () => void;
		const first = inSaveOrder('u:gone-early', 1, () => new Promise<void>((r) => (finishFirst = r)));
		const browser = new AbortController();
		browser.abort();
		let ran = false;
		const second = inSaveOrder('u:gone-early', 2, async () => (ran = true), {
			signal: browser.signal,
			waitMs: 60_000
		});
		const answer = await Promise.race([
			second,
			new Promise((resolve) => setTimeout(() => resolve('still waiting'), 50))
		]);
		expect(answer).toBeNull();
		finishFirst();
		await first;
		expect(ran).toBe(false);
	});

	it('stops waiting after a while, and the next save still waits for the earlier one', async () => {
		const ran: string[] = [];
		let finishFirst!: () => void;
		const first = inSaveOrder('u:slow', 1, async () => {
			await new Promise<void>((r) => (finishFirst = r));
			ran.push('first');
		});
		expect(await inSaveOrder('u:slow', 2, async () => ran.push('second'), { waitMs: 5 })).toBe(
			null
		);
		const third = inSaveOrder('u:slow', 3, async () => ran.push('third'));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(ran).toEqual([]);
		finishFirst();
		await Promise.all([first, third]);
		expect(ran).toEqual(['first', 'third']);
	});

	// #1957: Test connection can wait on a slow model for minutes.
	it('runs a press after the saves before it, but does not hold the saves after it', async () => {
		const ran: string[] = [];
		let finishSave!: () => void;
		let finishTest!: () => void;
		const save = inSaveOrder('u:press', 1, async () => {
			await new Promise<void>((r) => (finishSave = r));
			ran.push('save');
		});
		const press = inSaveOrder(
			'u:press',
			2,
			async () => {
				ran.push('press saved');
				await new Promise<void>((r) => (finishTest = r));
				ran.push('press tested');
			},
			{ press: true }
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(ran).toEqual([]);
		finishSave();
		await save;
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(ran).toEqual(['save', 'press saved']);
		expect(await inSaveOrder('u:press', 3, async () => 'later')).toBe('later');
		finishTest();
		await press;
		// A press older than a save already seen is refused like a save.
		expect(await inSaveOrder('u:press', 2, async () => 'old', { press: true })).toBeNull();
	});

	// #1959: a flood of new form ids cannot grow the map without limit.
	it("keeps at most a set number of each user's forms, dropping the oldest", async () => {
		for (let i = 1; i <= FORMS_PER_USER + 5; i++) {
			await inSaveOrder(`flood:f${i}`, 1, async () => {});
		}
		const before = savedOrderCounts();
		await inSaveOrder('flood:another', 1, async () => {});
		expect(savedOrderCounts().forms).toBe(before.forms);
		// The oldest form was forgotten, so its number starts over; the newest
		// still refuses an old one.
		expect(await inSaveOrder('flood:f1', 1, async () => 'again')).toBe('again');
		expect(await inSaveOrder(`flood:f${FORMS_PER_USER + 5}`, 1, async () => 'x')).toBeNull();
	});

	it('keeps at most a set number of users', async () => {
		for (let i = 0; i <= USERS_KEPT; i++) await inSaveOrder(`user${i}:f`, 1, async () => {});
		expect(savedOrderCounts().users).toBe(USERS_KEPT);
	});

	it('keeps forms apart, and forgets a form after a while', async () => {
		expect(await inSaveOrder('u:a', 9, async () => 'a')).toBe('a');
		expect(await inSaveOrder('u:b', 1, async () => 'b')).toBe('b');
		const later = Date.now() + 60 * 60_000;
		expect(await inSaveOrder('u:a', 1, async () => 'again', { now: later })).toBe('again');
	});
});

describe('saveInOrder', () => {
	// A gallery save tells a save that must not go again (older) from one the
	// browser should send again (held too long behind an earlier one).
	it('says why a save did not run', async () => {
		const order = (seq: number) => ({ form: 'img', seq, press: false });
		expect(await saveInOrder('why', order(2), async () => 'new')).toEqual({
			ran: true,
			value: 'new'
		});
		expect(await saveInOrder('why', order(1), async () => 'old')).toEqual({
			ran: false,
			why: 'older'
		});
		let finish!: () => void;
		const slow = saveInOrder('why', order(3), () => new Promise<void>((r) => (finish = r)));
		expect(await saveInOrder('why', order(4), async () => 'held', { waitMs: 5 })).toEqual({
			ran: false,
			why: 'waited'
		});
		finish();
		await slow;
	});
});
