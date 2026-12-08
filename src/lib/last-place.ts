// Tells the server where the writer is in a story (the open scene and the
// caret offset), so the story reopens there next time. Best-effort: a lost
// update only means the story reopens a little behind.

export const PLACE_DELAY_MS = 3000;

type Place = { sceneId: string; offset: number | null };

export function createPlaceTracker(
	storyId: string,
	send: (url: string, init: RequestInit) => Promise<unknown> = fetch
) {
	const url = `/api/stories/${storyId}/last-place`;
	let pending: Place | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;
	// One request at a time, in order: a scene switch must not land before the
	// last caret position of the scene it left.
	let chain: Promise<unknown> = Promise.resolve();
	let inFlight = 0;

	const request = (place: Place) =>
		send(url, {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(place),
			// Lets the last update finish when the page is closing.
			keepalive: true
		});

	function post(place: Place) {
		inFlight++;
		chain = chain
			.then(() => request(place))
			.catch(() => {})
			.finally(() => inFlight--);
	}

	function flush() {
		if (timer) clearTimeout(timer);
		timer = null;
		if (pending) post(pending);
		pending = null;
	}

	return {
		// A scene was opened: record it now. The offset is not known yet, so
		// the server keeps the stored one if it is the same scene.
		opened(sceneId: string) {
			flush();
			post({ sceneId, offset: null });
		},
		// The caret moved: record it once it has been still for a moment.
		moved(sceneId: string, offset: number) {
			if (pending && pending.sceneId !== sceneId) flush();
			pending = { sceneId, offset };
			if (timer) clearTimeout(timer);
			timer = setTimeout(flush, PLACE_DELAY_MS);
		},
		// Leaving the scene: send what is waiting at once.
		flush,
		// The page is closing: with nothing in flight, send what is waiting at
		// once, since a queued request may never start in a page that is gone.
		// Behind a request still in flight it stays queued: sent out of order
		// it could land first and be overwritten by the older place.
		leave() {
			if (inFlight > 0) return flush();
			if (timer) clearTimeout(timer);
			timer = null;
			if (pending) request(pending).catch(() => {});
			pending = null;
		},
		// For tests: resolves once every request so far has finished.
		settled: () => chain
	};
}
