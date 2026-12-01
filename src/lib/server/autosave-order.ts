import { SAVE_ORDER_FIELD } from '#lib/autosave-order';

// The browser sends one save of a form at a time, but gives up on one that
// has not answered in time and sends the next (#1937). The one given up on
// may still arrive, or still be running, and would then store the older text
// last (#1946). So a save waits for an earlier save of its form that is still
// running, and a save older than one already seen is refused. This holds
// within one server process.
//
// A press (Test connection) saves the form, then waits on a model, which can
// take minutes. It waits for the saves before it, but the saves after it do
// not wait for it: the browser sends them only once it has answered or been
// given up on, long after its own save ran (#1957).
type FormSaves = { last: number; running: Promise<unknown> };
type UserForms = { seen: number; forms: Map<string, FormSaves> };
// Both maps are kept in the order they were last used, oldest first, so the
// old entries are dropped from the front.
const users = new Map<string, UserForms>();
// Far past the browser's own time limits.
const FORGET_AFTER_MS = 15 * 60_000;
// Bounds on what one user, and everyone together, can make the server keep
// (#1959). A page load has a few forms; dropping an old one only loses the
// order of a page the writer has long left. A form dropped while its save
// still runs would let its next save run beside it, but that takes
// FORMS_PER_USER newer forms of the same user within one save.
export const FORMS_PER_USER = 50;
export const USERS_KEPT = 10_000;
// How long a save waits for an earlier one before it is refused. Below the
// browser's limit for a save (SAVE_TIME_LIMIT_MS), so the browser hears that
// it was not saved, rather than giving up and having it land later.
export const WAIT_LIMIT_MS = 25_000;

export type SaveOrder = { form: string; seq: number; press: boolean };

// The order field of an enhanced form action's post, if it has one.
export async function readSaveOrder(request: Request): Promise<SaveOrder | null> {
	if (request.method !== 'POST' || !request.headers.has('x-sveltekit-action')) return null;
	const type = request.headers.get('content-type') ?? '';
	if (!type.startsWith('application/x-www-form-urlencoded')) return null;
	let body: string;
	try {
		body = await request.clone().text();
	} catch {
		// A body over BODY_SIZE_LIMIT: kit refuses it with its own answer.
		return null;
	}
	const value = new URLSearchParams(body).get(SAVE_ORDER_FIELD);
	const match = value?.match(/^([\w-]{1,64})\.(\d{1,15})(\.press)?$/);
	return match ? { form: match[1], seq: Number(match[2]), press: !!match[3] } : null;
}

// Runs a save after any earlier one of the same form, or returns null without
// running it: when a later save of the form has already been seen, when the
// earlier one is still running after WAIT_LIMIT_MS, or when the browser has
// gone (signal) by the time its turn comes.
export async function inSaveOrder<T>(
	user: string,
	{ form, seq, press }: SaveOrder,
	run: () => Promise<T>,
	{
		signal,
		now = Date.now(),
		waitMs = WAIT_LIMIT_MS
	}: { signal?: AbortSignal; now?: number; waitMs?: number } = {}
): Promise<T | null> {
	for (const [other, entry] of users) {
		if (now - entry.seen <= FORGET_AFTER_MS) break;
		users.delete(other);
	}
	const entry = users.get(user) ?? { seen: now, forms: new Map<string, FormSaves>() };
	const saves = entry.forms.get(form) ?? { last: -1, running: Promise.resolve() };
	if (seq <= saves.last) return null;
	saves.last = seq;
	entry.seen = now;
	users.delete(user);
	users.set(user, entry);
	entry.forms.delete(form);
	entry.forms.set(form, saves);
	if (entry.forms.size > FORMS_PER_USER) entry.forms.delete(entry.forms.keys().next().value!);
	if (users.size > USERS_KEPT) users.delete(users.keys().next().value!);

	const earlier = saves.running;
	const turn = waitFor(earlier, waitMs, signal).then((ready) => (ready ? run() : null));
	// A later save waits for this one too, and for the earlier one if this one
	// stopped waiting for it.
	if (!press) saves.running = Promise.allSettled([earlier, turn]);
	return turn;
}

// Whether the earlier save settled within the wait while the browser still
// wants the answer.
function waitFor(earlier: Promise<unknown>, ms: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const done = (settled: boolean) => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', gone);
			resolve(settled && !signal?.aborted);
		};
		const gone = () => done(false);
		const timer = setTimeout(() => done(false), ms);
		signal?.addEventListener('abort', gone, { once: true });
		earlier.then(
			() => done(true),
			() => done(true)
		);
	});
}

// For tests: how many users and forms are kept.
export function savedOrderCounts(): { users: number; forms: number } {
	let forms = 0;
	for (const entry of users.values()) forms += entry.forms.size;
	return { users: users.size, forms };
}
