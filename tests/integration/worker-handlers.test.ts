import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { Readable as ReadableStream } from 'node:stream';
import { eq, inArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { JobWithMetadata } from 'pg-boss';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import {
	assets,
	assistantDrafts,
	chapters,
	characters,
	entityMentions,
	notifications,
	pendingObjectDeletions,
	reviewComments,
	reviewers,
	reviewInvitations,
	reviewThreads,
	scenes,
	stories,
	universes,
	userExports,
	users
} from '../../src/lib/server/db/schema';
import {
	assetMigrationResult,
	assetMigrationSource,
	clearAssetConfigCache,
	effectiveAssetConfig,
	saveAssetStorage,
	type AssetConfig,
	type CheckableStore
} from '../../src/lib/server/assets';
import { buildReviewerDigest } from '../../src/lib/server/notification-digest';
import { reserveToken, revokeTokens } from '../../src/lib/server/tokens';
import type { EmailMessage } from '../../src/lib/server/email';
import type { StoryReviewResult } from '../../src/lib/server/llm/scene-review';
import type { Database } from '../../src/lib/server/auth';
import { NOTIFICATION_DIGEST_QUEUE } from '../../src/lib/server/queues';
import { createHandlers, type WorkerDeps, type WorkerServices } from '../../src/worker/handlers';
import {
	AssistantDisabledError,
	NoModelError,
	ReplyCutOffError,
	ReplyRefusedError
} from '../../src/lib/server/llm/gateway';
import { EndpointReplyError, stoppedByWriter } from '../../src/lib/server/llm/providers/types';
import { ReviewRunLoadError } from '../../src/lib/server/review-runs';
import { ensureTestDatabase, TEST_DATABASE_URL, waitForLock } from './test-db';
import { seedScene, seedStory as seedStoryRow, seedUser } from './seed';

// The worker's job handlers run here without pg-boss: jobs are plain objects
// and the boss is a stand-in that records what was queued. The Assistant,
// SMTP and the bucket are swapped per test; everything else hits Postgres.

let pool: pg.Pool;
let db: Database;

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
	process.env.APP_SECRET = process.env.APP_SECRET || 'worker-handlers-test-secret';
});

beforeEach(async () => {
	await pool.query(
		'truncate table app_settings, assets, notifications, pending_object_deletions, stories, universes, users cascade'
	);
});

afterAll(async () => {
	await pool.end();
});

type JobState = { state: 'active' | 'retry' | 'cancelled'; startedOn: Date } | null;

function harness(services: Partial<WorkerServices> = {}, current: JobState = null) {
	const sent: { queue: string; data: unknown }[] = [];
	const completed: { id: string; data: unknown }[] = [];
	const boss = {
		async complete(_queue: string, id: string, data: unknown) {
			completed.push({ id, data });
			return null;
		},
		async send(queue: string, data: unknown) {
			sent.push({ queue, data });
			return null;
		},
		async getJobById() {
			return current;
		}
	} as unknown as WorkerDeps['boss'];
	const handlers = createHandlers({ db, boss, origin: 'https://codex.test', services });
	return { handlers, sent, completed };
}

const STARTED = new Date('2026-01-01T00:00:00Z');

function job<T>(data: T): JobWithMetadata<T> {
	return {
		id: randomUUID(),
		data,
		signal: new AbortController().signal,
		startedOn: STARTED,
		retryCount: 0,
		retryLimit: 2
	} as JobWithMetadata<T>;
}

async function makeUser(email: string) {
	const user = await seedUser(db, { email, displayName: email.split('@')[0] });
	return user;
}

async function seedStory() {
	const owner = await makeUser('owner@example.com');
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: owner.id, name: 'Mythos' })
		.returning();
	const story = await seedStoryRow(db, owner.id, { universeId: universe.id, title: 'Halden' });
	return { owner, universe, story };
}

async function titles(userId: string): Promise<string[]> {
	const rows = await db.select().from(notifications).where(eq(notifications.userId, userId));
	return rows.map((row) => (row.payload as { title: string }).title);
}

function reviewResult(overrides: Partial<StoryReviewResult>): StoryReviewResult {
	return { reviewed: 3, failed: 0, notes: 0, failures: [], total: 3, ...overrides };
}

function neverCalled(): never {
	throw new Error('the Assistant was called for a run that should have been skipped');
}

describe('assistant jobs re-check ownership at run time', () => {
	it('skips a story review once the story has changed hands', async () => {
		const { owner, story } = await seedStory();
		const other = await makeUser('other@example.com');
		await db.update(stories).set({ ownerId: other.id }).where(eq(stories.id, story.id));
		const { handlers } = harness({ reviewStoryScenes: neverCalled });

		await handlers.assistantReview([job({ userId: owner.id, storyId: story.id })]);

		expect(await titles(owner.id)).toEqual([]);
	});

	it('skips a story review once the story is gone', async () => {
		const { owner, story } = await seedStory();
		await db.delete(stories).where(eq(stories.id, story.id));
		const { handlers } = harness({ reviewStoryContinuity: neverCalled });

		await handlers.assistantReview([
			job({ userId: owner.id, storyId: story.id, mode: 'continuity' as const })
		]);

		expect(await titles(owner.id)).toEqual([]);
	});

	it('skips a universe continuity pass for someone who does not own the universe', async () => {
		const { universe } = await seedStory();
		const other = await makeUser('other@example.com');
		const { handlers } = harness({ reviewUniverseContinuity: neverCalled });

		await handlers.assistantReview([
			job({ userId: other.id, universeId: universe.id, mode: 'continuity' as const })
		]);

		expect(await titles(other.id)).toEqual([]);
	});

	it('skips summaries for someone who does not own the story', async () => {
		const { story } = await seedStory();
		const other = await makeUser('other@example.com');
		const { handlers } = harness({ summariseStory: neverCalled });

		await handlers.assistantSummaries([job({ userId: other.id, storyId: story.id })]);

		expect(await titles(other.id)).toEqual([]);
	});
});

describe('assistant jobs skip trashed work', () => {
	async function trash(table: typeof stories | typeof universes, id: string) {
		await db.update(table).set({ deletedAt: new Date() }).where(eq(table.id, id));
	}

	it('skips a story review once the story is in the trash', async () => {
		const { owner, story } = await seedStory();
		await trash(stories, story.id);
		const { handlers } = harness({ reviewStoryScenes: neverCalled });

		await handlers.assistantReview([job({ userId: owner.id, storyId: story.id })]);

		expect(await titles(owner.id)).toEqual([]);
	});

	it("skips summaries once the story's universe is in the trash", async () => {
		const { owner, universe, story } = await seedStory();
		await trash(universes, universe.id);
		const { handlers } = harness({ summariseStory: neverCalled });

		await handlers.assistantSummaries([job({ userId: owner.id, storyId: story.id })]);

		expect(await titles(owner.id)).toEqual([]);
	});

	it('skips an enrichment pass once the universe is in the trash, or for someone else', async () => {
		const { owner, universe } = await seedStory();
		const other = await makeUser('other-enrich@example.com');
		const { handlers } = harness({ enrichUniverse: neverCalled });

		await handlers.assistantEnrich([job({ userId: other.id, universeId: universe.id })]);
		await trash(universes, universe.id);
		await handlers.assistantEnrich([job({ userId: owner.id, universeId: universe.id })]);

		expect(await titles(owner.id)).toEqual([]);
		expect(await titles(other.id)).toEqual([]);
	});

	it('skips a universe continuity pass once the universe is in the trash', async () => {
		const { owner, universe } = await seedStory();
		await trash(universes, universe.id);
		const { handlers } = harness({ reviewUniverseContinuity: neverCalled });

		await handlers.assistantReview([
			job({ userId: owner.id, universeId: universe.id, mode: 'continuity' as const })
		]);

		expect(await titles(owner.id)).toEqual([]);
	});
});

async function hrefs(userId: string): Promise<string[]> {
	const rows = await db.select().from(notifications).where(eq(notifications.userId, userId));
	return rows.map((row) => (row.payload as { href: string }).href);
}

describe('assistant notices link by id', () => {
	it('links a story review and summaries to the story id, not its slug', async () => {
		const { owner, story } = await seedStory();
		const { handlers } = harness({
			reviewStoryScenes: async () => reviewResult({}),
			summariseStory: async () => ({ scenes: 1, chapters: 0, failed: 0 })
		});

		await handlers.assistantReview([job({ userId: owner.id, storyId: story.id })]);
		await handlers.assistantSummaries([job({ userId: owner.id, storyId: story.id })]);

		expect((await hrefs(owner.id)).sort()).toEqual(
			[`/stories/${story.id}/review`, `/stories/${story.id}`].sort()
		);
	});

	it('passes the start-over choice to the review, and carries on without it (#2234)', async () => {
		const { owner, story } = await seedStory();
		const seen: (boolean | undefined)[] = [];
		const { handlers } = harness({
			reviewStoryScenes: async (_db: unknown, opts: { startOver?: boolean }) => {
				seen.push(opts.startOver);
				return reviewResult({});
			}
		});

		await handlers.assistantReview([job({ userId: owner.id, storyId: story.id })]);
		await handlers.assistantReview([
			job({ userId: owner.id, storyId: story.id, startOver: true as const })
		]);

		expect(seen).toEqual([false, true]);
	});

	it('links a character arc to the character in the universe Plan', async () => {
		const { owner, universe } = await seedStory();
		const [character] = await db
			.insert(characters)
			.values({ universeId: universe.id, ownerId: owner.id, name: 'Bram' })
			.returning({ id: characters.id });
		const { handlers } = harness({
			summariseCharacterArc: async () => ({ outcome: 'written' as const }),
			enrichUniverse: neverCalled
		});

		await handlers.assistantEnrich([
			job({ userId: owner.id, universeId: universe.id, characterId: character.id })
		]);

		expect(await hrefs(owner.id)).toEqual([
			`/universes/${universe.id}/plan?entity=${character.id}`
		]);
		expect(await titles(owner.id)).toEqual(['The Assistant wrote the arc for Bram.']);
	});

	it('tells the writer when an arc could not be written, on the last attempt only', async () => {
		const { owner, universe } = await seedStory();
		const [character] = await db
			.insert(characters)
			.values({ universeId: universe.id, ownerId: owner.id, name: 'Bram' })
			.returning({ id: characters.id });
		// Still active while the handler runs, as in pg-boss when a handler throws.
		const { handlers } = harness(
			{
				summariseCharacterArc: async () => {
					throw new Error('endpoint down');
				}
			},
			{ state: 'active', startedOn: STARTED }
		);
		const data = { userId: owner.id, universeId: universe.id, characterId: character.id };

		// Thrown so pg-boss retries, with nothing said yet.
		await expect(handlers.assistantEnrich([job(data)])).rejects.toThrow('endpoint down');
		expect(await titles(owner.id)).toEqual([]);

		// The job fails, so the activity card shows it did not work.
		const last = { ...job(data), retryCount: 2 };
		await expect(handlers.assistantEnrich([last])).rejects.toThrow('endpoint down');
		expect(await titles(owner.id)).toEqual([
			'The Assistant could not write the arc for Bram. Check the endpoint in your settings.'
		]);
	});

	it('settles a single summary that could not be written as failed', async () => {
		const { owner, story } = await seedStory();
		const { handlers, completed } = harness({
			summariseStory: async () => ({ scenes: 0, chapters: 0, failed: 1 })
		});

		await handlers.assistantSummaries([
			job({ userId: owner.id, storyId: story.id, sceneId: crypto.randomUUID() })
		]);

		expect((await titles(owner.id))[0]).toContain('could not summarise');
		expect(completed.map((c) => c.data)).toEqual([{ failed: true }]);
	});

	it('says no model is chosen when that stopped an arc, without retrying', async () => {
		const { owner, universe } = await seedStory();
		const [character] = await db
			.insert(characters)
			.values({ universeId: universe.id, ownerId: owner.id, name: 'Bram' })
			.returning({ id: characters.id });
		const { handlers, completed } = harness({
			summariseCharacterArc: async () => {
				throw new NoModelError();
			}
		});

		await handlers.assistantEnrich([
			job({ userId: owner.id, universeId: universe.id, characterId: character.id })
		]);

		expect(await titles(owner.id)).toEqual([
			"No model is chosen for the Assistant, so it did not write the arc for Bram. Pick one under Account, Assistant, Models per role, then try again from the character's entry in Plan."
		]);
		expect(completed.map((c) => c.data)).toEqual([{ failed: true }]);
	});

	it('says why when an arc was cut off at the reply limit, without retrying', async () => {
		const { owner, universe } = await seedStory();
		const [character] = await db
			.insert(characters)
			.values({ universeId: universe.id, ownerId: owner.id, name: 'Bram' })
			.returning({ id: characters.id });
		const { handlers, completed } = harness({
			summariseCharacterArc: async () => {
				throw new ReplyCutOffError('The arc was cut off at the reply limit.');
			}
		});

		// Resolves, so pg-boss does not run the same cut-off again.
		await handlers.assistantEnrich([
			job({ userId: owner.id, universeId: universe.id, characterId: character.id })
		]);

		expect(await titles(owner.id)).toEqual([
			'The Assistant could not write the arc for Bram. The arc was cut off at the reply limit.'
		]);
		// Settled as failed for the activity card.
		expect(completed.map((c) => c.data)).toEqual([{ failed: true }]);
	});

	it("passes a writer's Stop on to the Assistant's requests as a writer stop", async () => {
		const { owner, universe } = await seedStory();
		const [character] = await db
			.insert(characters)
			.values({ universeId: universe.id, ownerId: owner.id, name: 'Bram' })
			.returning({ id: characters.id });
		const controller = new AbortController();
		let seen: AbortSignal | undefined;
		const { handlers } = harness(
			{
				summariseCharacterArc: async (_db, opts) => {
					seen = opts.signal;
					controller.abort();
					await new Promise<void>((resolve) =>
						opts.signal?.addEventListener('abort', () => resolve())
					);
					return { outcome: 'written' as const };
				}
			},
			{ state: 'cancelled', startedOn: STARTED }
		);

		await handlers.assistantEnrich([
			{
				...job({ userId: owner.id, universeId: universe.id, characterId: character.id }),
				signal: controller.signal
			}
		]);

		expect(seen && stoppedByWriter(seen)).toBe(true);
	});

	it('says the model declined an arc, without retrying', async () => {
		const { owner, universe } = await seedStory();
		const [character] = await db
			.insert(characters)
			.values({ universeId: universe.id, ownerId: owner.id, name: 'Bram' })
			.returning({ id: characters.id });
		const { handlers, completed } = harness({
			summariseCharacterArc: async () => {
				throw new ReplyRefusedError();
			}
		});

		// Resolves on the first attempt: a retry would be declined, and billed, again.
		await handlers.assistantEnrich([
			job({ userId: owner.id, universeId: universe.id, characterId: character.id })
		]);

		expect(await titles(owner.id)).toEqual([
			'The model declined to write the arc for Bram, so nothing was saved.'
		]);
		expect(completed.map((c) => c.data)).toEqual([{ failed: true }]);
	});

	it('ends an arc job without retrying when the endpoint sends something other than a reply (#1105)', async () => {
		const { owner, universe } = await seedStory();
		const [character] = await db
			.insert(characters)
			.values({ universeId: universe.id, ownerId: owner.id, name: 'Bram' })
			.returning({ id: characters.id });
		const { handlers, completed } = harness({
			summariseCharacterArc: async () => {
				throw new EndpointReplyError('The endpoint answered with text/html instead of a reply.');
			}
		});

		await handlers.assistantEnrich([
			job({ userId: owner.id, universeId: universe.id, characterId: character.id })
		]);

		expect(await titles(owner.id)).toEqual([
			"The Assistant could not write the arc for Bram: the endpoint did not send a reply. Check the endpoint in your settings, then try again from the character's entry in Plan."
		]);
		expect(completed.map((c) => c.data)).toEqual([{ failed: true }]);
	});

	it('says an arc job stopped at the spend cap (#1105)', async () => {
		const { owner, universe } = await seedStory();
		const [character] = await db
			.insert(characters)
			.values({ universeId: universe.id, ownerId: owner.id, name: 'Bram' })
			.returning({ id: characters.id });
		const { handlers } = harness({
			summariseCharacterArc: async () => ({ outcome: 'capped' as const, spentUsd: 1.25 })
		});

		await handlers.assistantEnrich([
			job({ userId: owner.id, universeId: universe.id, characterId: character.id })
		]);

		expect(await titles(owner.id)).toEqual([
			"The Assistant did not write the arc for Bram: it stopped before the next request could take it past your spend cap, having spent about $1.25. Raise the cap in settings, then try again from the character's entry in Plan."
		]);
	});

	it('ends an arc job without retrying when the Assistant is turned off', async () => {
		const { owner, universe } = await seedStory();
		const [character] = await db
			.insert(characters)
			.values({ universeId: universe.id, ownerId: owner.id, name: 'Bram' })
			.returning({ id: characters.id });
		const { handlers, completed } = harness({
			summariseCharacterArc: async () => {
				throw new AssistantDisabledError();
			}
		});

		await handlers.assistantEnrich([
			job({ userId: owner.id, universeId: universe.id, characterId: character.id })
		]);

		expect(await titles(owner.id)).toEqual([
			"The Assistant is turned off, so it did not write the arc for Bram. Switch it back on in your settings, then try again from the character's entry in Plan."
		]);
		expect(completed.map((c) => c.data)).toEqual([{ failed: true }]);
	});

	it('words a pass that stopped early before leaving anything', async () => {
		const { owner, universe } = await seedStory();
		const { handlers } = harness({
			enrichUniverse: async () => ({ entities: 0, staged: 0, failed: 0, disabled: true })
		});

		await handlers.assistantEnrich([job({ userId: owner.id, universeId: universe.id })]);

		expect(await titles(owner.id)).toEqual([
			'The Assistant is turned off, so it stopped reading the entries in "Mythos". Switch it back on in your settings, then type /enrich to carry on.'
		]);
	});

	it('counts the entries that failed in a pass that read others', async () => {
		const { owner, universe } = await seedStory();
		const { handlers } = harness({
			enrichUniverse: async () => ({
				entities: 3,
				staged: 2,
				failed: 3,
				cutOff: 'The suggestions were cut off at the reply limit.',
				cutOffs: 1
			})
		});

		await handlers.assistantEnrich([job({ userId: owner.id, universeId: universe.id })]);

		expect(await titles(owner.id)).toEqual([
			'The Assistant left 2 suggestions on the entries in "Mythos". Open an entry in Plan to accept or reject them. 1 entry could not be read: The suggestions were cut off at the reply limit. 2 other entries could not be read. Check the endpoint in your settings.'
		]);
	});

	it('says why a pass stopped after failing several entries in a row', async () => {
		const { owner, universe } = await seedStory();
		const { handlers } = harness({
			enrichUniverse: async () => ({ entities: 1, staged: 1, failed: 3, stoppedFailing: true })
		});

		await handlers.assistantEnrich([job({ userId: owner.id, universeId: universe.id })]);

		expect(await titles(owner.id)).toEqual([
			'The Assistant stopped reading the entries in "Mythos" after 3 in a row could not be read, with 1 suggestion left. Check the endpoint in your settings, then type /enrich to carry on.'
		]);
	});

	it('says the Assistant is turned off when that stopped a pass', async () => {
		const { owner, universe } = await seedStory();
		const { handlers } = harness({
			enrichUniverse: async () => ({ entities: 1, staged: 2, failed: 0, disabled: true })
		});

		await handlers.assistantEnrich([job({ userId: owner.id, universeId: universe.id })]);

		expect(await titles(owner.id)).toEqual([
			'The Assistant is turned off, so it stopped reading the entries in "Mythos", with 2 suggestions left. Switch it back on in your settings, then type /enrich to carry on.'
		]);
	});

	it('says no model is chosen when that stopped a pass', async () => {
		const { owner, universe } = await seedStory();
		const { handlers } = harness({
			enrichUniverse: async () => ({ entities: 1, staged: 2, failed: 0, noModel: true })
		});

		await handlers.assistantEnrich([job({ userId: owner.id, universeId: universe.id })]);

		expect(await titles(owner.id)).toEqual([
			'No model is chosen for the Assistant, so it stopped reading the entries in "Mythos", with 2 suggestions left. Pick one under Account, Assistant, Models per role, then type /enrich to carry on.'
		]);
	});

	// The activity card reads a job completed with a failed output as failed, so
	// a pass that stopped on a problem or read nothing does not show as ready.
	it('settles a pass as failed when it stopped on a problem or could read nothing', async () => {
		const { owner, universe } = await seedStory();
		const stops = [
			{ entities: 1, staged: 2, failed: 0, noModel: true },
			{ entities: 1, staged: 2, failed: 0, disabled: true },
			{ entities: 1, staged: 1, failed: 3, stoppedFailing: true },
			{ entities: 0, staged: 0, failed: 2 }
		];
		for (const stop of stops) {
			const { handlers, completed } = harness({ enrichUniverse: async () => stop });
			await handlers.assistantEnrich([job({ userId: owner.id, universeId: universe.id })]);
			expect(completed.map((c) => c.data)).toEqual([{ failed: true }]);
		}
	});

	it('leaves a pass that finished to settle as done', async () => {
		const { owner, universe } = await seedStory();
		const finished = [
			{ entities: 3, staged: 2, failed: 1 },
			{ entities: 0, unchanged: 2, staged: 0, failed: 1 },
			{ entities: 2, staged: 0, failed: 0 }
		];
		for (const result of finished) {
			const { handlers, completed } = harness({ enrichUniverse: async () => result });
			await handlers.assistantEnrich([job({ userId: owner.id, universeId: universe.id })]);
			expect(completed).toEqual([]);
		}
	});

	it('says why when every entry was cut off at the reply limit', async () => {
		const { owner, universe } = await seedStory();
		const { handlers } = harness({
			enrichUniverse: async () => ({
				entities: 0,
				staged: 0,
				failed: 2,
				cutOff: 'The suggestions were cut off at the reply limit.'
			})
		});

		await handlers.assistantEnrich([job({ userId: owner.id, universeId: universe.id })]);

		expect((await titles(owner.id))[0]).toContain(
			'could not read the entries in "Mythos". The suggestions were cut off at the reply limit.'
		);
	});

	it('does not say it could not read the entries when others were unchanged', async () => {
		const { owner, universe } = await seedStory();
		const { handlers } = harness({
			enrichUniverse: async () => ({ entities: 0, unchanged: 2, staged: 0, failed: 1 })
		});

		await handlers.assistantEnrich([job({ userId: owner.id, universeId: universe.id })]);

		expect(await titles(owner.id)).toEqual([
			'The Assistant found nothing new to suggest for the entries in "Mythos". 1 entry could not be read. Check the endpoint in your settings.'
		]);
	});

	it('links an enrichment pass to the universe Plan by id', async () => {
		const { owner, universe } = await seedStory();
		const { handlers } = harness({
			enrichUniverse: async () => ({ entities: 3, staged: 2, failed: 0 })
		});

		await handlers.assistantEnrich([job({ userId: owner.id, universeId: universe.id })]);

		expect(await hrefs(owner.id)).toEqual([`/universes/${universe.id}/plan`]);
		expect(await titles(owner.id)).toEqual([
			`The Assistant left 2 suggestions on the entries in "${universe.name}". Open an entry in Plan to accept or reject them.`
		]);
	});

	it('links a universe continuity pass to the universe id', async () => {
		const { owner, universe } = await seedStory();
		const { handlers } = harness({
			reviewUniverseContinuity: async () => ({ ran: true, scenes: 2, notes: 0 })
		});

		await handlers.assistantReview([
			job({ userId: owner.id, universeId: universe.id, mode: 'continuity' as const })
		]);

		expect(await hrefs(owner.id)).toEqual([`/universes/${universe.id}/plan`]);
	});
});

describe('a details read for one entry', () => {
	async function seedRead() {
		const { owner, universe, story } = await seedStory();
		const [character] = await db
			.insert(characters)
			.values({ universeId: universe.id, ownerId: owner.id, name: 'Bram' })
			.returning({ id: characters.id });
		const data = {
			userId: owner.id,
			universeId: universe.id,
			read: { entityId: character.id, name: 'Bram', storyId: story.id, mode: 'scenes' as const }
		};
		return { owner, universe, story, character, data };
	}
	const found = (n: number) =>
		Array.from({ length: n }, (_, i) => ({
			id: randomUUID(),
			field: 'alias' as const,
			label: null,
			value: `alias ${i}`,
			replaces: null,
			seenIn: null,
			from: null
		}));

	it('reads the story it names, as the job, and links to the entry in that story', async () => {
		const { owner, story, character, data } = await seedRead();
		let seen: unknown;
		const { handlers, completed } = harness({
			enrichEntityFromText: async (_db, opts) => {
				seen = opts;
				return { suggestions: found(2), scenes: 4, requests: 1 };
			},
			enrichUniverse: neverCalled,
			summariseCharacterArc: neverCalled
		});
		const queued = job(data);

		await handlers.assistantEnrich([queued]);

		expect(seen).toMatchObject({
			userId: owner.id,
			scope: { storyId: story.id },
			entityId: character.id,
			mode: 'scenes',
			jobId: queued.id
		});
		expect(await titles(owner.id)).toEqual([
			'The Assistant left 2 suggestions for Bram. Open the entry to accept or reject them.'
		]);
		expect(await hrefs(owner.id)).toEqual([`/stories/${story.id}/plan?entity=${character.id}`]);
		expect(completed).toEqual([]);
	});

	it('reads across the universe when no story is named', async () => {
		const { owner, universe, character, data } = await seedRead();
		let scope: unknown;
		const { handlers } = harness({
			enrichEntityFromText: async (_db, opts) => {
				scope = opts.scope;
				return { suggestions: [], scenes: 3, requests: 1 };
			}
		});

		await handlers.assistantEnrich([
			job({ ...data, read: { entityId: character.id, name: 'Bram', mode: 'scenes' as const } })
		]);

		expect(scope).toEqual({ universeId: universe.id });
		expect(await titles(owner.id)).toEqual([
			'The Assistant read 3 scenes and found nothing new to suggest for Bram.'
		]);
		expect(await hrefs(owner.id)).toEqual([
			`/universes/${universe.id}/plan?entity=${character.id}`
		]);
	});

	it('says what a read that stopped partway or at the spend cap left behind', async () => {
		const { owner, data } = await seedRead();
		const results = [
			{ suggestions: found(1), scenes: 9, requests: 2, partial: true },
			{
				suggestions: found(1),
				scenes: 9,
				requests: 2,
				partial: true,
				partialNote: 'Raise Longest reply.'
			},
			{ suggestions: found(3), scenes: 9, requests: 2, capped: true, spentUsd: 1.25 }
		];
		const { handlers } = harness({ enrichEntityFromText: async () => results.shift()! });

		for (let i = 0; i < 3; i++) await handlers.assistantEnrich([job(data)]);

		expect((await titles(owner.id)).sort()).toEqual(
			[
				'The Assistant stopped partway through reading for details about Bram, with 1 suggestion left on the entry. To read the rest, select "Suggest details with the Assistant" on the entry again.',
				'The Assistant stopped partway through reading for details about Bram, with 1 suggestion left on the entry. Raise Longest reply.',
				'The Assistant stopped reading for details about Bram before the next request could take it past your spend cap, having spent about $1.25, with 3 suggestions left on the entry. Raise the cap in settings, then select "Suggest details with the Assistant" on the entry again.'
			].sort()
		);
	});

	it('says when stories muted during the read left nothing to read, or no summary (#1419)', async () => {
		const { owner, data } = await seedRead();
		const results = [
			{ suggestions: [], scenes: 4, requests: 0, skipped: 'all' as const },
			{ suggestions: found(2), scenes: 4, requests: 1, skipped: 'summary' as const },
			{ suggestions: [], scenes: 4, requests: 1, skipped: 'summary' as const }
		];
		const { handlers } = harness({ enrichEntityFromText: async () => results.shift()! });

		for (let i = 0; i < 3; i++) await handlers.assistantEnrich([job(data)]);

		expect((await titles(owner.id)).sort()).toEqual(
			[
				'The Assistant read nothing for Bram, because the story it would read has the Assistant turned off or is in the trash. Turn the Assistant back on for the story, or restore it from the trash, then select "Suggest details with the Assistant" on the entry again.',
				'The Assistant left 2 suggestions for Bram, but no summary, because a story was muted for the Assistant or moved to the trash while it was reading. To get a summary, select "Suggest details with the Assistant" on the entry again.',
				'The Assistant found nothing new to suggest for Bram, and no summary, because a story was muted for the Assistant or moved to the trash while it was reading. To get a summary, select "Suggest details with the Assistant" on the entry again.'
			].sort()
		);
	});

	it('says the stories were muted or trashed when that happened before the read started (#1430)', async () => {
		const { owner, universe, story, character, data } = await seedRead();
		const [scene] = await db
			.insert(scenes)
			.values({ storyId: story.id, globalPosition: 1, bodyMd: 'Bram in the MUTED-BOOK.' })
			.returning({ id: scenes.id });
		await db.insert(entityMentions).values({
			sourceType: 'scene',
			sourceId: scene.id,
			targetType: 'character',
			targetId: character.id,
			position: 0,
			surroundingText: 'Bram in the MUTED-BOOK.'
		});
		// Muted after the read was queued. The real read runs with no model set
		// up, so a request sent anywhere would fail the job.
		await db
			.update(stories)
			.set({ llmConfig: { enabled: false } })
			.where(eq(stories.id, story.id));
		const { handlers, completed } = harness();

		await handlers.assistantEnrich([
			job({ ...data, read: { entityId: character.id, name: 'Bram', mode: 'scenes' as const } })
		]);

		expect(await titles(owner.id)).toEqual([
			'The Assistant read nothing for Bram, because the stories it would read have the Assistant turned off or are in the trash. Turn the Assistant back on for one of those stories, or restore it from the trash, then select "Suggest details with the Assistant" on the entry again.'
		]);
		expect(await hrefs(owner.id)).toEqual([
			`/universes/${universe.id}/plan?entity=${character.id}`
		]);
		expect(completed).toEqual([]);
	});

	it("says nothing for an entry that is gone or not the writer's", async () => {
		const { owner, data } = await seedRead();
		const { handlers } = harness({
			enrichEntityFromText: async () => ({
				suggestions: [],
				scenes: 0,
				requests: 0,
				missing: true
			})
		});
		await handlers.assistantEnrich([job(data)]);
		expect(await titles(owner.id)).toEqual([]);
	});

	it('retries a read that failed before finding anything, and reports on the last attempt', async () => {
		const { owner, data } = await seedRead();
		const { handlers } = harness(
			{
				enrichEntityFromText: async () => {
					throw new Error('endpoint down');
				}
			},
			{ state: 'active', startedOn: STARTED }
		);

		await expect(handlers.assistantEnrich([job(data)])).rejects.toThrow('endpoint down');
		expect(await titles(owner.id)).toEqual([]);

		const last = { ...job(data), retryCount: 2 };
		await expect(handlers.assistantEnrich([last])).rejects.toThrow('endpoint down');
		expect(await titles(owner.id)).toEqual([
			'The Assistant could not read for details about Bram. Check the endpoint in your settings.'
		]);
	});

	it('ends without retrying when the reply was cut off, settled as failed', async () => {
		const { owner, data } = await seedRead();
		const { handlers, completed } = harness({
			enrichEntityFromText: async () => {
				throw new ReplyCutOffError('Raise Longest reply.');
			}
		});
		const queued = job(data);

		await handlers.assistantEnrich([queued]);

		expect(completed.map((c) => c.data)).toEqual([{ failed: true }]);
		expect(await titles(owner.id)).toEqual([
			'The Assistant could not read for details about Bram. Raise Longest reply.'
		]);
	});
});

describe('a reply in a review thread', () => {
	async function seedReply() {
		const { owner, story } = await seedStory();
		const data = {
			userId: owner.id,
			storyId: story.id,
			threadId: randomUUID(),
			suggestionId: randomUUID()
		};
		return { owner, data };
	}

	it('answers with what the job names and leaves no notice', async () => {
		const { owner, data } = await seedReply();
		const asked: { jobId?: string }[] = [];
		const { handlers, completed } = harness({
			answerReviewThread: async (_db, input) => {
				asked.push(input);
				return { outcome: 'replied' };
			}
		});
		const first = job(data);
		await handlers.assistantReply([first]);
		expect(asked).toMatchObject([{ ...data, jobId: first.id }]);
		expect(completed).toEqual([]);
		expect(await titles(owner.id)).toEqual([]);
	});

	it('says the edit changed when the cap stopped it after a revision', async () => {
		const { owner, data } = await seedReply();
		const { handlers } = harness({
			answerReviewThread: async () => ({ outcome: 'capped', spentUsd: 1.25, revised: true })
		});
		await handlers.assistantReply([job(data)]);
		expect(await titles(owner.id)).toEqual([
			'The Assistant did not answer your comment in the review of "Halden": it stopped before the next request could take it past your spend cap, having spent about $1.25. It had already changed the wording of the edit, so read it again before you decide. Raise the cap in settings, then write in the thread again.'
		]);
	});

	it('stops at the spend cap, settled as failed with the reason, and says so', async () => {
		const { owner, data } = await seedReply();
		const { handlers, completed } = harness({
			answerReviewThread: async () => ({ outcome: 'capped', spentUsd: 1.25 })
		});
		await handlers.assistantReply([job(data)]);
		const title =
			'The Assistant did not answer your comment in the review of "Halden": it stopped before the next request could take it past your spend cap, having spent about $1.25. Raise the cap in settings, then write in the thread again.';
		expect(completed.map((c) => c.data)).toEqual([{ failed: true, reason: title }]);
		expect(await titles(owner.id)).toEqual([title]);
		const [notice] = await db
			.select()
			.from(notifications)
			.where(eq(notifications.userId, owner.id));
		expect(notice.kind).toBe('assistant_reply');
	});

	it('settles an answer that posted nothing as failed, with the reason (#2346)', async () => {
		const { owner, data } = await seedReply();
		const { handlers, completed } = harness({
			answerReviewThread: async () => ({ outcome: 'nothing', revised: true })
		});
		await handlers.assistantReply([job(data)]);
		const title =
			'The Assistant did not answer your comment in the review of "Halden": the model ended without writing a reply. It had already changed the wording of the edit, so read it again before you decide. Write in the thread again to ask once more.';
		expect(completed.map((c) => c.data)).toEqual([{ failed: true, reason: title }]);
		expect(await titles(owner.id)).toEqual([title]);
	});

	it('settles an answer too long to post as failed, with the reason (#2346)', async () => {
		const { owner, data } = await seedReply();
		const { handlers, completed } = harness({
			answerReviewThread: async () => ({ outcome: 'too_long' })
		});
		await handlers.assistantReply([job(data)]);
		const title =
			'The Assistant did not answer your comment in the review of "Halden": its answer was longer than a comment can be. Write in the thread again and ask for a shorter answer.';
		expect(completed.map((c) => c.data)).toEqual([{ failed: true, reason: title }]);
		expect(await titles(owner.id)).toEqual([title]);
	});

	it('settles an answer whose thread is gone as failed, without a notice (#2346)', async () => {
		const { owner, data } = await seedReply();
		const { handlers, completed } = harness({
			answerReviewThread: async () => ({ outcome: 'missing' })
		});
		await handlers.assistantReply([job(data)]);
		expect(completed.map((c) => c.data)).toEqual([
			{
				failed: true,
				reason:
					'The Assistant did not answer your comment in the review of "Halden": the thread, its scene or the story is gone or in the trash.'
			}
		]);
		expect(await titles(owner.id)).toEqual([]);
	});

	it('retries a failed answer quietly, and reports on the last attempt', async () => {
		const { owner, data } = await seedReply();
		const { handlers } = harness(
			{
				answerReviewThread: async () => {
					throw new Error('endpoint down');
				}
			},
			{ state: 'active', startedOn: STARTED }
		);
		await expect(handlers.assistantReply([job(data)])).rejects.toThrow('endpoint down');
		expect(await titles(owner.id)).toEqual([]);

		await expect(handlers.assistantReply([{ ...job(data), retryCount: 2 }])).rejects.toThrow(
			'endpoint down'
		);
		expect(await titles(owner.id)).toEqual([
			'The Assistant could not answer your comment in the review of "Halden". Check the endpoint in your settings.'
		]);
	});

	it('ends without retrying when the Assistant is off, settled as failed with why (#2367)', async () => {
		const { owner, data } = await seedReply();
		const { handlers, completed } = harness({
			answerReviewThread: async () => {
				throw new AssistantDisabledError();
			}
		});
		await handlers.assistantReply([job(data)]);
		const why =
			'The Assistant is off for this story, so it did not answer your comment in the review of "Halden".';
		// The card shows the reason rather than blaming the endpoint.
		expect(completed.map((c) => c.data)).toEqual([{ failed: true, reason: why }]);
		expect(await titles(owner.id)).toEqual([why]);
	});
});

describe('a scene draft', () => {
	async function seedDraft() {
		const { owner, story } = await seedStory();
		const scene = await seedScene(db, story.id, { globalPosition: 1, title: 'The Crossing' });
		const [draft] = await db
			.insert(assistantDrafts)
			.values({
				userId: owner.id,
				storyId: story.id,
				sceneId: scene.id,
				brief: 'Ilse crosses.',
				targetWords: 900,
				status: 'running'
			})
			.returning();
		const data = { userId: owner.id, storyId: story.id, sceneId: scene.id, draftId: draft.id };
		return { owner, story, scene, draft, data };
	}
	const draftRow = async (id: string) =>
		(await db.select().from(assistantDrafts).where(eq(assistantDrafts.id, id)))[0];

	it('tells the writer the draft is ready, with a link to it', async () => {
		const { owner, story, scene, data } = await seedDraft();
		const asked: unknown[] = [];
		const { handlers, completed } = harness({
			runSceneDraft: async (_db, opts) => {
				asked.push({ userId: opts.userId, draftId: opts.draftId, jobId: opts.jobId });
				return { outcome: 'ready', words: 912, cutOff: false };
			}
		});
		const queued = job(data);
		await handlers.assistantDraft([queued]);

		expect(asked).toEqual([{ userId: owner.id, draftId: data.draftId, jobId: queued.id }]);
		const rows = await db.select().from(notifications).where(eq(notifications.userId, owner.id));
		expect(rows.map((row) => [row.kind, row.payload])).toEqual([
			[
				'assistant_draft',
				{
					title:
						'The Assistant drafted the scene "The Crossing" (912 words). Open the scene to keep or discard the draft.',
					href: `/stories/${story.id}?scene=${scene.id}&draft=show`
				}
			]
		]);
		expect(completed).toEqual([]);
	});

	it('says how a draft that did not finish ended', async () => {
		const { owner, data } = await seedDraft();
		const results = [
			{ outcome: 'ready' as const, words: 400, cutOff: true },
			{ outcome: 'stopped' as const },
			{ outcome: 'off' as const },
			{ outcome: 'capped' as const, spentUsd: 0, note: 'NOTE.' }
		];
		const { handlers, completed } = harness({ runSceneDraft: async () => results.shift()! });
		for (let i = 0; i < 4; i++) await handlers.assistantDraft([job(data)]);
		expect((await titles(owner.id)).sort()).toEqual(
			[
				'The Assistant drafted the scene "The Crossing" (400 words). Open the scene to keep or discard the draft. It stopped at the length limit, so it may end mid-scene.',
				'The draft of the scene "The Crossing" was stopped before it finished, so nothing was kept.',
				'The Assistant is off for this story, so it did not draft the scene "The Crossing".',
				'The Assistant did not draft the scene "The Crossing". NOTE. Then type /draft in the Assistant chat to ask again.'
			].sort()
		);
		// Off and capped are settled as failed, so the activity card says so.
		expect(completed.map((c) => c.data)).toEqual([{ failed: true }, { failed: true }]);
	});

	it('settles a draft that came back with no text, saying what to do and not asking again', async () => {
		const { owner, data } = await seedDraft();
		let runs = 0;
		const note = 'Raise Longest reply for Write, then ask again.';
		const { handlers, completed } = harness({
			runSceneDraft: async () => {
				runs += 1;
				return { outcome: 'empty', note };
			}
		});
		// The handler returns rather than throws, so the queue does not retry.
		await handlers.assistantDraft([job(data)]);
		expect(runs).toBe(1);
		const [title] = await titles(owner.id);
		expect(title).toBe(`The Assistant did not draft the scene "The Crossing". ${note}`);
		expect(title).not.toMatch(/endpoint/i);
		expect(completed.map((c) => c.data)).toEqual([{ failed: true }]);
	});

	it("says nothing for a draft that is gone or not the writer's", async () => {
		const { owner, data } = await seedDraft();
		const { handlers } = harness({ runSceneDraft: async () => ({ outcome: 'missing' }) });
		await handlers.assistantDraft([job(data)]);
		expect(await titles(owner.id)).toEqual([]);
	});

	it('retries a draft that failed, and fails it for the writer on the last attempt', async () => {
		const { owner, data } = await seedDraft();
		const { handlers } = harness(
			{
				runSceneDraft: async () => {
					throw new Error('endpoint down');
				}
			},
			{ state: 'active', startedOn: STARTED }
		);

		await expect(handlers.assistantDraft([job(data)])).rejects.toThrow('endpoint down');
		expect(await titles(owner.id)).toEqual([]);
		// Still the retry's to write.
		expect((await draftRow(data.draftId)).status).toBe('running');

		const last = { ...job(data), retryCount: 2 };
		await expect(handlers.assistantDraft([last])).rejects.toThrow('endpoint down');
		expect(await titles(owner.id)).toEqual([
			'The Assistant could not draft the scene "The Crossing". Check the endpoint in your settings.'
		]);
		expect(await draftRow(data.draftId)).toMatchObject({ status: 'failed', textMd: '' });
	});

	it('ends without retrying when a retry would end the same way, settled as failed', async () => {
		for (const [error, why] of [
			[new ReplyRefusedError(), 'The model declined to write this draft.'],
			[
				new NoModelError(),
				'No model is chosen for the Assistant. Pick one under Account, Assistant, Models per role, then type /draft in the Assistant chat to ask again.'
			],
			[
				new AssistantDisabledError(),
				'The Assistant is turned off. Switch it back on in your settings, then type /draft in the Assistant chat to ask again.'
			]
		] as const) {
			await pool.query('truncate table notifications, stories, universes, users cascade');
			const { owner, data } = await seedDraft();
			const { handlers, completed } = harness({
				runSceneDraft: async () => {
					throw error;
				}
			});
			await handlers.assistantDraft([job(data)]);
			expect(completed.map((c) => c.data)).toEqual([{ failed: true }]);
			expect(await titles(owner.id)).toEqual([
				`The Assistant did not draft the scene "The Crossing". ${why}`
			]);
			expect(await draftRow(data.draftId)).toMatchObject({ status: 'failed', note: why });
		}
	});
});

describe('a chapter draft', () => {
	async function seedRun() {
		const { owner, story } = await seedStory();
		const [chapter] = await db
			.insert(chapters)
			.values({ storyId: story.id, position: 1, title: 'The River' })
			.returning();
		const draftIds: string[] = [];
		for (let i = 0; i < 3; i++) {
			const scene = await seedScene(db, story.id, { chapterId: chapter.id, globalPosition: i + 1 });
			const [draft] = await db
				.insert(assistantDrafts)
				.values({
					userId: owner.id,
					storyId: story.id,
					chapterId: chapter.id,
					sceneId: scene.id,
					position: i,
					brief: '',
					targetWords: 900
				})
				.returning();
			draftIds.push(draft.id);
		}
		const data = {
			userId: owner.id,
			storyId: story.id,
			chapterId: chapter.id,
			draftIds,
			brief: 'Ilse flees.'
		};
		return { owner, story, chapter, data };
	}
	const done = (extra: Record<string, unknown>) => ({
		outcome: 'done' as const,
		drafted: 3,
		total: 3,
		words: 2700,
		cutOff: 0,
		gone: 0,
		spentUsd: 0,
		...extra
	});
	const statuses = async (ids: string[]) => {
		const rows = await db.select().from(assistantDrafts);
		return ids.map((id) => rows.find((row) => row.id === id)?.status);
	};

	it('runs the whole chapter as one job and says how many scenes were drafted', async () => {
		const { owner, story, chapter, data } = await seedRun();
		const asked: unknown[] = [];
		const { handlers, completed } = harness({
			runChapterDraft: async (_db, opts) => {
				asked.push({ ...opts, signal: undefined });
				return done({});
			},
			runSceneDraft: async () => {
				throw new Error('a chapter draft is not a scene draft');
			}
		});
		const queued = job(data);
		await handlers.assistantDraft([queued]);

		expect(asked).toEqual([
			{
				userId: owner.id,
				storyId: story.id,
				brief: 'Ilse flees.',
				draftIds: data.draftIds,
				jobId: queued.id,
				signal: undefined
			}
		]);
		const rows = await db.select().from(notifications).where(eq(notifications.userId, owner.id));
		expect(rows.map((row) => [row.kind, row.payload])).toEqual([
			[
				'assistant_draft',
				{
					title:
						'The Assistant drafted 3 scenes in the chapter "The River". Open each scene to keep or discard its draft.',
					href: `/stories/${story.id}?draftChapter=${chapter.id}`
				}
			]
		]);
		expect(completed).toEqual([]);
	});

	it('names the chapter by its number once the run has ended (#1977)', async () => {
		const { owner, story, chapter, data } = await seedRun();
		await db.update(chapters).set({ title: null, position: 2 }).where(eq(chapters.id, chapter.id));
		const [first] = await db
			.insert(chapters)
			.values({ storyId: story.id, position: 1 })
			.returning();
		const earlier = await seedScene(db, story.id, { chapterId: first.id, globalPosition: 0 });
		const { handlers } = harness({
			// The earlier chapter's only scene is trashed while the run goes, so
			// this one moves from Chapter 2 to Chapter 1.
			runChapterDraft: async () => {
				await db.update(scenes).set({ deletedAt: new Date() }).where(eq(scenes.id, earlier.id));
				return done({});
			}
		});
		await handlers.assistantDraft([job(data)]);
		expect(await titles(owner.id)).toEqual([
			'The Assistant drafted 3 scenes in Chapter 1. Open each scene to keep or discard its draft.'
		]);
	});

	it('says why a run stopped early and what it kept', async () => {
		const { owner, data } = await seedRun();
		const results = [
			done({ drafted: 2, ended: 'stopped' }),
			done({ drafted: 1, ended: 'capped', spentUsd: 1.25, cappedNote: 'NOTE.' }),
			done({ drafted: 2, ended: 'off' }),
			done({ drafted: 2, gone: 1, cutOff: 1 }),
			done({ drafted: 0, ended: 'stopped' }),
			done({ drafted: 0, ended: 'capped', spentUsd: 0, cappedNote: 'NOTE.' }),
			done({ drafted: 0, ended: 'off' })
		];
		const count = results.length;
		const { handlers, completed } = harness({ runChapterDraft: async () => results.shift()! });
		for (let i = 0; i < count; i++) await handlers.assistantDraft([job(data)]);
		const keep = 'Open each scene to keep or discard its draft.';
		expect((await titles(owner.id)).sort()).toEqual(
			[
				`The Assistant drafted 2 of 3 scenes in the chapter "The River". You stopped it, so the rest were not drafted. ${keep}`,
				`The Assistant drafted 1 of 3 scenes in the chapter "The River". The next scene could have taken it past your spend cap, so the rest were not drafted. ${keep} NOTE. Then type /draft-chapter in the Assistant chat to ask again.`,
				`The Assistant drafted 2 of 3 scenes in the chapter "The River". The Assistant is off for this story now, so the rest were not drafted. ${keep}`,
				`The Assistant drafted 2 of 3 scenes in the chapter "The River". ${keep} 1 scene was no longer there. 1 scene stopped at the length limit, so it may end early.`,
				'The Assistant drafted no scenes in the chapter "The River". You stopped it, so nothing was kept.',
				'The Assistant drafted no scenes in the chapter "The River". The next scene could have taken it past your spend cap, so nothing was kept. NOTE. Then type /draft-chapter in the Assistant chat to ask again.',
				'The Assistant drafted no scenes in the chapter "The River". The Assistant is off for this story now, so nothing was kept.'
			].sort()
		);
		// Only the runs that drafted nothing for a reason other than Stop are
		// settled as failed.
		expect(completed.map((c) => c.data)).toEqual([{ failed: true }, { failed: true }]);
	});

	it('says which way a run ended on a scene with no text, without pointing at the endpoint', async () => {
		const { owner, data } = await seedRun();
		const note = 'Raise Longest reply for Write, then ask again.';
		const results = [
			{
				outcome: 'done' as const,
				drafted: 1,
				total: 3,
				words: 400,
				cutOff: 0,
				gone: 0,
				ended: 'empty' as const,
				spentUsd: 0,
				emptyNote: note
			},
			{
				outcome: 'done' as const,
				drafted: 0,
				total: 3,
				words: 0,
				cutOff: 0,
				gone: 0,
				ended: 'empty' as const,
				spentUsd: 0,
				emptyNote: note
			}
		];
		const { handlers, completed } = harness({ runChapterDraft: async () => results.shift()! });
		await handlers.assistantDraft([job(data)]);
		await handlers.assistantDraft([job(data)]);
		const all = await titles(owner.id);
		expect(all).toHaveLength(2);
		for (const title of all) {
			expect(title).toContain('A scene came back with no text');
			expect(title).toContain(note);
			expect(title).not.toMatch(/endpoint/i);
		}
		expect(all.some((title) => title.includes('drafted 1 of 3 scenes'))).toBe(true);
		expect(completed.map((c) => c.data)).toEqual([{ failed: true }]);
	});

	it('says nothing for a run whose drafts are gone', async () => {
		const { owner, data } = await seedRun();
		const { handlers } = harness({ runChapterDraft: async () => ({ outcome: 'missing' }) });
		await handlers.assistantDraft([job(data)]);
		expect(await titles(owner.id)).toEqual([]);
	});

	it('retries a run that failed, and ends it on the last attempt keeping what was drafted', async () => {
		const { owner, data } = await seedRun();
		await db
			.update(assistantDrafts)
			.set({ status: 'ready', textMd: 'Kept.' })
			.where(eq(assistantDrafts.id, data.draftIds[0]));
		await db
			.update(assistantDrafts)
			.set({ status: 'running' })
			.where(eq(assistantDrafts.id, data.draftIds[1]));
		const { handlers } = harness(
			{
				runChapterDraft: async () => {
					throw new Error('endpoint down');
				}
			},
			{ state: 'active', startedOn: STARTED }
		);

		await expect(handlers.assistantDraft([job(data)])).rejects.toThrow('endpoint down');
		expect(await titles(owner.id)).toEqual([]);
		// Still the retry's to write.
		expect(await statuses(data.draftIds)).toEqual(['ready', 'running', 'pending']);

		const last = { ...job(data), retryCount: 2 };
		await expect(handlers.assistantDraft([last])).rejects.toThrow('endpoint down');
		expect(await titles(owner.id)).toEqual([
			'The Assistant could not finish drafting the chapter "The River". Check the endpoint in your settings. 1 scene was drafted before that. Open each scene to keep or discard its draft.'
		]);
		expect(await statuses(data.draftIds)).toEqual(['ready', 'failed', 'discarded']);
	});

	it('ends without retrying when a retry would end the same way, settled as failed', async () => {
		const { owner, data } = await seedRun();
		const { handlers, completed } = harness({
			runChapterDraft: async () => {
				throw new ReplyRefusedError();
			}
		});
		await handlers.assistantDraft([job(data)]);
		expect(completed.map((c) => c.data)).toEqual([{ failed: true }]);
		expect(await titles(owner.id)).toEqual([
			'The Assistant did not finish drafting the chapter "The River". The model declined to write a scene.'
		]);
		expect(await statuses(data.draftIds)).toEqual(['failed', 'discarded', 'discarded']);
	});
});

describe('assistant review notices', () => {
	async function reviewTitle(outcome: () => Promise<StoryReviewResult>): Promise<string> {
		const { owner, story } = await seedStory();
		const { handlers } = harness({ reviewStoryScenes: outcome });
		await handlers.assistantReview([job({ userId: owner.id, storyId: story.id })]);
		const [title] = await titles(owner.id);
		return title;
	}

	it('says where a capped run stopped and what it spent', async () => {
		const title = await reviewTitle(async () =>
			reviewResult({ reviewed: 2, total: 5, notes: 3, capped: true, spentUsd: 1.5 })
		);
		expect(title).toBe(
			'The review of "Halden" stopped after 2 of 5 scenes, before the next request could take it past your spend cap, having spent about $1.50. Raise the cap in settings or run the review again to continue.'
		);
	});

	it('asks for a higher cap when a capped run spent nothing', async () => {
		const title = await reviewTitle(async () =>
			reviewResult({ reviewed: 0, total: 5, capped: true, spentUsd: 0 })
		);
		expect(title).toBe(
			'The review of "Halden" stopped after 0 of 5 scenes, before the next request could take it past your spend cap, having spent about $0.00. Raise the cap in settings, then run the review again.'
		);
	});

	it('says a run gave up on a failing endpoint, and how to go on', async () => {
		const title = await reviewTitle(async () =>
			reviewResult({
				reviewed: 1,
				failed: 3,
				total: 6,
				failures: [{ message: 'No answer.' }],
				stoppedFailing: true
			})
		);
		expect(title).toBe(
			'The review of "Halden" stopped after 1 of 6 scenes, because 3 in a row failed. Check the endpoint in your settings, then run the review again to continue. 3 scenes failed: No answer.'
		);
	});

	it('says summaries gave up on a failing endpoint, and settles the job as failed', async () => {
		const { owner, story } = await seedStory();
		const { handlers, completed } = harness({
			summariseStory: async () => ({ scenes: 2, chapters: 0, failed: 3, stoppedFailing: true })
		});
		await handlers.assistantSummaries([job({ userId: owner.id, storyId: story.id })]);
		expect(await titles(owner.id)).toEqual([
			'The Assistant stopped summarising "Halden", after 2 summaries, because 3 in a row failed. Check the endpoint in your settings, then run it again.'
		]);
		expect(completed.map((c) => c.data)).toEqual([{ failed: true }]);
	});

	it('says an aborted run was stopped', async () => {
		const title = await reviewTitle(async () => reviewResult({ reviewed: 1, aborted: true }));
		expect(title).toBe('The review of "Halden" was stopped before it finished.');
	});

	it('names the problem when every scene failed', async () => {
		const title = await reviewTitle(async () =>
			reviewResult({
				reviewed: 0,
				failed: 3,
				failures: [{ message: 'The endpoint did not answer.' }]
			})
		);
		expect(title).toBe('The Assistant could not review "Halden": The endpoint did not answer.');
	});

	it('counts the failed scenes after a partly successful run', async () => {
		const title = await reviewTitle(async () =>
			reviewResult({
				reviewed: 2,
				failed: 1,
				notes: 1,
				failures: [{ message: 'The endpoint did not answer.' }]
			})
		);
		expect(title).toBe(
			'The Assistant left 1 note on "Halden". 1 scene failed: The endpoint did not answer.'
		);
	});

	it('still tells the writer when the review throws', async () => {
		const title = await reviewTitle(async () => {
			throw new Error('No Assistant endpoint is configured.');
		});
		expect(title).toBe(
			'The Assistant could not review "Halden": No Assistant endpoint is configured.'
		);
	});

	it('leaves a review that could not read its progress to a retry, and says so on the last attempt (#1113)', async () => {
		const { owner, story } = await seedStory();
		const { handlers } = harness({
			reviewStoryScenes: async () => {
				throw new ReviewRunLoadError(new Error('connection reset'));
			}
		});
		const data = { userId: owner.id, storyId: story.id };

		await expect(handlers.assistantReview([job(data)])).rejects.toBeInstanceOf(ReviewRunLoadError);
		expect(await titles(owner.id)).toEqual([]);

		await handlers.assistantReview([{ ...job(data), retryCount: 2 }]);
		expect(await titles(owner.id)).toEqual([
			'The Assistant could not review "Halden": Could not read the earlier progress of this review. Try again in a moment.'
		]);
	});

	it('words a capped story continuity pass with the notes it left', async () => {
		const { owner, story } = await seedStory();
		const { handlers } = harness({
			reviewStoryContinuity: async () => ({
				scenes: 4,
				notes: 2,
				ran: true,
				capped: true,
				spentUsd: 0.25
			})
		});
		await handlers.assistantReview([
			job({ userId: owner.id, storyId: story.id, mode: 'continuity' as const })
		]);
		expect(await titles(owner.id)).toEqual([
			'The continuity pass on "Halden" stopped before the next request could take it past your spend cap, having spent about $0.25, with 2 notes left. Raise the cap in settings or run the review again to continue.'
		]);
	});

	it('tells the writer when summaries could not be written', async () => {
		const { owner, story } = await seedStory();
		const { handlers } = harness({
			summariseStory: async () => ({ scenes: 0, chapters: 0, failed: 2 })
		});
		await handlers.assistantSummaries([job({ userId: owner.id, storyId: story.id })]);
		expect(await titles(owner.id)).toEqual([
			'The Assistant could not summarise "Halden". Check the endpoint in your settings.'
		]);
	});

	it('says how many summaries came back empty or cut off, and what to change', async () => {
		const { owner, story } = await seedStory();
		const { handlers } = harness({
			summariseStory: async () => ({ scenes: 1, chapters: 0, failed: 0, unusable: 2 })
		});
		await handlers.assistantSummaries([job({ userId: owner.id, storyId: story.id })]);
		expect(await titles(owner.id)).toEqual([
			'The Assistant updated 1 summary in "Halden". 2 summaries came back empty or cut off, so nothing was kept of them. Raise Longest reply for Background work in its Tune window under Account, Assistant, then run it again.'
		]);
	});

	it('says a summaries run was stopped (#1045)', async () => {
		const { owner, story } = await seedStory();
		const { handlers } = harness({
			summariseStory: async () => ({ scenes: 1, chapters: 0, failed: 1, aborted: true })
		});
		await handlers.assistantSummaries([job({ userId: owner.id, storyId: story.id })]);
		expect(await titles(owner.id)).toEqual([
			'The Assistant stopped summarising "Halden" before it finished, after 1 summary.'
		]);
	});

	it('says so when every summary changed while it was being written', async () => {
		const { owner, story } = await seedStory();
		const { handlers } = harness({
			summariseStory: async () => ({ scenes: 0, chapters: 0, failed: 0, changed: 2 })
		});
		await handlers.assistantSummaries([job({ userId: owner.id, storyId: story.id })]);
		expect(await titles(owner.id)).toEqual([
			'"Halden" changed while the Assistant was summarising it, so nothing was saved. Run it again to bring the summaries up to date.'
		]);
	});

	it('stops a summaries run with no model chosen and settles it as failed', async () => {
		const { owner, story } = await seedStory();
		const { handlers, completed } = harness({
			summariseStory: async () => ({ scenes: 1, chapters: 0, failed: 0, noModel: true })
		});
		await handlers.assistantSummaries([job({ userId: owner.id, storyId: story.id })]);
		expect(await titles(owner.id)).toEqual([
			'No model is chosen for the Assistant, so it stopped summarising "Halden", after 1 summary. Pick one under Account, Assistant, Models per role, then run it again.'
		]);
		expect(completed).toHaveLength(1);
	});

	it('stops a summaries run with the Assistant turned off', async () => {
		const { owner, story } = await seedStory();
		const { handlers } = harness({
			summariseStory: async () => ({ scenes: 0, chapters: 0, failed: 0, disabled: true })
		});
		await handlers.assistantSummaries([job({ userId: owner.id, storyId: story.id })]);
		expect(await titles(owner.id)).toEqual([
			'The Assistant is turned off, so it stopped summarising "Halden". Switch it back on in your settings, then run it again.'
		]);
	});

	it('says where a capped summaries run stopped and what it spent', async () => {
		const { owner, story } = await seedStory();
		const { handlers } = harness({
			summariseStory: async () => ({
				scenes: 2,
				chapters: 1,
				failed: 0,
				capped: true,
				spentUsd: 0.4,
				capNotApplied: 'The cap could not be checked.'
			})
		});
		await handlers.assistantSummaries([job({ userId: owner.id, storyId: story.id })]);
		expect(await titles(owner.id)).toEqual([
			'The Assistant stopped summarising "Halden" after 3 summaries, before the next request could take it past your spend cap, having spent about $0.40. Raise the cap in settings or run it again to continue. The cap could not be checked.'
		]);
	});

	it('leaves the notice to the retry when pg-boss has already re-queued the job', async () => {
		const { owner, story } = await seedStory();
		const { handlers, sent } = harness(
			{ reviewStoryScenes: async () => reviewResult({ notes: 1 }) },
			{ state: 'retry', startedOn: STARTED }
		);
		await handlers.assistantReview([job({ userId: owner.id, storyId: story.id })]);
		expect(await titles(owner.id)).toEqual([]);
		expect(sent).toEqual([]);
	});

	it('queues the owner digest alongside the notice', async () => {
		const { owner, story } = await seedStory();
		const { handlers, sent } = harness({
			reviewStoryScenes: async () => reviewResult({ notes: 1 })
		});
		await handlers.assistantReview([job({ userId: owner.id, storyId: story.id })]);
		expect(await titles(owner.id)).toEqual(['The Assistant left 1 note on "Halden".']);
		expect(sent).toEqual([{ queue: NOTIFICATION_DIGEST_QUEUE, data: { userId: owner.id } }]);
	});
});

describe('the email queue', () => {
	function recordingSend() {
		const messages: EmailMessage[] = [];
		const sendEmail = async (_db: Database, message: EmailMessage) => {
			messages.push(message);
		};
		return { messages, sendEmail };
	}

	it('writes the link into a token email at send time', async () => {
		const me = await makeUser('me@example.com');
		const tokenId = await reserveToken(db, me.id, 'password_reset', 60);
		const { messages, sendEmail } = recordingSend();
		const { handlers } = harness({ sendEmail });

		await handlers.email([job({ tokenId, to: me.email, origin: 'https://codex.test' })]);

		expect(messages).toHaveLength(1);
		expect(messages[0].to).toBe(me.email);
		expect(messages[0].text).toMatch(/https:\/\/codex\.test\/reset-password\?token=\S+/);
	});

	it('does not send a token email whose link was revoked', async () => {
		const me = await makeUser('me@example.com');
		const tokenId = await reserveToken(db, me.id, 'email_change', 60);
		await revokeTokens(db, me.id, 'email_change');
		const { messages, sendEmail } = recordingSend();
		const { handlers } = harness({ sendEmail });

		await handlers.email([job({ tokenId, to: me.email, origin: 'https://codex.test' })]);

		expect(messages).toEqual([]);
	});

	it('sends a finished message as it is', async () => {
		const message = { to: 'me@example.com', subject: 'Hi', text: 'Body' };
		const { messages, sendEmail } = recordingSend();
		const { handlers } = harness({ sendEmail });

		await handlers.email([job(message)]);

		expect(messages).toEqual([message]);
	});
});

describe('digests are marked before they are sent', () => {
	const failingSend = async () => {
		throw new Error('SMTP is down');
	};

	it('does not resend a user digest on retry after a failed send', async () => {
		const me = await makeUser('me@example.com');
		await db.insert(notifications).values({
			userId: me.id,
			kind: 'review_activity',
			payload: { title: 'Maren commented on "Halden"' },
			emailWanted: true
		});

		const failing = harness({ sendEmail: failingSend });
		await expect(failing.handlers.notificationDigest([job({ userId: me.id })])).rejects.toThrow(
			'SMTP is down'
		);

		let sends = 0;
		const retry = harness({
			sendEmail: async () => {
				sends += 1;
			}
		});
		await retry.handlers.notificationDigest([job({ userId: me.id })]);
		expect(sends).toBe(0);
	});

	it('advances the reviewer watermark even when the send fails', async () => {
		const { owner, story } = await seedStory();
		const scene = await seedScene(db, story.id, { globalPosition: 1, bodyMd: 'Text.' });
		const [invitation] = await db
			.insert(reviewInvitations)
			.values({ storyId: story.id, createdBy: owner.id, tokenHash: 'hash' })
			.returning();
		const [guest] = await db
			.insert(reviewers)
			.values({ invitationId: invitation.id, displayName: 'Maren', email: 'maren@example.com' })
			.returning();
		const [thread] = await db
			.insert(reviewThreads)
			.values({ storyId: story.id, sceneId: scene.id })
			.returning();
		await db.insert(reviewComments).values([
			{ threadId: thread.id, authorReviewerId: guest.id, bodyMd: 'Pacing drags.' },
			{ threadId: thread.id, authorUserId: owner.id, bodyMd: 'Will tighten.' }
		]);
		expect(await buildReviewerDigest(db, guest.id, 'https://codex.test')).not.toBeNull();

		const { handlers } = harness({ sendEmail: failingSend });
		await expect(handlers.reviewerDigest([job({ reviewerId: guest.id })])).rejects.toThrow(
			'SMTP is down'
		);

		expect(await buildReviewerDigest(db, guest.id, 'https://codex.test')).toBeNull();
	});
});

describe('asset migration', () => {
	const STORAGE = {
		endpoint: 'https://s3.example.test',
		region: 'eu-1',
		bucket: 'bucket-a',
		prefix: 'codex-assets',
		accessKeyId: 'key-id',
		secretAccessKey: 'very-secret'
	};

	// One in-memory bucket per configured bucket name.
	function memoryBuckets(seed: Record<string, Record<string, string>>) {
		const buckets = new Map<string, Map<string, Buffer>>();
		for (const [name, objects] of Object.entries(seed)) {
			buckets.set(name, new Map(Object.entries(objects).map(([k, v]) => [k, Buffer.from(v)])));
		}
		const store = (config: AssetConfig): CheckableStore => {
			if (!buckets.has(config.bucket)) buckets.set(config.bucket, new Map());
			const objects = buckets.get(config.bucket)!;
			return {
				async put(key, body) {
					objects.set(key, body);
				},
				async upload(key, body) {
					const parts: Buffer[] = [];
					for await (const chunk of body) parts.push(Buffer.from(chunk));
					objects.set(key, Buffer.concat(parts));
				},
				async get(key): Promise<Readable> {
					const body = objects.get(key);
					if (!body) throw new Error(`missing object: ${key}`);
					return ReadableStream.from(body);
				},
				async has(key) {
					return objects.has(key);
				},
				async remove(key) {
					objects.delete(key);
				}
			};
		};
		return { buckets, store };
	}

	async function stashMove() {
		const owner = await makeUser('o@example.com');
		for (const key of ['codex-assets/one', 'codex-assets/two']) {
			await db.insert(assets).values({
				ownerId: owner.id,
				universeId: null,
				kind: 'inline',
				filename: 'pic.png',
				contentType: 'image/png',
				byteSize: 3,
				storageKey: key
			});
		}
		await saveAssetStorage(db, STORAGE);
		await saveAssetStorage(db, { ...STORAGE, bucket: 'bucket-b' });
		expect(await assetMigrationSource(db)).not.toBeNull();
	}

	it('keeps the stashed source when any object failed to copy', async () => {
		await stashMove();
		const { store } = memoryBuckets({ 'bucket-a': { 'codex-assets/one': 'one' } });
		const { handlers } = harness({ assetStore: store });

		await handlers.migrateAssets();

		expect(await assetMigrationResult(db)).toMatchObject({ copied: 1, failed: 1 });
		expect(await assetMigrationSource(db)).not.toBeNull();
	});

	it('copies to the new storage when this process still remembers the old one', async () => {
		await stashMove();
		const asset = `where key = 'asset-storage'`;
		const { rows } = await pool.query(`select value from app_settings ${asset}`);
		// What the worker holds when it used storage just before the change.
		await pool.query(
			`update app_settings set value = jsonb_set(value, '{bucket}', '"bucket-a"') ${asset}`
		);
		clearAssetConfigCache();
		expect(await effectiveAssetConfig(db)).toMatchObject({ bucket: 'bucket-a' });
		await pool.query(`update app_settings set value = $1 ${asset}`, [rows[0].value]);
		const { buckets, store } = memoryBuckets({
			'bucket-a': { 'codex-assets/one': 'one', 'codex-assets/two': 'two' }
		});
		const { handlers } = harness({ assetStore: store });

		await handlers.migrateAssets();

		expect(buckets.get('bucket-b')?.size).toBe(2);
	});

	it('keeps a source stashed by another change during the copy', async () => {
		await stashMove();
		const { store } = memoryBuckets({
			'bucket-a': { 'codex-assets/one': 'one', 'codex-assets/two': 'two' }
		});
		const { handlers } = harness({
			assetStore: (config: AssetConfig) => ({
				...store(config),
				async put() {
					await pool.query(
						`update app_settings set value = jsonb_set(value, '{bucket}', '"bucket-b"')
							where key = 'asset-storage-migration'`
					);
				}
			})
		});

		await handlers.migrateAssets();

		expect(await assetMigrationResult(db)).toMatchObject({ copied: 2, failed: 0 });
		expect(await assetMigrationSource(db)).toMatchObject({ bucket: 'bucket-b' });
	});

	it('clears the stashed source once everything copied', async () => {
		await stashMove();
		const { buckets, store } = memoryBuckets({
			'bucket-a': { 'codex-assets/one': 'one', 'codex-assets/two': 'two' }
		});
		const { handlers } = harness({ assetStore: store });

		await handlers.migrateAssets();

		expect(await assetMigrationResult(db)).toMatchObject({ copied: 2, failed: 0 });
		expect(await assetMigrationSource(db)).toBeNull();
		expect([...buckets.get('bucket-b')!.keys()].sort()).toEqual([
			'codex-assets/one',
			'codex-assets/two'
		]);
	});
});

describe('trash purge', () => {
	const longAgo = () => new Date(Date.now() - 365 * 86_400_000);

	it('purges trashed stories past their window and keeps recent ones', async () => {
		const { owner, universe, story: old } = await seedStory();
		const [recent] = await db
			.insert(stories)
			.values({
				universeId: universe.id,
				ownerId: owner.id,
				title: 'Recent',
				deletedAt: new Date()
			})
			.returning();
		const live = await seedStoryRow(db, owner.id, { universeId: universe.id, title: 'Live' });
		await db.update(stories).set({ deletedAt: longAgo() }).where(eq(stories.id, old.id));
		const { handlers } = harness();

		await handlers.purgeUniverses();

		const left = await db.select({ id: stories.id }).from(stories);
		expect(left.map((row) => row.id).sort()).toEqual([recent.id, live.id].sort());
	});

	it('purges a universe past its window with every story inside', async () => {
		const { universe } = await seedStory();
		await db.update(universes).set({ deletedAt: longAgo() }).where(eq(universes.id, universe.id));
		const { handlers } = harness();

		await handlers.purgeUniverses();

		expect(await db.select().from(universes)).toEqual([]);
		expect(await db.select().from(stories)).toEqual([]);
	});
});

describe('account purge', () => {
	it('keeps an account whose deletion is cancelled after the list was read, and takes the rest', async () => {
		const due = new Date(Date.now() - 60 * 60 * 1000);
		const cancelled = await makeUser('cancelled@example.com');
		const leaving = await makeUser('leaving@example.com');
		const staying = await makeUser('staying@example.com');
		await db
			.update(users)
			.set({ deletionScheduledAt: due })
			.where(inArray(users.id, [cancelled.id, leaving.id]));
		const { handlers } = harness();

		// The cancellation holds the row while the job reads its list and comes
		// to this account, then commits.
		const client = await pool.connect();
		try {
			await client.query('begin');
			await client.query('update users set deletion_scheduled_at = null where id = $1', [
				cancelled.id
			]);
			const purge = handlers.purgeAccounts();
			await waitForLock(pool);
			await client.query('commit');
			await purge;
		} finally {
			// Closed rather than reused: a failure above leaves its transaction open.
			client.release(true);
		}

		const left = (await db.select({ id: users.id }).from(users)).map((row) => row.id);
		expect(left.sort()).toEqual([cancelled.id, staying.id].sort());
	});
});

describe('account exports', () => {
	it('builds the archive, prunes the expired one and tells the owner', async () => {
		const { owner } = await seedStory();
		const values = { ownerId: owner.id, scope: 'account', format: 'zip' } as const;
		await db.insert(userExports).values({
			...values,
			status: 'ready',
			storageKey: 'exports/expired.zip',
			expiresAt: new Date(Date.now() - 1000)
		});
		const [asked] = await db.insert(userExports).values(values).returning();
		await saveAssetStorage(db, {
			endpoint: '',
			region: 'auto',
			bucket: 'exports',
			prefix: 'codex-assets',
			accessKeyId: 'key-id',
			secretAccessKey: 'very-secret'
		});
		const stored: string[] = [];
		const { handlers } = harness({
			assetStore: () =>
				({
					async upload(key: string, body: AsyncIterable<unknown>) {
						for await (const chunk of body) void chunk;
						stored.push(key);
					}
				}) as unknown as CheckableStore
		});

		await handlers.userExport([{ data: { exportId: asked.id } } as never]);

		const [row] = await db.select().from(userExports);
		expect(row).toMatchObject({ id: asked.id, status: 'ready', storageKey: stored[0] });
		expect(await db.select().from(userExports)).toHaveLength(1);
		expect(await titles(owner.id)).toEqual(['Your export is ready to download.']);
	});
});

describe('object sweep', () => {
	it('drops expired exports and queues their archives', async () => {
		const owner = await makeUser('owner@example.com');
		await db.insert(userExports).values({
			ownerId: owner.id,
			scope: 'account',
			format: 'zip',
			status: 'ready',
			storageKey: 'exports/expired.zip',
			expiresAt: new Date(Date.now() - 1000)
		});
		const { handlers } = harness();

		await handlers.sweepDeletedObjects();

		expect(await db.select().from(userExports)).toEqual([]);
		const queued = await db.select().from(pendingObjectDeletions);
		expect(queued.map((row) => row.storageKey)).toEqual(['exports/expired.zip']);
	});
});

describe('worker logs', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// Every line goes through logEvent, so the collector can parse it.
	function captureLog() {
		const lines: Record<string, unknown>[] = [];
		const record = (line: string) => lines.push(JSON.parse(line));
		vi.spyOn(console, 'log').mockImplementation(record);
		vi.spyOn(console, 'warn').mockImplementation(record);
		vi.spyOn(console, 'error').mockImplementation(record);
		return lines;
	}

	it('logs a skipped job as a structured event', async () => {
		const { story } = await seedStory();
		const other = await makeUser('other@example.com');
		const { handlers } = harness({ summariseStory: neverCalled });
		const lines = captureLog();

		await handlers.assistantSummaries([job({ userId: other.id, storyId: story.id })]);

		expect(lines).toEqual([
			expect.objectContaining({
				level: 'warn',
				event: 'assistant.summaries_skipped',
				storyId: story.id,
				userId: other.id
			})
		]);
	});

	it('logs a purge as a structured event', async () => {
		const { story } = await seedStory();
		await db
			.update(stories)
			.set({ deletedAt: new Date(Date.now() - 365 * 86_400_000) })
			.where(eq(stories.id, story.id));
		const { handlers } = harness();
		const lines = captureLog();

		await handlers.purgeUniverses();

		expect(lines).toContainEqual(
			expect.objectContaining({ level: 'info', event: 'purge.story', storyId: story.id })
		);
	});
});
