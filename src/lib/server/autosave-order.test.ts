import { describe, it, expect } from 'vitest';
import { inSaveOrder, readSaveOrder } from './autosave-order';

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
		expect(await readSaveOrder(request)).toEqual({ form: 'k3x9', seq: 12 });
		expect((await request.formData()).get('model')).toBe('a');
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

	it('keeps forms apart, and forgets a form after a while', async () => {
		expect(await inSaveOrder('u:a', 9, async () => 'a')).toBe('a');
		expect(await inSaveOrder('u:b', 1, async () => 'b')).toBe('b');
		const later = Date.now() + 60 * 60_000;
		expect(await inSaveOrder('u:a', 1, async () => 'again', later)).toBe('again');
	});
});
