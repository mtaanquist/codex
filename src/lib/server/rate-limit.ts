// A small in-memory fixed-window rate limiter. The hosted service runs as one
// process, so a shared module-level map is enough; counters reset on restart,
// which is fine for abuse-slowing rather than accounting. Keys are chosen by
// the caller, usually the targeted account (email or user id) so the limit is
// meaningful even when every request arrives from the same reverse proxy.

import { createHash } from 'node:crypto';
import { isIPv6 } from 'node:net';

type Window = { count: number; resetAt: number };

const windows = new Map<string, Window>();

// Drop expired entries once the map grows past this, so keys do not accumulate.
const SWEEP_THRESHOLD = 5000;

export type RateLimitResult = { allowed: boolean; remaining: number; retryAfterSeconds: number };

export function rateLimit(
	name: string,
	limit: number,
	windowMs: number,
	now: number = Date.now()
): RateLimitResult {
	// Hashed, so what a visitor typed is not held in memory for the whole window.
	const key = createHash('sha256').update(name).digest('base64');
	if (windows.size > SWEEP_THRESHOLD) {
		for (const [k, w] of windows) if (now >= w.resetAt) windows.delete(k);
	}

	const existing = windows.get(key);
	if (!existing || now >= existing.resetAt) {
		windows.set(key, { count: 1, resetAt: now + windowMs });
		return { allowed: true, remaining: limit - 1, retryAfterSeconds: 0 };
	}
	if (existing.count >= limit) {
		return {
			allowed: false,
			remaining: 0,
			retryAfterSeconds: Math.ceil((existing.resetAt - now) / 1000)
		};
	}
	existing.count++;
	return { allowed: true, remaining: limit - existing.count, retryAfterSeconds: 0 };
}

// The part of a client address that names one visitor, for keys by address. An
// IPv6 connection usually owns a whole /64, so a full address would give it a
// fresh budget per request; IPv4, also written as ::ffff:1.2.3.4 or by a NAT64
// gateway as 64:ff9b::1.2.3.4, stays whole.
export function addressKey(ip: string): string {
	const [address] = ip.split('%');
	if (!isIPv6(address)) return ip;
	// The URL parser writes every spelling of an address the same way.
	const host = new URL(`http://[${address}]`).hostname.slice(1, -1);
	if (/^(::ffff|64:ff9b:):/.test(host)) return host;
	const [head, tail] = host.split('::');
	const groups = head ? head.split(':') : [];
	const after = tail ? tail.split(':').length : 0;
	while (tail !== undefined && groups.length + after < 8) groups.push('0');
	return `${groups.slice(0, 4).join(':')}::/64`;
}

// A sliding-window limiter: never more than `limit` calls in any `windowMs` (the fixed
// window above allows twice that across a boundary). One timestamp per allowed call, so
// for limits in the hundreds; refused calls are not counted, and stamps from a clock
// that ran backwards are dropped.
const logs = new Map<string, number[]>();

export function slidingRateLimit(
	key: string,
	limit: number,
	windowMs: number,
	now: number = performance.now()
): RateLimitResult {
	if (logs.size > SWEEP_THRESHOLD) {
		for (const [k, times] of logs) {
			if (now - times[times.length - 1] >= windowMs) logs.delete(k);
		}
	}
	const times = logs.get(key) ?? [];
	while (times.length > 0 && times[times.length - 1] > now) times.pop();
	let stale = 0;
	while (stale < times.length && now - times[stale] >= windowMs) stale++;
	if (stale > 0) times.splice(0, stale);
	if (times.length >= limit) {
		return {
			allowed: false,
			remaining: 0,
			retryAfterSeconds: Math.max(1, Math.ceil((times[0] + windowMs - now) / 1000))
		};
	}
	times.push(now);
	logs.set(key, times);
	return { allowed: true, remaining: limit - times.length, retryAfterSeconds: 0 };
}

// Takes back a call slidingRateLimit let through at `at`, for a call that was
// then turned away before it did anything (a later limit, a full queue).
export function refundSlidingRateLimit(key: string, at: number): void {
	const times = logs.get(key);
	const index = times ? times.lastIndexOf(at) : -1;
	if (index < 0) return;
	times!.splice(index, 1);
	if (times!.length === 0) logs.delete(key);
}

// Per-user write budgets, keyed by user id. Autosave is debounced on the
// client, so even heavy multi-editor writing stays well under WRITE_PER_MINUTE;
// the cap only slows a client hammering the write endpoints in a loop. Uploads
// are far heavier per request, so they get their own tighter bucket. These run
// in one process today (see the single-replica note in docs/SELF-HOSTING.md);
// a shared store is the prerequisite for multiple app replicas.
const WRITE_PER_MINUTE = 600;
const UPLOAD_PER_MINUTE = 60;
// The writer pays their own provider, so this is not a cost cap; it bounds how
// many long-lived Assistant streams one account can open on the single process.
const ASSISTANT_PER_MINUTE = 60;
// Lookups that call no model (the context picker's search), one per keystroke
// at worst, so they get their own bucket rather than eat the chat's.
const LOOKUP_PER_MINUTE = 300;

// Where the writer is in a story (open scene and caret), sent in the
// background at most every few seconds per tab; a bucket of its own so it
// never eats the autosave budget.
const PLACE_PER_MINUTE = 120;
export function placeLimit(userId: string, now: number = Date.now()): RateLimitResult {
	return rateLimit(`place:${userId}`, PLACE_PER_MINUTE, 60 * 1000, now);
}

// The autosave budget: scene, entity, and note saves all draw on it per user.
export function writeLimit(userId: string, now: number = Date.now()): RateLimitResult {
	return rateLimit(`write:${userId}`, WRITE_PER_MINUTE, 60 * 1000, now);
}

// The upload budget: image paste, drop, and cover uploads per user.
export function uploadLimit(userId: string, now: number = Date.now()): RateLimitResult {
	return rateLimit(`upload:${userId}`, UPLOAD_PER_MINUTE, 60 * 1000, now);
}

// The Assistant budget: chat and other generation turns per user.
export function assistantLimit(userId: string, now: number = Date.now()): RateLimitResult {
	return rateLimit(`assistant:${userId}`, ASSISTANT_PER_MINUTE, 60 * 1000, now);
}

// The lookup budget: the Assistant's searches that call no model, per user.
export function lookupLimit(userId: string, now: number = Date.now()): RateLimitResult {
	return rateLimit(`lookup:${userId}`, LOOKUP_PER_MINUTE, 60 * 1000, now);
}

// The consent budget: opening or answering an outside app's request for access,
// per user. Each one can have the server fetch and store the app's document.
const CONSENT_PER_MINUTE = 30;
export function consentLimit(userId: string, now: number = Date.now()): RateLimitResult {
	return rateLimit(`consent:${userId}`, CONSENT_PER_MINUTE, 60 * 1000, now);
}

// The export budget: requesting an account, story, or universe export per user.
// Each request enqueues a heavy worker build, but the worker processes them one
// at a time and prunes to a handful of stored files, so this only needs to stop
// a runaway loop, not ration ordinary use (a writer may export several stories
// at once).
const EXPORT_PER_HOUR = 60;
export function exportLimit(userId: string, now: number = Date.now()): RateLimitResult {
	return rateLimit(`export:${userId}`, EXPORT_PER_HOUR, 3600 * 1000, now);
}

// The import budget: previewing or importing a story file per user. A preview
// and its import count once each. Reading a Word or EPUB file holds a worker
// thread for up to half a minute, and the server runs only a couple at once
// (parseDocumentInWorker), so this keeps one account from holding them all in
// a loop while leaving room to import a shelf of stories in an afternoon.
const IMPORT_PER_HOUR = 60;
export function importLimit(userId: string, now: number = Date.now()): RateLimitResult {
	return rateLimit(`import:${userId}`, IMPORT_PER_HOUR, 3600 * 1000, now);
}

// The changes feed budget: offline-copy pages per user (GET /api/sync/changes).
// One tab syncs at a time, every few minutes; a first fill asks for page after
// page, and a refused one goes on from its cursor at the next sync.
const SYNC_PER_MINUTE = 120;
export function syncLimit(userId: string, now: number = Date.now()): RateLimitResult {
	return rateLimit(`sync:${userId}`, SYNC_PER_MINUTE, 60 * 1000, now);
}

// Clears all counters. For tests; not used by the app.
export function resetRateLimits(): void {
	windows.clear();
	logs.clear();
}

// How many keys the sliding limiter holds. For tests; not used by the app.
export function slidingRateLimitKeys(): number {
	return logs.size;
}
