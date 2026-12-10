import { error } from '@sveltejs/kit';
import { throwActionError } from '#lib/server/action-result';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { saveNote } from '#lib/server/notes';
import { rateLimitWrites } from '#lib/server/write-guard';
import { checkProseLength, readBaseHashes, readJson } from '#lib/server/validation';
import { parseSaveOrder } from '#lib/save-order';

// Debounced autosave target for the note editor.
export const PUT: RequestHandler = async ({ params, request, locals }) => {
	rateLimitWrites(locals.user!.id);
	const payload = await readJson<{
		title?: unknown;
		bodyMd?: unknown;
		baseHashes?: unknown;
		overwrite?: unknown;
		order?: unknown;
	}>(request);
	if (typeof payload.bodyMd !== 'string') {
		error(400, 'bodyMd must be a string');
	}
	checkProseLength(payload.bodyMd);
	const order = parseSaveOrder(payload.order);
	if (order === 'invalid') error(400, 'order must name the copy saving and number the save');
	const result = await saveNote(db, params.id, locals.user!.id, {
		title: typeof payload.title === 'string' ? payload.title : null,
		bodyMd: payload.bodyMd,
		baseHashes: readBaseHashes(payload.baseHashes),
		overwrite: payload.overwrite === true,
		order
	});
	if (!result.ok && 'conflict' in result) {
		// Changed in another tab or device since this editor last saw it; the
		// editor offers the stored version or keeping its own.
		return Response.json({ conflict: true, ...result.conflict }, { status: 409 });
	}
	if (!result.ok) throwActionError(result);
	return Response.json({
		savedAt: new Date().toISOString(),
		// A later save from the same editor landed first; this one changed nothing.
		...(result.superseded ? { superseded: true } : {})
	});
};
