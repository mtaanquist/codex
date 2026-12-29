import { error } from '@sveltejs/kit';
import { throwActionError } from '#lib/server/action-result';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { moveNote, openCardNote, readNewNote, saveNote } from '#lib/server/notes';
import { rateLimitWrites } from '#lib/server/write-guard';
import { checkProseLength, readBaseHashes, readJson } from '#lib/server/validation';
import { parseSaveOrder } from '#lib/save-order';
import { landedAnswer } from '#lib/server/landed-saves';
import { outdatedApp } from '#lib/server/outdated-app';
import { noteIsLive } from '#lib/server/universe-scope';
import { notes } from '#lib/server/db/schema';
import { noteFields } from '#lib/record-fields';
import { and, eq } from 'drizzle-orm';
import { isUuid } from '#lib/slug';

// Whether a device copy's save landed (see landedAnswer); with ?open, the
// whole note, for the notes card.
export const GET: RequestHandler = async ({ params, url, locals }) => {
	if (url.searchParams.has('open')) {
		const readAt = new Date().toISOString();
		const note = await openCardNote(db, params.id, locals.user!.id);
		if (!note) error(404, 'That note does not exist.');
		return Response.json({ ...note, readAt }, { headers: { 'cache-control': 'no-store' } });
	}
	const [row] = await db
		.select({ landedSaves: notes.landedSaves, title: notes.title, bodyMd: notes.bodyMd })
		.from(notes)
		.where(and(eq(notes.id, params.id), eq(notes.ownerId, locals.user!.id), noteIsLive()));
	return landedAnswer(url, row?.landedSaves, async () => noteFields(row.title, row.bodyMd));
};

// Debounced autosave target for the note editor.
export const PUT: RequestHandler = async ({ params, request, locals }) => {
	const outdated = outdatedApp(request);
	if (outdated) return outdated;
	const payload = await readJson<{
		title?: unknown;
		bodyMd?: unknown;
		baseHashes?: unknown;
		overwrite?: unknown;
		order?: unknown;
		account?: unknown;
		create?: unknown;
	}>(request);
	// Sent from a device copy of another account than the one signed in now:
	// the device keeps it, rather than reading the 404 as the note gone.
	// A missing or unreadable account counts as none; checked before the rate
	// limit, so another account's replay does not use up this writer's allowance.
	if (typeof payload.account === 'string' && payload.account !== locals.user!.id) {
		return Response.json({ wrongAccount: true }, { status: 409 });
	}
	rateLimitWrites(locals.user!.id);
	if (typeof payload.bodyMd !== 'string') {
		error(400, 'bodyMd must be a string');
	}
	checkProseLength(payload.bodyMd);
	const order = parseSaveOrder(payload.order);
	if (order === 'invalid') error(400, 'order must name the copy saving and number the save');
	const readAt = new Date().toISOString();
	const result = await saveNote(db, params.id, locals.user!.id, {
		title: typeof payload.title === 'string' ? payload.title : null,
		bodyMd: payload.bodyMd,
		baseHashes: readBaseHashes(payload.baseHashes),
		overwrite: payload.overwrite === true,
		order,
		create: readNewNote(payload.create)
	});
	if (!result.ok && 'conflict' in result) {
		// Changed in another tab or device since this editor last saw it; the
		// editor offers the stored version or keeping its own.
		return Response.json({ conflict: true, readAt, ...result.conflict }, { status: 409 });
	}
	if (!result.ok) throwActionError(result);
	return Response.json({
		savedAt: new Date().toISOString(),
		// A later save from the same editor landed first; this one changed nothing.
		...(result.superseded ? { superseded: true } : {})
	});
};

// Changes what the note belongs to: a story, a universe, or neither.
export const PATCH: RequestHandler = async ({ params, request, locals }) => {
	rateLimitWrites(locals.user!.id);
	const { storyId, universeId } = await readJson<{ storyId?: unknown; universeId?: unknown }>(
		request
	);
	const id = (value: unknown) => {
		if (value === null) return null;
		if (typeof value !== 'string' || !isUuid(value))
			error(400, 'storyId and universeId must be ids or null');
		return value;
	};
	const result = await moveNote(db, params.id, locals.user!.id, {
		storyId: id(storyId),
		universeId: id(universeId)
	});
	if (!result.ok) throwActionError(result);
	return Response.json({ ok: true });
};
