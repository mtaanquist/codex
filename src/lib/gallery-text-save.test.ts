import { describe, expect, it } from 'vitest';
import { UnretryableSaveError } from '#lib/autosave';
import { createGalleryTextSave, type GalleryText } from './gallery-text-save';

type Call = { url: string; init: RequestInit; answer: (status: number) => void };

function setup(texts: Record<string, GalleryText>) {
	const calls: Call[] = [];
	const fetch = ((url: string, init: RequestInit) =>
		new Promise<Response>((resolve) => {
			calls.push({ url, init, answer: (status) => resolve(new Response(null, { status })) });
		})) as unknown as typeof globalThis.fetch;
	const saver = createGalleryTextSave({
		url: (id) => `/g/${id}`,
		current: (id) => texts[id],
		fetch
	});
	return { saver, calls };
}

const text = (caption: string): GalleryText => ({ caption, descriptionMd: '' });

describe('gallery text save', () => {
	// On page hide only requests started before the page went away go out, so
	// the keepalive save must not wait on one image before sending the next.
	it('starts every image in the same tick', () => {
		const { saver, calls } = setup({ a: text('A'), b: text('B'), c: text('C') });
		for (const id of ['a', 'b', 'c']) saver.mark(id);
		void saver.save({ keepalive: true });
		expect(calls.map((call) => call.url)).toEqual(['/g/a', '/g/b', '/g/c']);
		expect(calls.every((call) => call.init.keepalive)).toBe(true);
	});

	it('gives a save a time limit, but not one that must outlive the page', () => {
		const { saver, calls } = setup({ a: text('A') });
		saver.mark('a');
		void saver.save({ keepalive: false });
		void saver.save({ keepalive: true });
		expect(calls.map((call) => !!call.init.signal)).toEqual([true, false]);
	});

	// A regular save still on its way dies with the page.
	it('resends the images of a save still in flight on page hide', async () => {
		const { saver, calls } = setup({ a: text('A'), b: text('B') });
		saver.mark('a');
		const regular = saver.save({ keepalive: false });
		saver.mark('b');
		const hidden = saver.save({ keepalive: true });
		expect(calls.map((call) => `${call.url} ${!!call.init.keepalive}`).sort()).toEqual([
			'/g/a false',
			'/g/a true',
			'/g/b true'
		]);
		for (const call of calls) call.answer(200);
		await Promise.all([regular, hidden]);
		expect(saver.waiting()).toBe(false);
	});

	// The server refuses whichever of an image's saves is older when it
	// arrives second, so the resend must be numbered after the save it repeats.
	it('numbers the page-hide resend after the save still in flight', () => {
		const { saver, calls } = setup({ a: text('A') });
		saver.mark('a');
		void saver.save({ keepalive: false });
		void saver.save({ keepalive: true });
		const orders = calls.map((call) => JSON.parse(String(call.init.body)).order);
		expect(orders[0].source).toBe(orders[1].source);
		expect(orders[1].seq).toBeGreaterThan(orders[0].seq);
	});

	it('lets a later save of an image cover an older one that was refused', async () => {
		const { saver, calls } = setup({ a: text('A') });
		saver.mark('a');
		const regular = saver.save({ keepalive: false });
		const hidden = saver.save({ keepalive: true });
		calls[0].answer(409);
		calls[1].answer(200);
		await Promise.all([regular, hidden]);
		expect(saver.waiting()).toBe(false);
	});

	// The server answers 503 for a save it held too long behind an earlier one.
	it('retries a save the server held too long', async () => {
		const { saver, calls } = setup({ a: text('A') });
		saver.mark('a');
		const saving = saver.save({ keepalive: false });
		calls[0].answer(503);
		const err = await saving.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(UnretryableSaveError);
		expect(saver.waiting()).toBe(true);
	});

	it('keeps an image owed until its save succeeds', async () => {
		const { saver, calls } = setup({ a: text('A'), b: text('B') });
		saver.mark('a');
		saver.mark('b');
		const saving = saver.save({ keepalive: false });
		expect(saver.waiting()).toBe(false);
		calls[0].answer(200);
		calls[1].answer(503);
		await expect(saving).rejects.toThrow('503');
		expect(saver.waiting()).toBe(true);
		const again = saver.save({ keepalive: false });
		expect(calls.slice(2).map((call) => call.url)).toEqual(['/g/b']);
		calls[2].answer(200);
		await again;
		expect(saver.waiting()).toBe(false);
	});

	it('resends an image whose page-hide save failed', async () => {
		const { saver, calls } = setup({ a: text('A') });
		saver.mark('a');
		const hidden = saver.save({ keepalive: true });
		calls[0].answer(500);
		await expect(hidden).rejects.toThrow();
		expect(saver.waiting()).toBe(true);
	});

	it('marks a refusal that would fail again as not worth retrying', async () => {
		const { saver, calls } = setup({ a: text('A') });
		saver.mark('a');
		const saving = saver.save({ keepalive: false });
		calls[0].answer(413);
		await expect(saving).rejects.toBeInstanceOf(UnretryableSaveError);
	});

	it('drops an image removed while its save failed', async () => {
		const texts: Record<string, GalleryText> = { a: text('A') };
		const { saver, calls } = setup(texts);
		saver.mark('a');
		const saving = saver.save({ keepalive: false });
		delete texts.a;
		calls[0].answer(500);
		await saving;
		expect(saver.waiting()).toBe(false);
	});

	it('does not fail a save whose only failure was an image removed meanwhile', async () => {
		const texts: Record<string, GalleryText> = { a: text('A'), b: text('B') };
		const { saver, calls } = setup(texts);
		saver.mark('a');
		const saving = saver.save({ keepalive: false });
		saver.mark('b');
		delete texts.a;
		calls[0].answer(500);
		await saving;
		expect(saver.waiting()).toBe(true);
	});

	it('sends past the keepalive size limit as a regular request', () => {
		const long = 'x'.repeat(40 * 1024);
		const { saver, calls } = setup({
			a: { caption: '', descriptionMd: long },
			b: { caption: '', descriptionMd: long }
		});
		saver.mark('a');
		saver.mark('b');
		void saver.save({ keepalive: true });
		expect(calls.map((call) => !!call.init.keepalive)).toEqual([true, false]);
	});
});
