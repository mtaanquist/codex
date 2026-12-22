import { error } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { ownedScene, sceneInTrash } from '#lib/server/scene-access';
import { queueSceneMentions, queueStoryEmbeddings } from '#lib/server/jobs';
import { rateLimitWrites } from '#lib/server/write-guard';
import { outdatedApp } from '#lib/server/outdated-app';
import { checkNoNull, checkProseLength, readBaseHashes, readJson } from '#lib/server/validation';
import { saveSceneBody } from '#lib/server/scene-save';
import { setSceneStatus } from '#lib/server/scene-status';
import { isSceneStatus } from '#lib/scene-status';
import { parseSaveOrder, savedLanded } from '#lib/save-order';
import { storedFingerprint } from '#lib/scene-saver';
import { scenes } from '#lib/server/db/schema';

// The stored text and title, for an editor coming back into view to check
// whether the scene changed elsewhere meanwhile. known: the fingerprint of the
// title and text the editor holds (see watchStoredScene); when they match,
// the answer leaves the text out. source, seq and sent: a device copy's save
// it never heard back from and its text's fingerprint (sentTitle: its
// title's); the answer says whether that save landed (savedLanded).
export const GET: RequestHandler = async ({ params, url, locals, setHeaders }) => {
	// The scene's text: never kept in the browser's cache, which sign-out does not wipe.
	setHeaders({ 'cache-control': 'no-store' });
	const row = await ownedScene(db, locals.user!.id, params.id);
	if (!row) {
		if (await sceneInTrash(db, locals.user!.id, params.id))
			error(410, 'This scene, or its story or universe, is in the trash.');
		error(404, 'Scene not found');
	}
	const sent = url.searchParams.get('sent');
	if (sent !== null) {
		const order = parseSaveOrder({
			source: url.searchParams.get('source'),
			seq: Number(url.searchParams.get('seq'))
		});
		if (!order || order === 'invalid') error(400, 'source and seq must name a save');
		const [{ landedSaves }] = await db
			.select({ landedSaves: scenes.landedSaves })
			.from(scenes)
			.where(eq(scenes.id, row.id));
		const landed = savedLanded(landedSaves, order, sent);
		const sentTitle = url.searchParams.get('sentTitle');
		const titleLanded = sentTitle !== null && savedLanded(landedSaves, order, sentTitle, 'title');
		return Response.json({ bodyMd: row.bodyMd, title: row.title, landed, titleLanded });
	}
	if (url.searchParams.get('known') === storedFingerprint(row.title, row.bodyMd)) {
		return Response.json({ unchanged: true });
	}
	return Response.json({ bodyMd: row.bodyMd, title: row.title });
};

// Debounced autosave target for the scene editor.
export const PUT: RequestHandler = async ({ params, request, locals }) => {
	const outdated = outdatedApp(request);
	if (outdated) return outdated;
	const payload = await readJson<{
		title?: unknown;
		bodyMd?: unknown;
		markers?: unknown;
		baseHashes?: unknown;
		titleHashes?: unknown;
		overwrite?: unknown;
		order?: unknown;
		partial?: unknown;
		account?: unknown;
	}>(request);
	// Sent from a device copy of another account than the one signed in now:
	// the device keeps it, rather than reading the 404 as the scene gone.
	// A missing or unreadable account counts as none; checked before the rate
	// limit, so another account's replay does not use up this writer's allowance.
	if (typeof payload.account === 'string' && payload.account !== locals.user!.id) {
		return Response.json({ wrongAccount: true }, { status: 409 });
	}
	rateLimitWrites(locals.user!.id);
	// A scene in the trash still takes the save: saveSceneBody keeps the text.
	const row =
		(await ownedScene(db, locals.user!.id, params.id)) ??
		(await sceneInTrash(db, locals.user!.id, params.id));
	if (!row) error(404, 'Scene not found');
	if (typeof payload.bodyMd !== 'string') {
		error(400, 'bodyMd must be a string');
	}
	checkProseLength(payload.bodyMd);
	checkNoNull(payload.bodyMd, 'bodyMd');
	if (typeof payload.title === 'string') checkNoNull(payload.title, 'title');
	// The editor maps marker anchors through edits; they ride the autosave.
	// A review save omits markers entirely (the review centre does not load
	// them): when the field is absent, the stored anchors are mapped through
	// the text change rather than wiped with an empty set.
	const anchors =
		payload.markers === undefined
			? null
			: Array.isArray(payload.markers)
				? payload.markers.filter(
						(marker): marker is { id: string; anchorStart: number; anchorEnd: number } =>
							typeof marker === 'object' &&
							marker !== null &&
							typeof (marker as Record<string, unknown>).id === 'string' &&
							typeof (marker as Record<string, unknown>).anchorStart === 'number' &&
							typeof (marker as Record<string, unknown>).anchorEnd === 'number'
					)
				: [];
	const baseHashes = readBaseHashes(payload.baseHashes);
	// Without bases a partial copy would land over the whole merged scene.
	if (payload.partial === true && !baseHashes) error(400, 'a partial save must send baseHashes');
	// A part of the scene does not name it.
	if (payload.partial === true && payload.title !== undefined)
		error(400, 'a partial save sends no title');
	const titleHashes = readBaseHashes(payload.titleHashes, 'titleHashes');
	const order = parseSaveOrder(payload.order);
	if (order === 'invalid') error(400, 'order must name the copy saving and number the save');
	// No title leaves the stored one as it is (the review centre does not edit it).
	const title =
		payload.title === undefined
			? undefined
			: typeof payload.title === 'string' && payload.title.trim() !== ''
				? payload.title.trim()
				: null;

	const result = await saveSceneBody(db, row.id, {
		title,
		bodyMd: payload.bodyMd,
		anchors,
		baseHashes,
		titleHashes,
		overwrite: payload.overwrite === true,
		order,
		partial: payload.partial === true
	});
	if (!result.ok && 'missing' in result) {
		if (result.inTrash)
			error(
				410,
				'This scene, or its story or universe, is in the trash. What was typed is kept in its History.'
			);
		error(404, 'Scene not found');
	}
	if (!result.ok) {
		// The scene changed somewhere else since this editor last saw it. The
		// refused text is kept as a conflict copy (keptId), so a replay with no
		// editor open loses nothing; an editor offers to load that version or
		// keep its own.
		return Response.json(
			{
				conflict: true,
				...result.conflict,
				keptId: result.keptId,
				...(result.setAside ? { setAside: true } : {}),
				...(result.partial ? { partial: true } : {})
			},
			{ status: 409 }
		);
	}
	if (result.bodyChanged) {
		await queueSceneMentions(row.id);
		await queueStoryEmbeddings(row.storyId);
	}

	return Response.json({
		savedAt: new Date().toISOString(),
		wordCount: result.wordCount,
		// A later save from the same editor landed first; this one changed nothing.
		...(result.superseded ? { superseded: true } : {})
	});
};

// Status changes come from the scene board, separate from the autosave: no
// revision, no mention rebuild, just the ladder position.
export const PATCH: RequestHandler = async ({ params, request, locals }) => {
	const outdated = outdatedApp(request);
	if (outdated) return outdated;
	rateLimitWrites(locals.user!.id);
	const payload = await readJson<{ status?: unknown }>(request);
	if (!isSceneStatus(payload.status)) {
		error(400, 'status must be one of outline, draft, revised, final');
	}
	const changed = await setSceneStatus(db, locals.user!.id, params.id, payload.status);
	if (!changed) error(404, 'Scene not found');
	return Response.json({ ok: true });
};
