import { keepaliveFits, saveFailure, UnretryableSaveError } from '#lib/autosave';

// The save behind a gallery's captions and descriptions, for the shared
// autosave queue: one PATCH per image changed since the last save. An image
// stays owed until its PATCH succeeds. The page-hide save also sends the
// images whose regular save is still on its way, since that request dies with
// the page, and it starts every PATCH at once: the browser lets only what was
// sent before the page went away finish.
export type GalleryText = { caption: string; descriptionMd: string };

export type GalleryTextSave = {
	// The image's text changed.
	mark: (id: string) => void;
	// The image is gone; nothing of it is left to save.
	forget: (id: string) => void;
	// Whether any image's change is still waiting to be sent.
	waiting: () => boolean;
	save: (opts: { keepalive: boolean }) => Promise<void>;
};

export function createGalleryTextSave(options: {
	url: (id: string) => string;
	// The image's text now, or undefined once it is removed.
	current: (id: string) => GalleryText | undefined;
	fetch?: typeof fetch;
}): GalleryTextSave {
	const send = options.fetch ?? ((input, init) => fetch(input, init));
	// Changed and not sent yet.
	const edited = new Set<string>();
	// Sent and not answered yet, with how many requests for each are out.
	const sending = new Map<string, number>();

	return {
		mark(id) {
			edited.add(id);
		},
		forget(id) {
			edited.delete(id);
			sending.delete(id);
		},
		waiting() {
			return edited.size > 0;
		},
		async save({ keepalive }) {
			// An image whose save is out goes again: the page going away may cut
			// that request off. If its text changed since, the two requests can
			// still land in either order, and the older text may stay.
			const ids = keepalive ? new Set([...edited, ...sending.keys()]) : new Set(edited);
			edited.clear();
			const requests: { id: string; answer: Promise<Response> }[] = [];
			for (const id of ids) {
				const text = options.current(id);
				if (!text) continue;
				const body = JSON.stringify({ caption: text.caption, description: text.descriptionMd });
				const fits = keepalive && keepaliveFits(body);
				sending.set(id, (sending.get(id) ?? 0) + 1);
				const answer = send(options.url(id), {
					method: 'PATCH',
					headers: { 'content-type': 'application/json' },
					keepalive: fits,
					body
				});
				requests.push({ id, answer });
			}
			const failures: unknown[] = [];
			let owed = false;
			await Promise.all(
				requests.map(async ({ id, answer }) => {
					try {
						const response = await answer;
						if (!response.ok) throw saveFailure(response.status);
					} catch (err) {
						failures.push(err);
						// Owed again, unless the image was removed meanwhile.
						if (options.current(id)) {
							edited.add(id);
							owed = true;
						}
					} finally {
						const left = (sending.get(id) ?? 1) - 1;
						if (left > 0) sending.set(id, left);
						else sending.delete(id);
					}
				})
			);
			if (!owed) return;
			// Retry later unless every failure would only fail the same way again.
			throw failures.find((err) => !(err instanceof UnretryableSaveError)) ?? failures[0];
		}
	};
}
