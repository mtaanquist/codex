import { error } from '@sveltejs/kit';
import { parseSaveOrder, savedLanded, type LandedSave } from '#lib/save-order';

// The answer to a device copy of a note or entry asking whether its save
// (source, seq) of the fields it hashes as sent landed, its page having closed
// before the answer (see savedLanded). saves: the item's record, undefined
// when it is not the writer's or is gone.
export function landedAnswer(url: URL, saves: LandedSave[] | undefined): Response {
	const order = parseSaveOrder({
		source: url.searchParams.get('source'),
		seq: Number(url.searchParams.get('seq'))
	});
	const sent = url.searchParams.get('sent');
	if (!order || order === 'invalid' || sent === null)
		error(400, 'source, seq and sent must name a save');
	if (!saves) error(404, 'Not found');
	return Response.json(
		{ landed: savedLanded(saves, order, sent) },
		{ headers: { 'cache-control': 'no-store' } }
	);
}
