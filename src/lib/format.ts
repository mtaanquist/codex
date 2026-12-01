// Shared display formatting for dates and API errors, so each component does
// not re-implement its own variant.

// Every date and number shown in the UI uses this locale, passed explicitly so
// server-rendered and browser-rendered output match. Lint bans toLocale* and
// Intl formatters outside this file.
export const DISPLAY_LOCALE = 'en-GB';

// The date helpers take the author's timezone (page.data.timeZone, from the
// root layout) so server-rendered and browser-rendered times match. Left out,
// they use the runtime's own zone.

/** "11 Jun 2026, 09:41": timestamps on cards, lists, and settings rows. */
export function formatDateTime(date: Date | string, timeZone?: string): string {
	return new Date(date).toLocaleString(DISPLAY_LOCALE, {
		dateStyle: 'medium',
		timeStyle: 'short',
		timeZone
	});
}

/** "11 Jun 2026": date-only rows (admin lists). */
export function formatDate(date: Date | string, timeZone?: string): string {
	return new Date(date).toLocaleDateString(DISPLAY_LOCALE, {
		year: 'numeric',
		month: 'short',
		day: 'numeric',
		timeZone
	});
}

/** "11 June 2026": publication dates on the public shelf and book pages. */
export function formatLongDate(date: Date | string, timeZone?: string): string {
	return new Date(date).toLocaleDateString(DISPLAY_LOCALE, {
		day: 'numeric',
		month: 'long',
		year: 'numeric',
		timeZone
	});
}

/** "just now", "5m", "3h", "2d", then the date: compact recency badges.
 * Components pass `now()` from `#lib/now.svelte` so the text keeps ticking. */
export function relativeShort(
	date: Date | string,
	timeZone?: string,
	nowMs: number = Date.now()
): string {
	const then = new Date(date);
	const minutes = Math.floor((nowMs - then.getTime()) / 60_000);
	if (minutes < 1) return 'just now';
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h`;
	const days = Math.floor(hours / 24);
	if (days < 7) return `${days}d`;
	return formatDate(then, timeZone);
}

/** "09:41": time of day for rows already grouped under a date. */
export function formatTime(date: Date | string, timeZone?: string): string {
	return new Date(date).toLocaleTimeString(DISPLAY_LOCALE, {
		hour: '2-digit',
		minute: '2-digit',
		timeZone
	});
}

/** "2026-06-11": the calendar day an instant falls on, for grouping by day. */
export function dayKey(date: Date | string, timeZone?: string): string {
	const parts = new Intl.DateTimeFormat(DISPLAY_LOCALE, {
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		timeZone
	}).formatToParts(new Date(date));
	const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
	return `${part('year')}-${part('month')}-${part('day')}`;
}

/** "W" for a "YYYY-MM-DD" calendar day: single-letter weekday strips. */
export function narrowWeekday(day: string): string {
	return new Date(`${day}T00:00:00Z`).toLocaleDateString(DISPLAY_LOCALE, {
		weekday: 'narrow',
		timeZone: 'UTC'
	});
}

/** "" for exactly one, "s" otherwise: `${n} scene${pluralSuffix(n)}`. */
export function pluralSuffix(n: number): string {
	return n === 1 ? '' : 's';
}

/** "a", "a and b", "a, b, and c". Commas also when an item has an "and" of
 * its own, so "x and y, and z" cannot read as three items or two. */
export function listPhrase(items: string[]): string {
	if (items.length < 2) return items.join('');
	if (items.length === 2 && !items.some((item) => item.includes(' and '))) {
		return items.join(' and ');
	}
	return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

/** "1,234": grouped integers for counts shown in the UI. */
export function formatNumber(n: number): string {
	return n.toLocaleString(DISPLAY_LOCALE);
}

/**
 * "about $1.20", or "about $1.20 (estimated)" when the figure includes counts
 * the endpoint did not report. An estimate is not a bound: it can sit above or
 * below what was billed.
 */
export function spentPhrase(usd: number, estimated?: boolean, digits = 2): string {
	return `about $${usd.toFixed(digits)}${estimated ? ' (estimated)' : ''}`;
}

/**
 * Why a background job stopped at the spend cap, and what it had spent. A job
 * stops before a request that could pass the cap, so what it spent can be
 * under the cap.
 */
export function capStopPhrase(usd: number, estimated?: boolean): string {
	return `before the next request could take it past your spend cap, having spent ${spentPhrase(usd, estimated)}`;
}

/**
 * What to do about a job stopped at the spend cap. Running it again only helps
 * when the job got somewhere: one held before it spent anything would stop at
 * the same request, and so would one whose held request alone could cost more
 * than the whole cap (overCap), so the cap has to go up first. again names the
 * rerun ("run the review again").
 */
export function capContinueAdvice(usd: number, again = 'run it again', overCap = false): string {
	return usd > 0 && !overCap
		? `Raise the cap in settings or ${again} to continue.`
		: `Raise the cap in settings, then ${again}.`;
}

/** "950", "1.2k": compact counts for tight rows. Empty for non-positive. */
export function compactCount(n: number): string {
	if (n <= 0) return '';
	return n < 1000 ? String(n) : `${(n / 1000).toFixed(1)}k`;
}

/** "512 bytes", "3.4 MB", "1 GB": a size in binary units, to one decimal. */
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} byte${pluralSuffix(bytes)}`;
	const units = ['KB', 'MB', 'GB', 'TB'];
	let value = bytes / 1024;
	let unit = 0;
	const round = (n: number) => Math.round(n * 10) / 10;
	// Rounded before the unit is picked, so 1023.96 KB reads "1 MB", not "1024 KB".
	while (round(value) >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	const rounded = round(value);
	return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} ${units[unit]}`;
}

/** The message from a failed API response, or the fallback. */
export async function apiErrorMessage(response: Response, fallback: string): Promise<string> {
	const body = (await response.json().catch(() => null)) as { message?: string } | null;
	return body?.message ?? fallback;
}
