import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { asc, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { PgBoss } from 'pg-boss';
import {
	chapters,
	scenes,
	stories,
	universes,
	users,
	type ReviewRunState
} from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import type { ChatMessage, Provider } from '../../src/lib/server/llm/providers/types';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

// The review window's two choices before a background review starts (#2234,
// #2235): carry on from a run that stopped at the spend cap or start over,
// and a warning when a review already queued or running covers the same
// ground. Both come back on the estimate the window asks for. The endpoint
// and the review run against the test database; the running reviews are real
// pg-boss jobs, and only the enqueue is stubbed.

process.env.APP_SECRET = process.env.APP_SECRET || 'review-window-test-secret';

const queued = vi.hoisted(() => ({ calls: [] as Record<string, unknown>[] }));

vi.mock('#lib/server/db', async () => {
	const { default: pgModule } = await import('pg');
	const { drizzle } = await import('drizzle-orm/node-postgres');
	const schemaModule = await import('../../src/lib/server/db/schema');
	const { TEST_DATABASE_URL } = await import('./test-db');
	const testPool = new pgModule.Pool({ connectionString: TEST_DATABASE_URL });
	return { db: drizzle(testPool, { schema: schemaModule }), pool: testPool };
});
vi.mock('#lib/server/jobs', async () => {
	const { db } = (await import('#lib/server/db')) as unknown as { db: Database };
	const { findRunningAssistantJobs } = await import('../../src/lib/server/running-jobs');
	return {
		listRunningAssistantJobs: (userId: string) => findRunningAssistantJobs(db, userId),
		queueAssistantReview: async (input: Record<string, unknown>) => {
			queued.calls.push(input);
			return randomUUID();
		},
		runningJobTitle: async () => null
	};
});

const { db, pool } = (await import('#lib/server/db')) as unknown as {
	db: Database;
	pool: pg.Pool;
};
const { resetRateLimits } = await import('#lib/server/rate-limit');
const { saveAccountLlmConfig } = await import('../../src/lib/server/llm/config');
const { reviewStoryScenes } = await import('../../src/lib/server/llm/scene-review');
const {
	adoptCappedRun,
	dropCappedRuns,
	emptyReviewRun,
	loadReviewRun,
	reviewScopeKey,
	saveReviewRun
} = await import('../../src/lib/server/review-runs');
const { ASSISTANT_QUEUE_OPTIONS, ASSISTANT_REVIEW_QUEUE } =
	await import('../../src/lib/server/queues');
const reviewJobRoute = await import('../../src/routes/api/assistant/review-job/+server');

let boss: PgBoss;
let userId: string;
let universeId: string;
let storyId: string;
let sceneIds: string[];

function provider(): { provider: Provider; reviewed: string[] } {
	const reviewed: string[] = [];
	return {
		reviewed,
		provider: {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req: { messages: ChatMessage[] }) {
				const text = req.messages.map((m) => m.content).join('\n');
				const match = /Review the scene "([^"]+)"/.exec(text);
				if (match) reviewed.push(match[1]);
				return { content: 'no notes', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		}
	};
}

function post(body: object): Promise<Response> {
	const request = new Request('http://localhost/api/assistant/review-job', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
	return reviewJobRoute.POST({
		request,
		locals: { user: { id: userId } }
	} as unknown as Parameters<typeof reviewJobRoute.POST>[0]) as Promise<Response>;
}

type EstimateBody = {
	scenes: number;
	lines?: EstimateLine[];
	carryOn?: { read: number; total: number };
	running?: { title: string; areas: string; same: boolean }[];
};

async function estimate(body: object = {}): Promise<EstimateBody> {
	const response = await post({ storyId, estimate: true, ...body });
	expect(response.status).toBe(200);
	return (await response.json()) as EstimateBody;
}

// A run that stopped at the cap after reading the first `read` scenes; by
// default over the whole story's general pass.
async function seedCappedRun(
	read: number,
	jobId = randomUUID(),
	over: { scope?: string; owner?: string; state?: Partial<ReviewRunState> } = {}
): Promise<string> {
	await saveReviewRun(db, {
		jobId,
		userId: over.owner ?? userId,
		state: {
			...emptyReviewRun(),
			phase: 'scenes',
			scope: over.scope ?? reviewScopeKey({ storyId }),
			total: sceneIds.length,
			completed: sceneIds.slice(0, read),
			reviewed: read,
			capped: true,
			...over.state
		}
	});
	return jobId;
}

type EstimateLine = { label: string; tokens?: number; note?: string };

function sendReview(data: Record<string, unknown>) {
	return boss.send(ASSISTANT_REVIEW_QUEUE, { userId, ...data }, { singletonKey: randomUUID() });
}

beforeAll(async () => {
	await ensureTestDatabase();
	await migrate(db, { migrationsFolder: 'drizzle' });
	boss = new PgBoss({ connectionString: TEST_DATABASE_URL, supervise: false, schedule: false });
	boss.on('error', (error) => console.error(error));
	await boss.start();
	await boss.deleteQueue(ASSISTANT_REVIEW_QUEUE);
	await boss.createQueue(ASSISTANT_REVIEW_QUEUE, ASSISTANT_QUEUE_OPTIONS);
});

beforeEach(async () => {
	queued.calls = [];
	resetRateLimits();
	await boss.deleteAllJobs(ASSISTANT_REVIEW_QUEUE);
	await pool.query('truncate table assistant_review_runs, users cascade');
	const [user] = await db
		.insert(users)
		.values({ email: 'w@example.com', displayName: 'Wren', passwordHash: 'x', role: 'user' })
		.returning({ id: users.id });
	userId = user.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: userId, name: 'Hollow Coast' })
		.returning({ id: universes.id });
	universeId = universe.id;
	const [story] = await db
		.insert(stories)
		.values({ universeId, ownerId: userId, title: 'Saltglass' })
		.returning({ id: stories.id });
	storyId = story.id;
	for (let i = 0; i < 4; i++) {
		await db.insert(scenes).values({
			storyId,
			globalPosition: i + 1,
			title: `Scene ${i + 1}`,
			bodyMd: `Body of scene ${i + 1}.`,
			summaryMd: `Summary of scene ${i + 1}.`
		});
	}
	sceneIds = (
		await db
			.select({ id: scenes.id })
			.from(scenes)
			.where(eq(scenes.storyId, storyId))
			.orderBy(asc(scenes.globalPosition))
	).map((row) => row.id);
	await saveAccountLlmConfig(db, userId, {
		enabled: true,
		assistantName: '',
		persona: 'balanced',
		endpoint: 'https://api.example.com/v1',
		apiKey: 'sk',
		models: { reviewer: 'review-model' },
		toolCallBudget: 8
	});
});

afterAll(async () => {
	await boss.stop({ graceful: false });
	await pool.end();
});

describe('carry on or start over (#2234)', () => {
	it('reports a stopped run with its counts, and prices the choice either way', async () => {
		await seedCappedRun(3);

		const carrying = await estimate();
		expect(carrying.carryOn).toEqual({ read: 3, total: 4 });
		expect(carrying.scenes).toBe(1);

		const fresh = await estimate({ startOver: true });
		expect(fresh.carryOn).toEqual({ read: 3, total: 4 });
		expect(fresh.scenes).toBe(4);
	});

	it('offers nothing when no stopped run is on record', async () => {
		const plain = await estimate();
		expect(plain.carryOn).toBeUndefined();
		expect(plain.scenes).toBe(4);
	});

	it('offers nothing for other areas than the stopped run checked', async () => {
		await seedCappedRun(3);
		expect((await estimate({ categories: ['prose'] })).carryOn).toBeUndefined();
	});

	it('carrying on skips the scenes the stopped run read', async () => {
		await seedCappedRun(3);
		const response = await post({ storyId, categories: [] });
		expect(response.status).toBe(200);
		expect(queued.calls).toHaveLength(1);
		// The payload leaves the choice out, so the run carries on as before.
		expect(queued.calls[0].startOver).toBeUndefined();

		const { provider: p, reviewed } = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, startOver: queued.calls[0].startOver === true, jobId: randomUUID() },
			{ provider: p }
		);
		expect(reviewed).toEqual(['Scene 4']);
		expect(result.reviewed).toBe(4);
	});

	it('starting over reads every scene, and a later run does not pick the old run up', async () => {
		const capped = await seedCappedRun(3);
		const response = await post({ storyId, categories: [], startOver: true });
		expect(response.status).toBe(200);
		expect(queued.calls[0].startOver).toBe(true);

		const { provider: p, reviewed } = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, startOver: true, jobId: randomUUID() },
			{ provider: p }
		);
		expect(reviewed).toEqual(['Scene 1', 'Scene 2', 'Scene 3', 'Scene 4']);
		expect(result.reviewed).toBe(4);
		// The stopped run is dropped, not only passed over.
		expect(await loadReviewRun(db, capped)).toBeNull();
		expect(await adoptCappedRun(db, { userId, scope: reviewScopeKey({ storyId }) })).toBeNull();

		// The next review carries on by default, and finds nothing to carry on.
		expect((await estimate()).carryOn).toBeUndefined();
		const later = provider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: randomUUID() },
			{ provider: later.provider }
		);
		expect(later.reviewed).toHaveLength(4);
	});

	it('starting over also drops a continuation of the stopped run that never finished', async () => {
		const capped = await seedCappedRun(2);
		const continuation = randomUUID();
		await saveReviewRun(db, {
			jobId: continuation,
			userId,
			state: {
				...emptyReviewRun(),
				phase: 'scenes',
				scope: reviewScopeKey({ storyId }),
				completed: sceneIds.slice(0, 3),
				reviewed: 3,
				carriedForward: true
			}
		});
		const { provider: p, reviewed } = provider();
		await reviewStoryScenes(
			db,
			{ userId, storyId, startOver: true, jobId: randomUUID() },
			{ provider: p }
		);
		expect(reviewed).toHaveLength(4);
		expect(await loadReviewRun(db, capped)).toBeNull();
		expect(await loadReviewRun(db, continuation)).toBeNull();
	});

	it('a retry of a start-over job keeps its own progress', async () => {
		await seedCappedRun(3);
		const jobId = randomUUID();
		await saveReviewRun(db, {
			jobId,
			userId,
			state: {
				...emptyReviewRun(),
				phase: 'scenes',
				scope: reviewScopeKey({ storyId }),
				completed: [sceneIds[0]],
				reviewed: 1
			}
		});
		const { provider: p, reviewed } = provider();
		await reviewStoryScenes(db, { userId, storyId, startOver: true, jobId }, { provider: p });
		expect(reviewed).toEqual(['Scene 2', 'Scene 3', 'Scene 4']);
	});

	it('starting over drops only adoptable runs over its own scope, for its own writer', async () => {
		const [chapter] = await db
			.insert(chapters)
			.values({ storyId, position: 1, title: 'The Tidewall' })
			.returning({ id: chapters.id });
		const [other] = await db
			.insert(users)
			.values({ email: 'o@example.com', displayName: 'O', passwordHash: 'x', role: 'user' })
			.returning({ id: users.id });
		const target = await seedCappedRun(2);
		const survivors = [
			await seedCappedRun(2, randomUUID(), {
				scope: reviewScopeKey({ storyId, categories: ['prose'] })
			}),
			await seedCappedRun(2, randomUUID(), {
				scope: reviewScopeKey({ storyId, chapterId: chapter.id })
			}),
			await seedCappedRun(2, randomUUID(), {
				scope: reviewScopeKey({ storyId, patterns: 'chapter' })
			}),
			await seedCappedRun(2, randomUUID(), { owner: other.id }),
			// A finished run over the same scope is not one a later run adopts.
			await seedCappedRun(4, randomUUID(), { state: { phase: 'done', capped: false } })
		];

		await reviewStoryScenes(
			db,
			{ userId, storyId, startOver: true, jobId: randomUUID() },
			{ provider: provider().provider }
		);

		expect(await loadReviewRun(db, target)).toBeNull();
		for (const jobId of survivors) expect(await loadReviewRun(db, jobId)).not.toBeNull();
	});

	it("keeps the job's own row when it drops the stopped runs", async () => {
		const older = await seedCappedRun(3);
		// The job's own row is adoptable too (an unfinished continuation).
		const own = await seedCappedRun(1, randomUUID(), {
			state: { capped: false, carriedForward: true }
		});
		expect(
			await dropCappedRuns(db, { userId, scope: reviewScopeKey({ storyId }), keepJobId: own })
		).toBe(1);
		expect(await loadReviewRun(db, older)).toBeNull();
		expect(await loadReviewRun(db, own)).not.toBeNull();
	});

	it('a retry whose own row has other settings starts over and drops the stopped run', async () => {
		const older = await seedCappedRun(3);
		// The same job's earlier attempt, under settings since changed: openRun
		// sets it aside, so the retry starts over and must not delete it.
		const jobId = await seedCappedRun(1, randomUUID(), {
			state: { capped: false, carriedForward: true, settings: 'settings-before' }
		});
		const { provider: p, reviewed } = provider();
		await reviewStoryScenes(db, { userId, storyId, startOver: true, jobId }, { provider: p });

		expect(reviewed).toEqual(['Scene 1', 'Scene 2', 'Scene 3', 'Scene 4']);
		expect(await loadReviewRun(db, older)).toBeNull();
		const own = await loadReviewRun(db, jobId);
		expect(own?.completed).toHaveLength(4);
		expect(own?.settings).not.toBe('settings-before');
	});

	it('offers nothing when the stopped run kept nothing worth carrying on', async () => {
		await seedCappedRun(0);
		const body = await estimate();
		expect(body.carryOn).toBeUndefined();
		expect(body.scenes).toBe(4);
	});

	it('offers to carry on a run that read no scenes but finished a habit survey', async () => {
		await seedCappedRun(0, randomUUID(), {
			state: { phase: 'patterns', patterns: [{ key: 'unfiled', surveyed: true, patterns: [] }] }
		});
		expect((await estimate()).carryOn).toEqual({ read: 0, total: 4 });
	});

	it('leaves the habit surveys the stopped run finished out of the estimate', async () => {
		const [one, two] = await db
			.insert(chapters)
			.values([
				{ storyId, position: 1, title: 'One' },
				{ storyId, position: 2, title: 'Two' }
			])
			.returning({ id: chapters.id });
		await db.update(scenes).set({ chapterId: one.id }).where(eq(scenes.id, sceneIds[0]));
		await db.update(scenes).set({ chapterId: one.id }).where(eq(scenes.id, sceneIds[1]));
		await db.update(scenes).set({ chapterId: two.id }).where(eq(scenes.id, sceneIds[2]));
		await db.update(scenes).set({ chapterId: two.id }).where(eq(scenes.id, sceneIds[3]));
		await seedCappedRun(2, randomUUID(), {
			scope: reviewScopeKey({ storyId, patterns: 'chapter' }),
			state: { patterns: [{ key: one.id, surveyed: true, patterns: [] }] }
		});
		const habits = (body: EstimateBody) =>
			body.lines?.find((line) => line.label.includes('repeated habits'))?.tokens ?? 0;
		const fixes = (body: EstimateBody) =>
			body.lines?.some((line) => line.label === 'Fixing the habits it finds');

		const carrying = await estimate({ patterns: 'chapter' });
		const fresh = await estimate({ patterns: 'chapter', startOver: true });
		expect(carrying.carryOn).toEqual({ read: 2, total: 4 });
		expect(habits(carrying)).toBeGreaterThan(0);
		expect(habits(carrying)).toBeLessThan(habits(fresh));
		expect(fixes(carrying)).toBe(true);
	});
});

describe('a review already running over the same ground (#2235)', () => {
	it('warns about a whole-story review when a chapter of it is ticked', async () => {
		const [chapter] = await db
			.insert(chapters)
			.values({ storyId, position: 1, title: 'The Tidewall' })
			.returning({ id: chapters.id });
		await sendReview({ storyId, categories: ['mechanics', 'prose'] });

		const body = await estimate({ chapterId: chapter.id, categories: ['mechanics'] });
		expect(body.running).toEqual([
			{ title: 'Saltglass', areas: 'spelling and grammar, prose and style', same: false }
		]);
	});

	it('warns about a chapter review when the whole story is ticked', async () => {
		const [chapter] = await db
			.insert(chapters)
			.values({ storyId, position: 1, title: 'The Tidewall' })
			.returning({ id: chapters.id });
		await sendReview({ storyId, chapterId: chapter.id, categories: [] });

		const body = await estimate({ categories: ['lore'] });
		expect(body.running).toEqual([
			{ title: 'Saltglass: The Tidewall', areas: 'general notes', same: false }
		]);
	});

	it('marks the identical review, which the queue would not start twice', async () => {
		await sendReview({ storyId, categories: ['prose'] });
		const body = await estimate({ categories: ['prose'] });
		expect(body.running).toEqual([{ title: 'Saltglass', areas: 'prose and style', same: true }]);
	});

	it('shows nothing without an overlapping review', async () => {
		const [other] = await db
			.insert(stories)
			.values({ universeId, ownerId: userId, title: 'Driftwood' })
			.returning({ id: stories.id });
		const [one, two] = await db
			.insert(chapters)
			.values([
				{ storyId, position: 1, title: 'One' },
				{ storyId, position: 2, title: 'Two' }
			])
			.returning({ id: chapters.id });
		// Another story, another chapter, other areas, and a settled job.
		await sendReview({ storyId: other.id, categories: ['mechanics'] });
		await sendReview({ storyId, chapterId: one.id, categories: ['mechanics'] });
		await sendReview({ storyId, categories: ['prose'] });
		const done = await sendReview({ storyId, categories: ['mechanics', 'lore'] });
		await boss.cancel(ASSISTANT_REVIEW_QUEUE, done!);

		const body = await estimate({ chapterId: two.id, categories: ['mechanics'] });
		expect(body.running).toBeUndefined();
		expect((await estimate({ categories: ['lore'] })).running).toBeUndefined();
	});

	it('warns about a universe continuity check when lore is ticked', async () => {
		await sendReview({ universeId, categories: [], mode: 'continuity' });
		expect((await estimate({ categories: ['lore'] })).running).toEqual([
			{ title: 'Hollow Coast', areas: 'continuity between the stories', same: false }
		]);
		expect((await estimate({ categories: ['mechanics'] })).running).toBeUndefined();
	});
});
