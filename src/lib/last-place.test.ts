import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPlaceTracker, PLACE_DELAY_MS } from './last-place';

const bodies = (send: ReturnType<typeof vi.fn>) =>
	send.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));

describe('createPlaceTracker', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('records an opened scene at once, without an offset', async () => {
		const send = vi.fn(async () => new Response(null, { status: 204 }));
		const tracker = createPlaceTracker('story-1', send);
		tracker.opened('a');
		await tracker.settled();
		expect(send).toHaveBeenCalledWith(
			'/api/stories/story-1/last-place',
			expect.objectContaining({ method: 'PUT', keepalive: true })
		);
		expect(bodies(send)).toEqual([{ sceneId: 'a', offset: null }]);
	});

	it('sends only the last caret position once the caret is still', async () => {
		const send = vi.fn(async () => new Response(null, { status: 204 }));
		const tracker = createPlaceTracker('s', send);
		tracker.moved('a', 1);
		tracker.moved('a', 5);
		await vi.advanceTimersByTimeAsync(PLACE_DELAY_MS - 1);
		expect(send).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await tracker.settled();
		expect(bodies(send)).toEqual([{ sceneId: 'a', offset: 5 }]);
	});

	it('sends the waiting position of the scene it left before the scene it opens', async () => {
		// The first request is slow; the second must still go after it.
		let release!: () => void;
		const send = vi
			.fn()
			.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)))
			.mockImplementation(async () => undefined);
		const tracker = createPlaceTracker('s', send);
		tracker.moved('a', 7);
		tracker.opened('b');
		await Promise.resolve();
		expect(send).toHaveBeenCalledTimes(1);
		release();
		await tracker.settled();
		expect(bodies(send)).toEqual([
			{ sceneId: 'a', offset: 7 },
			{ sceneId: 'b', offset: null }
		]);
	});

	it('flush sends at once and leaves nothing waiting', async () => {
		const send = vi.fn(async () => undefined);
		const tracker = createPlaceTracker('s', send);
		tracker.moved('a', 3);
		tracker.flush();
		await tracker.settled();
		await vi.advanceTimersByTimeAsync(PLACE_DELAY_MS * 2);
		expect(bodies(send)).toEqual([{ sceneId: 'a', offset: 3 }]);
	});

	it('leave sends at once when nothing is in flight', async () => {
		const send = vi.fn(async () => undefined);
		const tracker = createPlaceTracker('s', send);
		tracker.moved('a', 9);
		tracker.leave();
		expect(bodies(send)).toEqual([{ sceneId: 'a', offset: 9 }]);
	});

	it('leave keeps the order behind a request in flight', async () => {
		let release!: () => void;
		const send = vi
			.fn()
			.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)))
			.mockImplementation(async () => undefined);
		const tracker = createPlaceTracker('s', send);
		tracker.opened('a');
		await Promise.resolve();
		tracker.moved('b', 9);
		tracker.leave();
		expect(send).toHaveBeenCalledTimes(1);
		release();
		await tracker.settled();
		expect(bodies(send)).toEqual([
			{ sceneId: 'a', offset: null },
			{ sceneId: 'b', offset: 9 }
		]);
	});

	it('keeps going after a failed request', async () => {
		const send = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
		const tracker = createPlaceTracker('s', send);
		tracker.opened('a');
		tracker.opened('b');
		await tracker.settled();
		expect(send).toHaveBeenCalledTimes(2);
	});
});
