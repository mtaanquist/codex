import { SAVE_ORDER_FIELD } from '#lib/autosave-order';

// The browser sends one save of a form at a time, but gives up on one that
// has not answered in time and sends the next (#1937). The one given up on
// may still arrive, or still be running, and would then store the older text
// last (#1946). So a save waits for an earlier save of its form that is still
// running, and a save older than one already seen is refused. This holds
// within one server process.
type FormSaves = { last: number; running: Promise<unknown>; seen: number };
const forms = new Map<string, FormSaves>();
// Far past the browser's own time limits.
const FORGET_AFTER_MS = 15 * 60_000;

export type SaveOrder = { form: string; seq: number };

// The order field of an enhanced form action's post, if it has one.
export async function readSaveOrder(request: Request): Promise<SaveOrder | null> {
	if (request.method !== 'POST' || !request.headers.has('x-sveltekit-action')) return null;
	const type = request.headers.get('content-type') ?? '';
	if (!type.startsWith('application/x-www-form-urlencoded')) return null;
	const value = new URLSearchParams(await request.clone().text()).get(SAVE_ORDER_FIELD);
	const match = value?.match(/^([\w-]{1,64})\.(\d{1,15})$/);
	return match ? { form: match[1], seq: Number(match[2]) } : null;
}

// Runs a save after any earlier one of the same form, or returns null without
// running it when a later save of the form has already been seen.
export async function inSaveOrder<T>(
	key: string,
	seq: number,
	run: () => Promise<T>,
	now = Date.now()
): Promise<T | null> {
	for (const [other, saves] of forms) {
		if (now - saves.seen > FORGET_AFTER_MS) forms.delete(other);
	}
	let saves = forms.get(key);
	if (saves && seq <= saves.last) return null;
	if (!saves) forms.set(key, (saves = { last: seq, running: Promise.resolve(), seen: now }));
	saves.last = seq;
	saves.seen = now;
	const result = saves.running.then(run);
	saves.running = result.catch(() => {});
	return result;
}
