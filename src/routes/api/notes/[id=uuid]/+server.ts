import { error } from '@sveltejs/kit';
import { throwActionError } from '#lib/server/action-result';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { saveNote } from '#lib/server/notes';
import { rateLimitWrites } from '#lib/server/write-guard';
import { checkProseLength, readBaseHashes, readJson } from '#lib/server/validation';
import { parseSaveOrder } from '#lib/save-order';
import { isUuid } from '#lib/slug';
import { landedAnswer } from '#lib/server/landed-saves';
import { outdatedApp } from '#lib/server/outdated-app';
import { noteIsLive } from '#lib/server/universe-scope';
import { notes } from '#lib/server/db/schema';
import { and, eq } from 'drizzle-orm';

// Whether a device copy's save landed (see landedAnswer).
export const GET: RequestHandler = async ({ params, url, locals }) => {
	const [row] = await db
		.select({ landedSaves: notes.landedSaves })
		.from(notes)
		.where(and(eq(notes.id, params.id), eq(notes.ownerId, locals.user!.id), noteIsLive()));
	return landedAnswer(url, row?.landedSaves);
};

// Debounced autosave target for the note editor.
export const PUT: RequestHandler = async ({ params, request, locals }) => {
	const outdated = outdatedApp(request);
	if (outdated) return outdated;
	rateLimitWrites(locals.user!.id);
	const payload = await readJson<{
		title?: unknown;
		bodyMd?: unknown;
		baseHashes?: unknown;
		overwrite?: unknown;
		order?: unknown;
		account?: unknown;
		alreadyKept?: unknown;
	}>(request);
	// Sent from a device copy of another account than the one signed in now:
	// the device keeps it, rather than reading the 404 as the note gone.
	if (payload.account !== undefined && payload.account !== locals.user!.id) {
		return Response.json({ wrongAccount: true }, { status: 409 });
	}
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
		order,
		alreadyKept:
			typeof payload.alreadyKept === 'string' && isUuid(payload.alreadyKept)
				? payload.alreadyKept
				: null
	});
	if (!result.ok && 'conflict' in result) {
		// Changed in another tab or device since this editor last saw it; the
		// editor offers the stored version or keeping its own.
		return Response.json(
			{ conflict: true, ...result.conflict, keptId: result.keptId },
			{ status: 409 }
		);
	}
	if (!result.ok) throwActionError(result);
	return Response.json({
		savedAt: new Date().toISOString(),
		// A later save from the same editor landed first; this one changed nothing.
		...(result.superseded ? { superseded: true } : {})
	});
};
