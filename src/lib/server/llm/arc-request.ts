import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Database } from '../auth.ts';
import { entityMentions, scenes, stories } from '../db/schema.ts';
import { storyAssistantOn } from '../universe-scope.ts';
import {
	booksBeforeLastRead,
	canonForBook,
	storyReadingOrder,
	universeStoryOrder
} from '../series.ts';
import { buildArcMessage, type ArcScene } from './prompts/arc.ts';
import type { SummaryLength } from './prompts/summary.ts';
import { requestHash } from './request-hash.ts';
import type { ChatMessage } from './providers/types.ts';
import { usableSceneSummary } from '../summary-currency.ts';
import { mentionPassage } from '../../mention-detect.ts';

// The request a character's arc is written from, and the check that a stored
// arc still matches it. Kept apart from the job (arc-summary.ts) so the
// context builders can check an arc without loading the gateway.

const MAX_ARC_SCENES = 60;
// The most text read on either side of a mention's snippet.
const PASSAGE_REACH = 300;

// Up to max items spread evenly from first to last, so a long-running
// character keeps their opening and their latest scene. Exported for unit
// testing.
export function sampleEvenly<T>(items: T[], max: number): T[] {
	if (items.length <= max) return items;
	if (max <= 1) return items.slice(-1);
	const step = (items.length - 1) / (max - 1);
	return Array.from({ length: max }, (_, i) => items[Math.round(i * step)]);
}

// storyIds are the stories whose scenes the request draws on.
// staleSummaryStories are the titles of the stories with a scene read from its
// passage because the summary the Assistant wrote for it is out of date: a
// summaries pass in them would change the request.
export type ArcRequest = {
	messages: ChatMessage[];
	input: string;
	storyIds: string[];
	staleSummaryStories: string[];
};

// The request an arc refresh would send for each character now, with its fingerprint:
// the live scenes that mention them in reading order, each as its current summary or the
// passage around the first mention. A character no scene mentions has no entry. The
// chosen length does not enter the fingerprint. canonFor (a story id) leaves out its
// series' later books (see laterBookThan).
export async function arcRequests(
	db: Database,
	universeId: string,
	characters: { id: string; name: string }[],
	length: SummaryLength = 'short',
	opts: { canonFor?: string } = {}
): Promise<Map<string, ArcRequest>> {
	if (characters.length === 0) return new Map();
	const reader = await arcReader(
		db,
		universeId,
		characters.map((c) => c.id)
	);
	return await reader.requests(characters, length, opts);
}

// One read of these characters' scenes, from which the requests for the
// universe arc and any book's arc are built in memory (see arcRequests).
export async function arcReader(db: Database, universeId: string, characterIds: string[]) {
	const found =
		characterIds.length > 0
			? await arcScenes(db, universeId, characterIds)
			: new Map<string, ArcSceneRow[]>();
	let order: Awaited<ReturnType<typeof universeStoryOrder>> | undefined;
	return {
		async requests(
			characters: { id: string; name: string }[],
			length: SummaryLength = 'short',
			opts: { canonFor?: string } = {}
		): Promise<Map<string, ArcRequest>> {
			const out = new Map<string, ArcRequest>();
			if (characters.length === 0) return out;
			let keep: (storyId: string) => boolean = () => true;
			if (opts.canonFor) {
				order ??= await universeStoryOrder(db, universeId);
				keep = canonForBook(order, opts.canonFor);
			}
			for (const character of characters) {
				const request = buildArcRequest(
					character.name,
					(found.get(character.id) ?? []).filter((scene) => keep(scene.storyId)),
					length
				);
				if (request) out.set(character.id, request);
			}
			return out;
		}
	};
}

type ArcSceneRow = ArcScene & { storyId: string; staleSummary: boolean };

// The scenes each character's arc reads, by character id, in reading order:
// see arcRequests.
async function arcScenes(
	db: Database,
	universeId: string,
	characterIds: string[]
): Promise<Map<string, ArcSceneRow[]>> {
	// The first mention of each character in each scene, picked in the
	// database: a lead character is mentioned many times a scene, and only one
	// passage per scene is read.
	const first = db
		.selectDistinctOn([entityMentions.targetId, entityMentions.sourceId], {
			characterId: entityMentions.targetId,
			sceneId: entityMentions.sourceId,
			snippet: entityMentions.surroundingText
		})
		.from(entityMentions)
		.where(
			and(
				eq(entityMentions.sourceType, 'scene'),
				eq(entityMentions.targetType, 'character'),
				inArray(entityMentions.targetId, characterIds)
			)
		)
		.orderBy(
			asc(entityMentions.targetId),
			asc(entityMentions.sourceId),
			asc(entityMentions.position)
		)
		.as('first_mention');
	// Found by the snippet, not the stored position: that counts UTF-16 units and Postgres
	// counts characters. Not read for a scene whose summary is used.
	const body = sql`(E'\\n' || ${scenes.bodyMd} || E'\\n')`;
	const snippet = sql`regexp_replace(${first.snippet}, '^\\.\\.\\.|\\.\\.\\.$', '', 'g')`;
	const at = sql`strpos(${body}, ${snippet})`;
	const start = sql`greatest(${at} - ${PASSAGE_REACH}::int, 1)`;
	const window = sql<string | null>`case
		when btrim(coalesce(${scenes.summaryMd}, '')) <> ''
			and coalesce(${scenes.summaryGeneratedAt} >= ${scenes.updatedAt}, true) then null
		when ${at} > 0
			then substr(${body}, ${start}, ${at} - ${start} + length(${snippet}) + ${PASSAGE_REACH}::int)
	end`;
	const rows = await db
		.select({
			characterId: first.characterId,
			sceneTitle: scenes.title,
			summaryMd: scenes.summaryMd,
			summaryGeneratedAt: scenes.summaryGeneratedAt,
			updatedAt: scenes.updatedAt,
			storyId: stories.id,
			storyTitle: stories.title,
			snippet: first.snippet,
			window
		})
		.from(first)
		.innerJoin(scenes, eq(scenes.id, first.sceneId))
		.innerJoin(stories, eq(stories.id, scenes.storyId))
		.where(
			and(
				eq(stories.universeId, universeId),
				isNull(stories.deletedAt),
				isNull(scenes.deletedAt),
				storyAssistantOn()
			)
		)
		.orderBy(storyReadingOrder(), asc(scenes.globalPosition));
	const found = new Map<string, ArcSceneRow[]>();
	for (const row of rows) {
		// A summary the Assistant wrote before the scene last changed tells an
		// older scene, so the passage is read instead until it is rewritten.
		const summary = usableSceneSummary(row);
		const text = summary || mentionPassage(row.window, row.snippet);
		if (!text) continue;
		let arcScenes = found.get(row.characterId);
		if (!arcScenes) found.set(row.characterId, (arcScenes = []));
		arcScenes.push({
			storyId: row.storyId,
			storyTitle: row.storyTitle,
			sceneTitle: row.sceneTitle,
			text,
			passage: !summary,
			staleSummary: !summary && !!row.summaryMd?.trim()
		});
	}
	return found;
}

// The request from these scenes (in reading order); null when there are none.
function buildArcRequest(
	name: string,
	all: ArcSceneRow[],
	length: SummaryLength
): ArcRequest | null {
	const sampled = sampleEvenly(all, MAX_ARC_SCENES);
	if (sampled.length === 0) return null;
	const arcScenes = sampled.map(({ storyTitle, sceneTitle, text, passage }) => ({
		storyTitle,
		sceneTitle,
		text,
		passage
	}));
	const messages: ChatMessage[] = [
		{ role: 'user', content: buildArcMessage(name, arcScenes, length) }
	];
	const fingerprinted: ChatMessage[] =
		length === 'short' ? messages : [{ role: 'user', content: buildArcMessage(name, arcScenes) }];
	return {
		messages,
		input: requestHash(fingerprinted),
		storyIds: [...new Set(sampled.map((scene) => scene.storyId))],
		staleSummaryStories: [
			...new Set(sampled.filter((scene) => scene.staleSummary).map((scene) => scene.storyTitle))
		]
	};
}

// A character's universe arc request and, per series book that needs one, that book's,
// from one read. A book needs one only when the universe arc reads a later book of its
// series (booksBeforeLastRead), as only then is the universe arc kept out of its context.
// Null when no scene mentions them; a book's is null when none canon for it does.
export async function bookArcRequests(
	db: Database,
	character: { id: string; name: string; universeId: string },
	length: SummaryLength = 'short'
): Promise<{
	request: ArcRequest;
	books: { storyId: string; request: ArcRequest | null }[];
} | null> {
	const all = (await arcScenes(db, character.universeId, [character.id])).get(character.id) ?? [];
	const request = buildArcRequest(character.name, all, length);
	if (!request) return null;
	const order = await universeStoryOrder(db, character.universeId);
	const books = booksBeforeLastRead(order, request.storyIds).map((storyId) => {
		const keep = canonForBook(order, storyId);
		return {
			storyId,
			request: buildArcRequest(
				character.name,
				all.filter((scene) => keep(scene.storyId)),
				length
			)
		};
	});
	return { request, books };
}

// arcRequests for one character; null when no live scene the Assistant reads
// mentions them.
export async function arcRequest(
	db: Database,
	character: { id: string; name: string; universeId: string },
	length: SummaryLength = 'short',
	opts: { canonFor?: string } = {}
): Promise<ArcRequest | null> {
	return (
		(await arcRequests(db, character.universeId, [character], length, opts)).get(character.id) ??
		null
	);
}

// Whether a stored arc was written from the request that would be sent now.
// An arc with no fingerprint (written before they were stored) is out of
// date, and so is one whose character no longer appears in any scene the
// Assistant reads.
export function arcIsCurrent(
	character: { arcSummaryMd: string | null; arcSummaryInput: string | null },
	request: ArcRequest | null
): boolean {
	return !!character.arcSummaryMd && !!request && request.input === character.arcSummaryInput;
}
