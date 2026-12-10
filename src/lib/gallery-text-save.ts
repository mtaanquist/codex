import { keepaliveFits, saveFailure, UnretryableSaveError } from '#lib/autosave';
import { newSaveSource } from '#lib/save-order';

// The save behind a gallery's captions and descriptions, for the shared
// autosave queue: one PATCH per image changed since the last save. An image
// stays owed until its PATCH succeeds. The page-hide save also sends the
// images whose regular save is still on its way, since that request dies with
// the page, and it starts every PATCH at once: the browser lets only what was
// sent before the page went away finish. Each PATCH carries this saver's
// name and a number that grows with every request, so the server keeps an
// image's saves in order when the page-hide resend and the regular save
// arrive the other way round.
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
	const source = newSaveSource();
	let seq = 0;
	// The number of the newest request sent for each image. An older request
	// that fails (refused as older, or cut off with the page) is covered by it.
	const newest = new Map<string, number>();

	return {
		mark(id) {
			edited.add(id);
		},
		forget(id) {
			edited.delete(id);
			sending.delete(id);
			newest.delete(id);
		},
		waiting() {
			return edited.size > 0;
		},
		async save({ keepalive }) {
			// An image whose save is out goes again: the page going away may cut
			// that request off. The server refuses whichever of the two is older
			// if it arrives second.
			const ids = keepalive ? new Set([...edited, ...sending.keys()]) : new Set(edited);
			edited.clear();
			const requests: { id: string; seq: number; answer: Promise<Response> }[] = [];
			for (const id of ids) {
				const text = options.current(id);
				if (!text) continue;
				seq += 1;
				const body = JSON.stringify({
					caption: text.caption,
					description: text.descriptionMd,
					order: { source, seq }
				});
				const fits = keepalive && keepaliveFits(body);
				sending.set(id, (sending.get(id) ?? 0) + 1);
				const answer = send(options.url(id), {
					method: 'PATCH',
					headers: { 'content-type': 'application/json' },
					keepalive: fits,
					body
				});
				newest.set(id, seq);
				requests.push({ id, seq, answer });
			}
			const failures: unknown[] = [];
			let owed = false;
			await Promise.all(
				requests.map(async ({ id, seq: sent, answer }) => {
					try {
						const response = await answer;
						if (!response.ok) throw saveFailure(response.status);
					} catch (err) {
						if ((newest.get(id) ?? 0) > sent) return;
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
