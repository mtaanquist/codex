import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { advisoryLock } from '../row-locks.ts';
import { isForeignKeyViolation } from '../db-errors.ts';
import type { Database } from '../auth.ts';
import { connectionProfiles, speechUsage } from '../db/schema.ts';
import { USAGE_PAGE_SIZE, USAGE_TOTALS_DAYS } from '../llm/usage.ts';
import { pageIndex } from '../paging.ts';

// Speech spend: every request to the writer's speech service is a row in
// speech_usage, priced per character at the price the writer entered. The
// spend cap is monthly: what this calendar month's rows cost, in the writer's
// time zone, plus the request about to go out must fit under it. The row is
// written before the request is sent, under a per-account lock, so two tabs
// listening at once take turns and cannot both pass the check for the last of
// the allowance. A row saved while no price was set has no cost and does not
// count toward the cap: pricing it now would charge characters read on another
// (perhaps free) service at this one's price.

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

export function speechCostUsd(characters: number, pricePer1kCharsUsd: number): number {
	return (characters * pricePer1kCharsUsd) / 1000;
}

// Rows from the first instant of this month in the given IANA zone (already
// validated, see requestTimeZone). The zone comes from the browser's cookie,
// so a writer could shift their own month by a few hours either way. That is
// accepted: the cap is a limit the writer sets on their own spending, and the
// zone moves only their own window.
function thisMonth(timeZone: string) {
	return gte(
		speechUsage.createdAt,
		sql`(date_trunc('month', now() at time zone ${timeZone}) at time zone ${timeZone})`
	);
}

async function spentThisMonth(db: Database | Tx, userId: string, timeZone: string) {
	const [row] = await db
		.select({
			costUsd: sql<number>`coalesce(sum(${speechUsage.costUsd}), 0)::float8`,
			characters: sql<number>`coalesce(sum(${speechUsage.characters}), 0)::float8`
		})
		.from(speechUsage)
		.where(and(eq(speechUsage.userId, userId), thisMonth(timeZone)));
	return { costUsd: row?.costUsd ?? 0, characters: row?.characters ?? 0 };
}

// This month's speech spend and characters, for the account page and tests.
export function speechSpendThisMonth(db: Database, userId: string, timeZone: string) {
	return spentThisMonth(db, userId, timeZone);
}

export type SpeechReservationInput = {
	userId: string;
	sceneId: string | null;
	// The Narration profile read with.
	profileId: string | null;
	provider: string;
	model: string;
	voiceId: string;
	characters: number;
	pricePer1kCharsUsd?: number;
	spendCapUsd?: number;
	timeZone: string;
};

export type SpeechReservation =
	| { ok: true; id: string }
	// overCap: this one request alone costs more than the whole cap.
	| { ok: false; reason: 'cap'; spentUsd: number; capUsd: number; overCap: boolean }
	// A cap is set but there is no price, so the cost cannot be held against it.
	| { ok: false; reason: 'no-price'; capUsd: number };

// Holds this request's cost against the month before it is sent. Without a
// price and without a cap the characters are recorded and nothing is checked.
// A cap without a price refuses: a connection or model with no price entered
// must not make the cap stop applying silently.
export async function reserveSpeech(
	db: Database,
	input: SpeechReservationInput
): Promise<SpeechReservation> {
	const price = input.pricePer1kCharsUsd;
	const cap = input.spendCapUsd;
	if (cap !== undefined && price === undefined)
		return { ok: false, reason: 'no-price', capUsd: cap };
	const cost = price === undefined ? null : speechCostUsd(input.characters, price);
	// The profile may be deleted since it was read: the row then names none.
	const hold = (profileId: string | null): Promise<SpeechReservation> =>
		db.transaction(async (tx) => {
			if (cost !== null && cap !== undefined) {
				await advisoryLock(tx, 'speech-spend', input.userId);
				// Read after the lock: under read committed this statement sees every
				// reservation committed by a request that held the lock before.
				const spent = await spentThisMonth(tx, input.userId, input.timeZone);
				if (spent.costUsd + cost > cap + 1e-9) {
					return {
						ok: false,
						reason: 'cap',
						spentUsd: spent.costUsd,
						capUsd: cap,
						overCap: cost > cap + 1e-9
					};
				}
			}
			const [row] = await tx
				.insert(speechUsage)
				.values({
					userId: input.userId,
					sceneId: input.sceneId,
					profileId: profileId
						? sql`(select ${connectionProfiles.id} from ${connectionProfiles} where ${connectionProfiles.id} = ${profileId})`
						: null,
					provider: input.provider,
					model: input.model,
					voiceId: input.voiceId,
					characters: input.characters,
					estimated: true,
					pricePer1kCharsUsd: price ?? null,
					costUsd: cost
				})
				.returning({ id: speechUsage.id });
			return { ok: true as const, id: row.id };
		});
	try {
		return await hold(input.profileId);
	} catch (err) {
		// Deleted between the look-up and the commit: once more, naming none.
		if (input.profileId && isForeignKeyViolation(err)) return hold(null);
		throw err;
	}
}

// The service answered: record what it billed, priced at the price the row
// was reserved at. A count above the reservation can take the month a little
// past the cap; the next request is then refused.
export async function settleSpeech(
	db: Database,
	id: string,
	result: { characters: number; reported: boolean; requestId: string | null }
): Promise<void> {
	await db
		.update(speechUsage)
		.set({
			characters: result.characters,
			estimated: !result.reported,
			costUsd: sql`case when ${speechUsage.pricePer1kCharsUsd} is null then null
				else ${result.characters}::float8 * ${speechUsage.pricePer1kCharsUsd} / 1000 end`,
			requestId: result.requestId
		})
		.where(eq(speechUsage.id, id));
}

// The request was refused or never reached the service, so nothing was billed.
export async function releaseSpeech(db: Database, id: string): Promise<void> {
	await db.delete(speechUsage).where(eq(speechUsage.id, id));
}

export type SpeechUsageSummary = {
	// One page of requests, newest first.
	recent: {
		id: string;
		model: string;
		// The connection read with; null once it is deleted, or from before profiles.
		profileName: string | null;
		characters: number;
		estimated: boolean;
		costUsd: number | null;
		createdAt: Date;
	}[];
	page: number;
	hasMore: boolean;
	// Thirty-day totals, like the Assistant's on the Usage page. unpriced counts
	// the requests read while no price was set.
	totals: {
		requests: number;
		characters: number;
		estimatedRequests: number;
		costUsd: number;
		unpriced: number;
	};
};

// The account Usage page's Voice section: one page of requests to the speech
// service and the last thirty days' totals.
export async function recentSpeechUsage(
	db: Database,
	userId: string,
	page = 0
): Promise<SpeechUsageSummary> {
	const safePage = pageIndex(page);
	// One row past the page tells whether an older page exists.
	const rows = await db
		.select({
			id: speechUsage.id,
			model: speechUsage.model,
			profileName: connectionProfiles.name,
			characters: speechUsage.characters,
			estimated: speechUsage.estimated,
			costUsd: speechUsage.costUsd,
			createdAt: speechUsage.createdAt
		})
		.from(speechUsage)
		.leftJoin(connectionProfiles, eq(connectionProfiles.id, speechUsage.profileId))
		.where(eq(speechUsage.userId, userId))
		.orderBy(desc(speechUsage.createdAt), desc(speechUsage.id))
		.limit(USAGE_PAGE_SIZE + 1)
		.offset(safePage * USAGE_PAGE_SIZE);
	const since = new Date(Date.now() - USAGE_TOTALS_DAYS * 24 * 60 * 60 * 1000);
	const [totals] = await db
		.select({
			requests: sql<number>`count(*)::int`,
			characters: sql<number>`coalesce(sum(${speechUsage.characters}), 0)::float8`,
			estimatedRequests: sql<number>`(count(*) filter (where ${speechUsage.estimated}))::int`,
			costUsd: sql<number>`coalesce(sum(${speechUsage.costUsd}), 0)::float8`,
			unpriced: sql<number>`(count(*) filter (where ${speechUsage.costUsd} is null))::int`
		})
		.from(speechUsage)
		.where(and(eq(speechUsage.userId, userId), gte(speechUsage.createdAt, since)));
	return {
		recent: rows.slice(0, USAGE_PAGE_SIZE),
		page: safePage,
		hasMore: rows.length > USAGE_PAGE_SIZE,
		totals: totals ?? { requests: 0, characters: 0, estimatedRequests: 0, costUsd: 0, unpriced: 0 }
	};
}
