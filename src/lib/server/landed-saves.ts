import { error } from '@sveltejs/kit';
import { parseSaveOrder, savedLanded, type LandedSave } from '#lib/save-order';

// The answer to a device copy of a note or entry asking whether its save
// (source, seq) of the fields it hashes as sent landed, its page having closed
// before the answer (see savedLanded). saves: the item's record, undefined
// when it is not the writer's or is gone. current: its fields as its editor
// loads them, sent with a landed answer: the editor takes those back, since
// the page it opened may have read the item before that save committed.
export async function landedAnswer(
	url: URL,
	saves: LandedSave[] | undefined,
	current: () => Promise<unknown>
): Promise<Response> {
	const order = parseSaveOrder({
		source: url.searchParams.get('source'),
		seq: Number(url.searchParams.get('seq'))
	});
	const sent = url.searchParams.get('sent');
	if (!order || order === 'invalid' || sent === null)
		error(400, 'source, seq and sent must name a save');
	if (!saves) error(404, 'Not found');
	const landed = savedLanded(saves, order, sent);
	return Response.json(
		{ landed, ...(landed ? { fields: await current() } : {}) },
		{ headers: { 'cache-control': 'no-store' } }
	);
}
