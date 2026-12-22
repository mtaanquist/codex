import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/server/db';
import { applyOps, MAX_OPS, parseOp, type SyncOp } from '#lib/server/sync-ops';
import { readJson } from '#lib/server/validation';
import { rateLimitWrites } from '#lib/server/write-guard';
import { outdatedApp } from '#lib/server/outdated-app';

// The changes a device queued offline, applied in order, each at most once.
export const POST: RequestHandler = async ({ request, locals }) => {
	const payload = await readJson<{ ops?: unknown; account?: unknown }>(request);
	// Queued by another account than the one signed in now: the device keeps them.
	// First, so a sign-out's check (sessionFor) learns it from any page.
	if (payload.account !== undefined && payload.account !== locals.user!.id) {
		return Response.json({ wrongAccount: true }, { status: 409 });
	}
	const outdated = outdatedApp(request);
	if (outdated) return outdated;
	rateLimitWrites(locals.user!.id);
	if (!Array.isArray(payload.ops) || payload.ops.length > MAX_OPS) {
		error(400, `ops must be a list of at most ${MAX_OPS} changes`);
	}
	const ops = payload.ops.map(parseOp);
	const bad = ops.findIndex((op) => op === null);
	if (bad >= 0) error(400, `ops[${bad}] is not a change this server knows`);
	// The session too, so a sign-out's check knows the page's may be an older one (sessionFor).
	return Response.json({
		...(await applyOps(db, locals.user!, ops as SyncOp[])),
		session: locals.session?.id
	});
};
