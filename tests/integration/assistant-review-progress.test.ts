import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { asc, eq } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../../src/lib/server/db/schema';
import { reviewComments, scenes, stories, universes } from '../../src/lib/server/db/schema';
import type { Database } from '../../src/lib/server/auth';
import { ensureTestDatabase, TEST_DATABASE_URL } from './test-db';

process.env.APP_SECRET = process.env.APP_SECRET || 'review-progress-test-secret';

import type { ChatMessage, Provider } from '../../src/lib/server/llm/providers/types';
import { seedUser } from './seed';
import { saveAccountLlmConfig } from './llm-seed';

const { estimateStoryReview } = await import('../../src/lib/server/llm/estimate');
const { reviewStoryScenes, TURNED_DOWN_CAP } =
	await import('../../src/lib/server/llm/scene-review');
const {
	adoptCappedRun,
	loadReviewRun,
	saveReviewRun,
	emptyReviewRun,
	purgeReviewRuns,
	reviewScopeKey
} = await import('../../src/lib/server/review-runs');
const { createSuggestion, createThread } = await import('../../src/lib/server/review');

let pool: pg.Pool;
let db: Database;
let userId: string;
let universeId: string;

// Answers every request with plain text, recording what was asked. onRequest can
// throw to make one turn fail (the failure paths under test).
function provider(onRequest?: (messages: ChatMessage[]) => void | Promise<void>): {
	provider: Provider;
	seen: ChatMessage[][];
} {
	const seen: ChatMessage[][] = [];
	return {
		seen,
		provider: {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				seen.push(req.messages);
				await onRequest?.(req.messages);
				return { content: 'no notes', toolCalls: [] };
			},
			async listModels() {
				return [];
			}
		}
	};
}

const asked = (messages: ChatMessage[]) => messages.map((m) => m.content).join('\n');

// The instruction line that names the scene under review, so a test can fail one
// scene without matching the scene listings that ride in every request.
const reviewing = (messages: ChatMessage[], title: string) =>
	asked(messages).includes(`Review the scene "${title}"`);

beforeAll(async () => {
	await ensureTestDatabase();
	pool = new pg.Pool({ connectionString: TEST_DATABASE_URL });
	db = drizzle(pool, { schema });
	await migrate(db, { migrationsFolder: 'drizzle' });
});

beforeEach(async () => {
	await pool.query(
		'truncate table assistant_review_runs, review_suggestions, review_comments, review_threads, scenes, chapters, stories, universes, users cascade'
	);
	const user = await seedUser(db, { email: 'p@example.com', displayName: 'Pia' });
	userId = user.id;
	const [universe] = await db
		.insert(universes)
		.values({ ownerId: userId, name: 'U' })
		.returning({ id: universes.id });
	universeId = universe.id;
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
	await pool.end();
});

// Scenes carry a summary with no generated-at watermark (the writer's own), so
// nothing is stale and the summary phase is skipped unless a test asks for it.
async function seedStory(sceneCount: number, opts: { summaries?: boolean } = {}): Promise<string> {
	const [story] = await db
		.insert(stories)
		.values({ universeId, ownerId: userId, title: 'S' })
		.returning({ id: stories.id });
	for (let i = 0; i < sceneCount; i++) {
		await db.insert(scenes).values({
			storyId: story.id,
			globalPosition: i + 1,
			title: `Scene ${i + 1}`,
			bodyMd: `Body of scene ${i + 1}.`,
			summaryMd: opts.summaries === false ? null : `Summary of scene ${i + 1}.`
		});
	}
	return story.id;
}

const sceneIds = async (storyId: string) =>
	(
		await db
			.select({ id: scenes.id })
			.from(scenes)
			.where(eq(scenes.storyId, storyId))
			.orderBy(asc(scenes.globalPosition))
	).map((row) => row.id);

describe('review failures (#528)', () => {
	it('names the scene and the error for each failed pass, and reviews the rest', async () => {
		const storyId = await seedStory(3);
		const { provider: p } = provider((messages) => {
			if (reviewing(messages, 'Scene 2')) throw new Error('The endpoint refused the request.');
		});
		const result = await reviewStoryScenes(db, { userId, storyId }, { provider: p });

		expect(result.reviewed).toBe(2);
		expect(result.failed).toBe(1);
		expect(result.failures).toHaveLength(1);
		expect(result.failures[0].sceneTitle).toBe('Scene 2');
		expect(result.failures[0].message).toBe('The endpoint refused the request.');
	});

	it('stops after three scenes in a row fail, and skips the cross-scene pass (#2798)', async () => {
		const storyId = await seedStory(6);
		const { provider: p, seen } = provider((messages) => {
			if (!reviewing(messages, 'Scene 1')) throw new Error('Endpoint returned 401: no');
		});
		const result = await reviewStoryScenes(db, { userId, storyId }, { provider: p });

		expect(result).toMatchObject({ reviewed: 1, failed: 3, total: 6, stoppedFailing: true });
		expect(result.failures.at(-1)?.message).toContain('with 2 not reviewed');
		expect(seen.some((messages) => reviewing(messages, 'Scene 5'))).toBe(false);
	});

	it('carries on from a run that gave up, without reviewing its scenes again', async () => {
		const storyId = await seedStory(6);
		const down = provider((messages) => {
			if (!reviewing(messages, 'Scene 1')) throw new Error('Endpoint returned 401: no');
		});
		await reviewStoryScenes(db, { userId, storyId, jobId: 'down-1' }, { provider: down.provider });
		const up = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'down-2' },
			{ provider: up.provider }
		);
		expect(up.seen.some((messages) => reviewing(messages, 'Scene 1'))).toBe(false);
		expect(result).toMatchObject({ reviewed: 6, failed: 0, failures: [] });
		expect(result.stoppedFailing).toBeUndefined();
	});

	it('goes on past failures that are not in a row', async () => {
		const storyId = await seedStory(6);
		const { provider: p } = provider((messages) => {
			if ([1, 2, 4, 5].some((n) => reviewing(messages, `Scene ${n}`)))
				throw new Error('Endpoint returned 401: no');
		});
		const result = await reviewStoryScenes(db, { userId, storyId }, { provider: p });
		expect(result).toMatchObject({ reviewed: 2, failed: 4 });
		expect(result.stoppedFailing).toBeUndefined();
	});

	it('leaves scenes with no text out of the run and its estimate (#2799)', async () => {
		const storyId = await seedStory(2);
		await db
			.insert(scenes)
			.values({ storyId, globalPosition: 3, title: 'Scene 3', bodyMd: ' \n\u00a0\n ' });
		const { provider: p, seen } = provider();
		const result = await reviewStoryScenes(db, { userId, storyId }, { provider: p });
		expect(result).toMatchObject({ reviewed: 2, total: 2 });
		expect(seen.some((messages) => reviewing(messages, 'Scene 3'))).toBe(false);
		expect((await estimateStoryReview(db, { userId, storyId })).scenes).toBe(2);
	});

	it('records a pass that was cut short even though it did not throw', async () => {
		const storyId = await seedStory(1);
		// A budget of zero withdraws the tools before the first turn, so the pass
		// answers but is reported as stopped.
		await saveAccountLlmConfig(db, userId, {
			enabled: true,
			assistantName: '',
			persona: 'balanced',
			endpoint: 'https://api.example.com/v1',
			apiKey: 'sk',
			models: { reviewer: 'review-model' },
			toolCallBudget: 0
		});
		const { provider: p } = provider();
		const result = await reviewStoryScenes(db, { userId, storyId }, { provider: p });

		expect(result.reviewed).toBe(1);
		expect(result.failed).toBe(0);
		expect(result.failures).toHaveLength(1);
		expect(result.failures[0].message).toContain('Stopped early');
	});

	it('a cancelled run stops rather than counting the rest as failures', async () => {
		const storyId = await seedStory(3);
		const controller = new AbortController();
		const { provider: p } = provider(() => controller.abort());
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, signal: controller.signal },
			{ provider: p }
		);

		expect(result.aborted).toBe(true);
		expect(result.failed).toBe(0);
		expect(result.failures).toHaveLength(0);
	});
});

describe('review progress (#530)', () => {
	it('records the phase, the scenes done, and the failures as it runs', async () => {
		const storyId = await seedStory(2);
		const { provider: p } = provider((messages) => {
			if (reviewing(messages, 'Scene 1')) throw new Error('No route to the endpoint.');
		});
		await reviewStoryScenes(db, { userId, storyId, jobId: 'job-1' }, { provider: p });

		const run = await loadReviewRun(db, 'job-1');
		expect(run?.phase).toBe('done');
		expect(run?.total).toBe(2);
		expect(run?.completed).toHaveLength(2);
		expect(run?.reviewed).toBe(1);
		expect(run?.failed).toBe(1);
		expect(run?.failures[0].message).toBe('No route to the endpoint.');
	});

	it('is only readable by the user who started the run', async () => {
		const storyId = await seedStory(1);
		const { provider: p } = provider();
		await reviewStoryScenes(db, { userId, storyId, jobId: 'job-2' }, { provider: p });

		expect(await loadReviewRun(db, 'job-2', userId)).not.toBeNull();
		expect(await loadReviewRun(db, 'job-2', universeId)).toBeNull();
	});

	it('a retry skips the scenes the earlier attempt already handled', async () => {
		const storyId = await seedStory(2);
		const ids = await sceneIds(storyId);
		await saveReviewRun(db, {
			jobId: 'job-3',
			userId,
			state: {
				...emptyReviewRun(),
				phase: 'scenes',
				total: 2,
				completed: [ids[0]],
				reviewed: 1,
				notes: 3
			}
		});
		const { provider: p, seen } = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'job-3' },
			{ provider: p }
		);

		expect(seen).toHaveLength(1);
		expect(reviewing(seen[0], 'Scene 2')).toBe(true);
		// The first attempt's work carries over rather than being repeated.
		expect(result.reviewed).toBe(2);
		expect(result.notes).toBe(3);
	});
});

describe('summary maintenance before a review (#541)', () => {
	it('writes the missing summaries first and says so', async () => {
		const storyId = await seedStory(1, { summaries: false });
		const { provider: p } = provider();
		const result = await reviewStoryScenes(db, { userId, storyId }, { provider: p });

		expect(result.summariesRefreshed).toBe(true);
		const [scene] = await db.select({ summaryMd: scenes.summaryMd }).from(scenes);
		expect(scene.summaryMd).toBe('no notes');
	});

	it('does not enter the summary pass when every summary is current', async () => {
		const storyId = await seedStory(2);
		const { provider: p, seen } = provider();
		const result = await reviewStoryScenes(db, { userId, storyId }, { provider: p });

		expect(result.summariesRefreshed).toBeUndefined();
		// One turn per scene, and nothing else.
		expect(seen).toHaveLength(2);
	});

	it('a summary failure is reported and the review still runs', async () => {
		const storyId = await seedStory(1, { summaries: false });
		const { provider: p } = provider((messages) => {
			if (asked(messages).includes('Summarise')) throw new Error('Summary turn failed.');
		});
		const result = await reviewStoryScenes(db, { userId, storyId }, { provider: p });

		expect(result.reviewed).toBe(1);
		expect(result.failures.some((f) => f.message.includes('summar'))).toBe(true);
	});
});

describe('run rows are disposable', () => {
	it('sweeps progress older than the retention window and keeps the rest', async () => {
		await saveReviewRun(db, { jobId: 'old-1', userId, state: emptyReviewRun() });
		await saveReviewRun(db, { jobId: 'new-1', userId, state: emptyReviewRun() });
		await pool.query(
			"update assistant_review_runs set updated_at = now() - interval '31 days' where job_id = 'old-1'"
		);

		expect(await purgeReviewRuns(db)).toBe(1);
		expect(await loadReviewRun(db, 'old-1')).toBeNull();
		expect(await loadReviewRun(db, 'new-1')).not.toBeNull();
	});
});

describe('resuming a run', () => {
	it('clears the stop flags of the earlier attempt', async () => {
		const storyId = await seedStory(1);
		await saveReviewRun(db, {
			jobId: 'resume-1',
			userId,
			state: { ...emptyReviewRun(), aborted: true, capped: true, spentUsd: 4 }
		});
		const { provider: p } = provider();
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'resume-1' },
			{ provider: p }
		);

		expect(result.aborted).toBeUndefined();
		expect(result.capped).toBeUndefined();
		const run = await loadReviewRun(db, 'resume-1');
		expect(run?.aborted).toBe(false);
		expect(run?.capped).toBe(false);
		expect(run?.spentUsd).toBe(0);
	});

	it('does not list the summary failure of the earlier attempt twice', async () => {
		const storyId = await seedStory(1, { summaries: false });
		const failing = provider((messages) => {
			if (asked(messages).includes('Summarise')) throw new Error('Summary turn failed.');
		});
		await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'twice-1' },
			{ provider: failing.provider }
		);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'twice-1' },
			{ provider: failing.provider }
		);

		const summaryFailures = result.failures.filter((f) => f.message.includes('summar'));
		expect(summaryFailures).toHaveLength(1);
	});

	// #1143: the reviewed-at stamp and updated_at come from one clock and are
	// compared at full precision. A redone scene's earlier notes stay in the
	// count: they are still open, and the new pass only counts notes it adds.
	it('reviews again a scene edited just after its pass, and keeps its notes', async () => {
		const storyId = await seedStory(2);
		const [first, second] = await sceneIds(storyId);
		const { rows } = await pool.query<{ at: string }>(`select clock_timestamp()::text as at`);
		const stamp = rows[0].at;
		// Less than a millisecond after the stamp: a JS Date comparison reads it
		// as the same time.
		await pool.query(
			`update scenes set updated_at = $1::timestamptz + interval '200 microseconds' where id = $2`,
			[stamp, first]
		);
		await pool.query(
			`update scenes set updated_at = $1::timestamptz - interval '1 second' where id = $2`,
			[stamp, second]
		);
		await saveReviewRun(db, {
			jobId: 'capped-1143',
			userId,
			state: {
				...emptyReviewRun(),
				scope: 'scope-1143',
				capped: true,
				completed: [first, second],
				reviewed: 2,
				notes: 5,
				reviewedAt: { [first]: stamp, [second]: stamp }
			}
		});

		const adopted = await adoptCappedRun(db, { userId, scope: 'scope-1143' });

		expect(adopted?.completed).toEqual([second]);
		expect(adopted?.reviewed).toBe(1);
		expect(adopted?.notes).toBe(5);
	});

	// #1658: the run keys itself on the settings it read when it opened, so every
	// scene must follow those, not an edit made part-way through.
	it('states the same preferences to every scene when they change mid-run', async () => {
		const storyId = await seedStory(2);
		await db
			.update(stories)
			.set({ assistantNotes: 'Keep the serial commas.' })
			.where(eq(stories.id, storyId));
		const { provider: p, seen } = provider(async (messages) => {
			if (reviewing(messages, 'Scene 1'))
				await db
					.update(stories)
					.set({ assistantNotes: 'Drop the serial commas.' })
					.where(eq(stories.id, storyId));
		});
		await reviewStoryScenes(
			db,
			{ userId, storyId, categories: ['prose'], jobId: 'mid-run-1' },
			{ provider: p }
		);

		const second = seen.find((messages) => reviewing(messages, 'Scene 2'));
		expect(second && asked(second)).toContain('Keep the serial commas.');
		expect(second && asked(second)).not.toContain('Drop the serial commas.');
	});

	it('a retry of the same job under changed settings reviews every scene again', async () => {
		const storyId = await seedStory(2);
		const [first] = await sceneIds(storyId);
		await saveReviewRun(db, {
			jobId: 'retry-1658',
			userId,
			state: {
				...emptyReviewRun(),
				phase: 'scenes',
				total: 2,
				completed: [first],
				reviewed: 1,
				settings: 'old-settings'
			}
		});
		const { provider: p, seen } = provider();
		await reviewStoryScenes(db, { userId, storyId, jobId: 'retry-1658' }, { provider: p });

		expect(seen.filter((messages) => reviewing(messages, 'Scene 1'))).toHaveLength(1);
		expect((await loadReviewRun(db, 'retry-1658'))?.settings).not.toBe('old-settings');
	});
});

// A reviewer with a fixed list of comments to leave on one scene. Each round it
// stages up to perRound of them, skipping the ones its prompt lists as already
// open and the ones it called for earlier in the same pass, and answers once
// none are left. passes holds the first request of each pass. onRequest sees
// each request with the number of passes so far, and may throw to fail it.
function noteReviewer(
	sceneId: string,
	wanted: string[],
	perRound: number,
	onRequest?: (
		req: { toolChoice?: 'none'; messages: ChatMessage[] },
		passes: number
	) => void | Promise<void>
): { provider: Provider; passes: ChatMessage[][] } {
	const passes: ChatMessage[][] = [];
	let call = 0;
	return {
		passes,
		provider: {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				if (!req.messages.some((m) => m.role === 'assistant')) passes.push(req.messages);
				await onRequest?.(req, passes.length);
				const prompt = req.messages
					.filter((m) => m.role === 'user')
					.map((m) => m.content)
					.join('\n');
				const called = new Set(
					req.messages.flatMap((m) =>
						(m.toolCalls ?? []).map((c) => JSON.parse(c.arguments).comment as string)
					)
				);
				const next = wanted
					.filter((note) => !prompt.includes(`[comment] ${note}`) && !called.has(note))
					.slice(0, perRound);
				return {
					content: next.length ? '' : 'Done.',
					toolCalls: next.map((comment) => ({
						id: `c${++call}`,
						name: 'leave_comment',
						arguments: JSON.stringify({ sceneId, comment })
					}))
				};
			},
			async listModels() {
				return [];
			}
		}
	};
}

const notesList = (count: number) =>
	Array.from({ length: count }, (_, i) => `Note ${String(i + 1).padStart(3, '0')}.`);

const stagedComments = async () =>
	(
		await db
			.select({ body: reviewComments.bodyMd })
			.from(reviewComments)
			.where(eq(reviewComments.assistant, true))
	)
		.map((row) => row.body)
		.sort();

describe('the tool budget of a scene pass (#2187)', () => {
	const note = (storyId: string, sceneId: string, body: string) =>
		createThread(db, { storyId, sceneId, anchor: null, author: { assistant: true }, body });
	const resolveNote = (body: string) =>
		pool.query(
			`update review_threads set resolved_at = now() where id in
				(select thread_id from review_comments where body_md = $1)`,
			[body]
		);
	const rejectedEdit = async (storyId: string, sceneId: string, replacement = 'Text') => {
		const edit = await createSuggestion(db, {
			storyId,
			sceneId,
			author: { assistant: true },
			range: { start: 0, end: 4 },
			replacement
		});
		if (!edit.ok) throw new Error(edit.reason);
		await pool.query(`update review_suggestions set status = 'rejected' where id = $1`, [
			edit.suggestionId
		]);
	};
	const dbNow = async (offset = '0 seconds') =>
		(
			await pool.query<{ at: string }>(`select (clock_timestamp() - $1::interval)::text as at`, [
				offset
			])
		).rows[0].at;

	it('gives a full review room for each area it checks', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		// More calls than one area's 64, fewer than three areas' worth.
		const wanted = notesList(100);
		const { provider: p, passes } = noteReviewer(sceneId, wanted, 10);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, categories: ['mechanics', 'prose', 'lore'] },
			{ provider: p }
		);

		expect(passes).toHaveLength(1);
		expect(result.failures).toEqual([]);
		expect(result.notes).toBe(100);
		expect(await stagedComments()).toEqual(wanted);
	});

	it('reviews a scene again from its staged notes when a pass stops on the budget', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		// The sparing pass runs on the account's 8 calls; 12 notes take two passes.
		const wanted = notesList(12);
		const { provider: p, passes } = noteReviewer(sceneId, wanted, 4);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'budget-1' },
			{ provider: p }
		);

		expect(passes).toHaveLength(2);
		expect(asked(passes[0])).not.toContain('ran out of tool calls');
		expect(asked(passes[1])).toContain('ran out of tool calls');
		expect(asked(passes[1])).toContain(`[comment] ${wanted[0]}`);
		expect(await stagedComments()).toEqual(wanted);
		expect(result.failures).toEqual([]);
		expect(result.reviewed).toBe(1);
		expect(result.notes).toBe(12);
		const run = await loadReviewRun(db, 'budget-1');
		expect(run?.completed).toEqual([sceneId]);
		expect(run?.budgetStops).toEqual({});
		// Finished without a stop, so nothing is left to carry.
		expect(run?.stopSequenceStart).toEqual({});
	});

	it('a continuation carries on with a scene that stopped on the budget', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const wanted = notesList(12);
		for (const body of wanted.slice(0, 8)) {
			await createThread(db, { storyId, sceneId, anchor: null, author: { assistant: true }, body });
		}
		// A capped run whose only scene had one pass stop on the budget.
		await saveReviewRun(db, {
			jobId: 'budget-capped',
			userId,
			state: {
				...emptyReviewRun(),
				scope: reviewScopeKey({ storyId }),
				phase: 'scenes',
				total: 1,
				capped: true,
				notes: 8,
				budgetStops: { [sceneId]: 1 }
			}
		});
		const { provider: p, passes } = noteReviewer(sceneId, wanted, 4);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'budget-next' },
			{ provider: p }
		);

		expect(passes).toHaveLength(1);
		expect(await stagedComments()).toEqual(wanted);
		expect(result.failures).toEqual([]);
		expect(result.reviewed).toBe(1);
		expect(result.notes).toBe(12);
	});

	it('stops reviewing a scene again after three passes and reports it as stopped', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const { provider: p, passes } = noteReviewer(sceneId, notesList(100), 4);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'budget-bound' },
			{ provider: p }
		);

		expect(passes).toHaveLength(3);
		expect(result.notes).toBe(24);
		expect(result.reviewed).toBe(1);
		expect(result.failures).toHaveLength(1);
		expect(result.failures[0].message).toContain('Stopped early');
		expect((await loadReviewRun(db, 'budget-bound'))?.completed).toEqual([sceneId]);
	});

	it('keeps the bound across a continuation', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		await saveReviewRun(db, {
			jobId: 'bound-capped',
			userId,
			state: {
				...emptyReviewRun(),
				scope: reviewScopeKey({ storyId }),
				phase: 'scenes',
				total: 1,
				capped: true,
				budgetStops: { [sceneId]: 2 }
			}
		});
		const { provider: p, passes } = noteReviewer(sceneId, notesList(100), 4);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'bound-next' },
			{ provider: p }
		);

		expect(passes).toHaveLength(1);
		expect(result.failures[0].message).toContain('Stopped early');
	});

	it('does not repeat a pass that stopped on the budget without staging anything', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		let passes = 0;
		let call = 0;
		const p: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				if (!req.messages.some((m) => m.role === 'assistant')) passes += 1;
				// Reads, never a note, until the budget runs out.
				return {
					content: '',
					toolCalls: Array.from({ length: 4 }, () => ({
						id: `r${++call}`,
						name: 'get_scene',
						arguments: JSON.stringify({ sceneId })
					}))
				};
			},
			async listModels() {
				return [];
			}
		};
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'budget-empty' },
			{ provider: p }
		);

		expect(passes).toBe(1);
		expect(result.notes).toBe(0);
		expect(result.failures[0].message).toContain('Stopped early');
		expect((await loadReviewRun(db, 'budget-empty'))?.completed).toEqual([sceneId]);
	});

	it('a cancel between passes leaves the scene unfinished with its count saved', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const controller = new AbortController();
		// Cancelled during the first pass's last request, after its notes.
		const { provider: p, passes } = noteReviewer(sceneId, notesList(100), 4, (req) => {
			if (req.toolChoice === 'none') controller.abort();
		});
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'budget-abort', signal: controller.signal },
			{ provider: p }
		);

		expect(passes).toHaveLength(1);
		expect(result.aborted).toBe(true);
		expect(result.notes).toBe(8);
		const run = await loadReviewRun(db, 'budget-abort');
		expect(run?.completed).toEqual([]);
		expect(run?.budgetStops).toEqual({ [sceneId]: 1 });
		expect(run?.stopSequenceStart).toEqual({ [sceneId]: run?.reviewedAt?.[sceneId] });
		expect(run?.notes).toBe(8);
	});

	it('a retry of the same job resumes a scene at its saved count', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const wanted = notesList(100);
		// When the stopped pass read the scene, before it staged its notes.
		const { rows } = await pool.query<{ at: string }>(`select clock_timestamp()::text as at`);
		for (const body of wanted.slice(0, 8)) {
			await createThread(db, { storyId, sceneId, anchor: null, author: { assistant: true }, body });
		}
		await saveReviewRun(db, {
			jobId: 'budget-retry',
			userId,
			state: {
				...emptyReviewRun(),
				scope: reviewScopeKey({ storyId }),
				phase: 'scenes',
				total: 1,
				notes: 8,
				reviewedAt: { [sceneId]: rows[0].at },
				budgetStops: { [sceneId]: 1 }
			}
		});
		const { provider: p, passes } = noteReviewer(sceneId, wanted, 4);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'budget-retry' },
			{ provider: p }
		);

		// Passes two and three of three, the first of them told to carry on.
		expect(passes).toHaveLength(2);
		expect(asked(passes[0])).toContain('ran out of tool calls');
		expect(result.notes).toBe(24);
		expect(result.failures[0].message).toContain('Stopped early');
		expect(await stagedComments()).toEqual(wanted.slice(0, 24));
	});

	it('a pass that fails after a stopped one keeps the count and lists the scene', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const { provider: p, passes } = noteReviewer(sceneId, notesList(100), 4, (_req, count) => {
			if (count >= 2) throw new Error('The endpoint refused the request.');
		});
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'budget-throw' },
			{ provider: p }
		);

		// The gateway may resend the failed request, so the second pass can be
		// asked more than once.
		expect(passes.length).toBeGreaterThanOrEqual(2);
		expect(result.failed).toBe(1);
		expect(result.reviewed).toBe(0);
		expect(result.notes).toBe(8);
		expect(result.failures[0].message).toBe('The endpoint refused the request.');
		const run = await loadReviewRun(db, 'budget-throw');
		expect(run?.failedScenes).toEqual([sceneId]);
		expect(run?.completed).toEqual([sceneId]);
		// No edit happened, so the failure does not start the count over.
		expect(run?.budgetStops).toEqual({ [sceneId]: 1 });
		expect(run?.stopSequenceStart).toEqual({ [sceneId]: run?.reviewedAt?.[sceneId] });
	});

	it('a continuation after a pass that failed after a stop carries on at that count', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const failing = noteReviewer(sceneId, notesList(100), 4, (_req, count) => {
			if (count >= 2) throw new Error('The endpoint refused the request.');
		});
		await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'chain-throw' },
			{ provider: failing.provider }
		);
		// As if the spend cap had then stopped the run at a later scene, so the
		// next review over the same scope continues it.
		await pool.query(
			`update assistant_review_runs set state = jsonb_set(state, '{capped}', 'true') where job_id = $1`,
			['chain-throw']
		);

		const adopted = await adoptCappedRun(db, { userId, scope: reviewScopeKey({ storyId }) });
		expect(adopted?.completed).toEqual([]);
		expect(adopted?.budgetStops).toEqual({ [sceneId]: 1 });
		expect(adopted?.reviewedAt?.[sceneId]).toBeDefined();

		const { provider: p, passes } = noteReviewer(sceneId, notesList(100), 4);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'chain-next' },
			{ provider: p }
		);

		// Passes two and three of three, the first told to carry on.
		expect(passes).toHaveLength(2);
		expect(asked(passes[0])).toContain('ran out of tool calls');
		expect(result.failed).toBe(0);
		expect(result.failures[0].message).toContain('Stopped early');
	});

	it('a continuation drops the sequence start of a scene that stays done', async () => {
		const storyId = await seedStory(2);
		const [done, edited] = await sceneIds(storyId);
		const stamp = await dbNow();
		await pool.query(
			`update scenes set updated_at = $1::timestamptz - interval '1 second' where id = $2`,
			[stamp, done]
		);
		await pool.query(
			`update scenes set updated_at = $1::timestamptz + interval '1 second' where id = $2`,
			[stamp, edited]
		);
		// Both ended on a stopped pass (stopped early) and were marked done.
		await saveReviewRun(db, {
			jobId: 'done-stamps',
			userId,
			state: {
				...emptyReviewRun(),
				scope: 'scope-done-stamps',
				capped: true,
				completed: [done, edited],
				reviewed: 2,
				reviewedAt: { [done]: stamp, [edited]: stamp },
				stopSequenceStart: { [done]: stamp, [edited]: stamp }
			}
		});

		const adopted = await adoptCappedRun(db, { userId, scope: 'scope-done-stamps' });

		expect(adopted?.completed).toEqual([done]);
		// The edited scene is reviewed again and still lists what was turned down.
		expect(adopted?.stopSequenceStart).toEqual({ [edited]: stamp });
	});

	it('a continuation retries a failed scene at its count and shows its turned-down notes', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const stamp = await dbNow();
		// What the stopped pass left: one note still open, one resolved since,
		// and a rejected edit.
		await note(storyId, sceneId, 'Note 001.');
		await note(storyId, sceneId, 'The gate is open here.');
		await resolveNote('The gate is open here.');
		await rejectedEdit(storyId, sceneId);
		await saveReviewRun(db, {
			jobId: 'failed-capped',
			userId,
			state: {
				...emptyReviewRun(),
				scope: reviewScopeKey({ storyId }),
				phase: 'scenes',
				total: 1,
				capped: true,
				completed: [sceneId],
				failed: 1,
				failedScenes: [sceneId],
				reviewedAt: { [sceneId]: stamp },
				budgetStops: { [sceneId]: 1 },
				stopSequenceStart: { [sceneId]: stamp }
			}
		});
		const { provider: p, passes } = noteReviewer(sceneId, notesList(100), 4);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'failed-next' },
			{ provider: p }
		);

		// Passes two and three of three, not a fresh three.
		expect(passes).toHaveLength(2);
		const first = asked(passes[0]);
		expect(first).toContain('ran out of tool calls');
		expect(first).toContain('- [comment] The gate is open here.');
		expect(first).toContain('- [suggested edit] replace "Body" with "Text"');
		expect(first).not.toContain('already strong');
		expect(result.failures[0].message).toContain('Stopped early');
	});

	it('a continuation starts the count over for a scene edited since its stopped pass', async () => {
		const storyId = await seedStory(2);
		const [edited, untouched] = await sceneIds(storyId);
		const { rows } = await pool.query<{ at: string }>(`select clock_timestamp()::text as at`);
		const stamp = rows[0].at;
		await pool.query(
			`update scenes set updated_at = $1::timestamptz + interval '1 second' where id = $2`,
			[stamp, edited]
		);
		await pool.query(
			`update scenes set updated_at = $1::timestamptz - interval '1 second' where id = $2`,
			[stamp, untouched]
		);
		await saveReviewRun(db, {
			jobId: 'budget-edited',
			userId,
			state: {
				...emptyReviewRun(),
				scope: 'scope-2187',
				capped: true,
				reviewedAt: { [edited]: stamp, [untouched]: stamp },
				budgetStops: { [edited]: 2, [untouched]: 1 },
				stopSequenceStart: { [edited]: stamp, [untouched]: stamp }
			}
		});

		const adopted = await adoptCappedRun(db, { userId, scope: 'scope-2187' });

		expect(adopted?.budgetStops).toEqual({ [untouched]: 1 });
		// The start of the sequence outlives the reset.
		expect(adopted?.stopSequenceStart).toEqual({ [edited]: stamp, [untouched]: stamp });
	});

	it('an edit after a stop still shows the turned-down notes to a fresh full-budget pass', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const stamp = await dbNow();
		await note(storyId, sceneId, 'The gate is open here.');
		await resolveNote('The gate is open here.');
		await rejectedEdit(storyId, sceneId);
		// Put back while it held the writer's own wording: the proposal is what
		// was turned down.
		await pool.query(
			`update review_suggestions set replacement = 'Wording', proposed_replacement = 'Text'
			 where scene_id = $1`,
			[sceneId]
		);
		// The writer edits the scene after the stopped passes.
		await pool.query(
			`update scenes set updated_at = $1::timestamptz + interval '1 second' where id = $2`,
			[stamp, sceneId]
		);
		await saveReviewRun(db, {
			jobId: 'edited-capped',
			userId,
			state: {
				...emptyReviewRun(),
				scope: reviewScopeKey({ storyId, categories: ['mechanics', 'prose'] }),
				phase: 'scenes',
				total: 1,
				capped: true,
				reviewedAt: { [sceneId]: stamp },
				budgetStops: { [sceneId]: 2 },
				stopSequenceStart: { [sceneId]: stamp }
			}
		});
		const wanted = notesList(100);
		const { provider: p, passes } = noteReviewer(sceneId, wanted, 10);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, categories: ['mechanics', 'prose'], jobId: 'edited-next' },
			{ provider: p }
		);

		// Two areas' 128 calls, so one pass stages all 100.
		expect(passes).toHaveLength(1);
		expect(result.notes).toBe(100);
		expect(result.failures).toEqual([]);
		const first = asked(passes[0]);
		expect(first).not.toContain('ran out of tool calls');
		expect(first).toContain('The writer rejected or resolved these notes');
		expect(first).toContain('- [comment] The gate is open here.');
		expect(first).toContain('- [suggested edit] replace "Body" with "Text"');
		expect(first).not.toContain('Wording');
		expect(first).not.toContain('already strong');
		const run = await loadReviewRun(db, 'edited-next');
		expect(run?.budgetStops ?? {}).toEqual({});
		expect(run?.stopSequenceStart).toEqual({});
	});

	it('lists only the newest turned-down notes of each kind', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const count = TURNED_DOWN_CAP + 5;
		const stamp = await dbNow('2 hours');
		await pool.query(
			`update scenes set updated_at = $1::timestamptz - interval '1 second' where id = $2`,
			[stamp, sceneId]
		);
		const label = (i: number) => String(i).padStart(2, '0');
		for (let i = 1; i <= count; i++) {
			await note(storyId, sceneId, `Gone ${label(i)}.`);
			await rejectedEdit(storyId, sceneId, `Edit ${label(i)}`);
		}
		await pool.query(`update review_threads set resolved_at = now()`);
		// Number i staged i minutes after the first, all after the stamp, so the
		// order is certain.
		await pool.query(
			`update review_threads t set created_at = now() - make_interval(mins => $1 - substring(c.body_md from 'Gone ([0-9]+)')::int)
				from review_comments c where c.thread_id = t.id`,
			[count]
		);
		await pool.query(
			`update review_suggestions set created_at = now() - make_interval(mins => $1 - substring(replacement from 'Edit ([0-9]+)')::int)`,
			[count]
		);
		await saveReviewRun(db, {
			jobId: 'cap-turned-down',
			userId,
			state: {
				...emptyReviewRun(),
				scope: reviewScopeKey({ storyId }),
				phase: 'scenes',
				total: 1,
				reviewedAt: { [sceneId]: stamp },
				budgetStops: { [sceneId]: 1 },
				stopSequenceStart: { [sceneId]: stamp }
			}
		});
		const { provider: p, passes } = noteReviewer(sceneId, [], 4);
		await reviewStoryScenes(db, { userId, storyId, jobId: 'cap-turned-down' }, { provider: p });

		const prompt = asked(passes[0]);
		for (let i = 1; i <= count; i++) {
			const listed = i > count - TURNED_DOWN_CAP;
			expect(prompt.includes(`[comment] Gone ${label(i)}.`)).toBe(listed);
			expect(prompt.includes(`with "Edit ${label(i)}"`)).toBe(listed);
		}
	});

	it('carries every open note when the window is unknown, shorter if needed', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const count = 200;
		const label = (i: number) => String(i).padStart(3, '0');
		const long = ' and more'.repeat(25);
		for (let i = 1; i <= count; i++) {
			await note(storyId, sceneId, `Open ${label(i)}.${long}`);
		}
		const { provider: p, passes } = noteReviewer(sceneId, [], 4);
		await reviewStoryScenes(db, { userId, storyId }, { provider: p });

		const prompt = asked(passes[0]);
		for (let i = 1; i <= count; i++) {
			expect(prompt).toContain(`[comment] Open ${label(i)}.`);
		}
	});

	it('lists the open notes shorter, then only the newest, on a small window', async () => {
		await pool.query(
			`update connection_profiles set models = '{"review-model":{"contextManual":8000}}'::jsonb
			 where id = (select assistant_profile_id from users where id = $1)`,
			[userId]
		);
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const count = 60;
		const label = (i: number) => String(i).padStart(2, '0');
		const long = ' and more'.repeat(30);
		for (let i = 1; i <= count; i++) {
			await note(storyId, sceneId, `Open ${label(i)}.${long}`);
		}
		// Number i staged i minutes after the first, so the order is certain.
		await pool.query(
			`update review_comments set created_at = now() - make_interval(mins => 100 - substring(body_md from 'Open ([0-9]+)')::int)`
		);
		const { provider: p, passes } = noteReviewer(sceneId, [], 4);
		await reviewStoryScenes(db, { userId, storyId }, { provider: p });

		const prompt = asked(passes[0]);
		const marks = Array.from({ length: count }, (_, i) => `[comment] Open ${label(i + 1)}.`);
		const listed = marks.map((mark) => prompt.includes(mark));
		const first = listed.indexOf(true);
		// The oldest are left out, and from the first listed on every newer one is
		// there, oldest first, each in the shorter line.
		expect(first).toBeGreaterThan(0);
		expect(listed.slice(first).every(Boolean)).toBe(true);
		const at = marks.slice(first).map((mark) => prompt.indexOf(mark));
		expect(at).toEqual([...at].sort((a, b) => a - b));
		expect(prompt).not.toContain(`Open ${label(count)}.${long.slice(0, 200)}`);
	});

	it('still resumes a row saved before the sequence start was kept', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const stamp = await dbNow();
		await note(storyId, sceneId, 'The gate is open here.');
		await resolveNote('The gate is open here.');
		await saveReviewRun(db, {
			jobId: 'old-row',
			userId,
			state: {
				...emptyReviewRun(),
				scope: reviewScopeKey({ storyId }),
				phase: 'scenes',
				total: 1,
				reviewedAt: { [sceneId]: stamp },
				budgetStops: { [sceneId]: 1 }
			}
		});
		const { provider: p, passes } = noteReviewer(sceneId, notesList(12), 4);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'old-row' },
			{ provider: p }
		);

		// Passes two and three; the turned-down notes are listed from the
		// reviewed-at stamp instead.
		expect(passes).toHaveLength(2);
		expect(asked(passes[0])).toContain('- [comment] The gate is open here.');
		expect(result.failures).toEqual([]);
		expect(await stagedComments()).toHaveLength(13);
	});

	it("gives a later pass of a full review one area's budget", async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const wanted = notesList(300);
		const { provider: p, passes } = noteReviewer(sceneId, wanted, 10);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, categories: ['mechanics', 'prose', 'lore'] },
			{ provider: p }
		);

		// 192 notes, then 64, then the last 44.
		expect(passes).toHaveLength(3);
		expect(result.notes).toBe(300);
		expect(result.failures).toEqual([]);
	});

	it("uses the account's lookups per review area for every pass (#2219)", async () => {
		// Lookups per reply at 1, so each pass's budget can only come from the
		// lookups per area.
		await saveAccountLlmConfig(db, userId, { reviewAreaBudget: 20, toolCallBudget: 1 });
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const { provider: p, passes } = noteReviewer(sceneId, notesList(120), 10);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, categories: ['mechanics', 'prose', 'lore'] },
			{ provider: p }
		);

		// 3 x 20 notes, then 20, then 20, and the scene is stopped early.
		expect(passes).toHaveLength(3);
		expect(result.notes).toBe(100);
		expect(result.failures).toHaveLength(1);
		expect(result.failures[0].message).toContain('Stopped early');
	});

	it('holds a large lookups per review area to the 200 ceiling', async () => {
		await saveAccountLlmConfig(db, userId, { reviewAreaBudget: 100 });
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const { provider: p, passes } = noteReviewer(sceneId, notesList(280), 10);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, categories: ['mechanics', 'prose', 'lore'] },
			{ provider: p }
		);

		// 200 of the asked-for 300, then the last 80 within one area's 100 (at
		// 64 per area it would take three passes).
		expect(passes).toHaveLength(2);
		expect(result.notes).toBe(280);
		expect(result.failures).toEqual([]);
	});

	it('a retry of the same job starts the count over for a scene edited since', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const { rows } = await pool.query<{ at: string }>(`select clock_timestamp()::text as at`);
		const stamp = rows[0].at;
		await pool.query(
			`update scenes set updated_at = $1::timestamptz + interval '1 second' where id = $2`,
			[stamp, sceneId]
		);
		await saveReviewRun(db, {
			jobId: 'budget-retry-edited',
			userId,
			state: {
				...emptyReviewRun(),
				scope: reviewScopeKey({ storyId }),
				phase: 'scenes',
				total: 1,
				reviewedAt: { [sceneId]: stamp },
				budgetStops: { [sceneId]: 2 }
			}
		});
		const wanted = notesList(12);
		const { provider: p, passes } = noteReviewer(sceneId, wanted, 4);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'budget-retry-edited' },
			{ provider: p }
		);

		// A fresh first pass, then one that carries on, as for a new scene.
		expect(passes).toHaveLength(2);
		expect(asked(passes[0])).not.toContain('ran out of tool calls');
		expect(asked(passes[1])).toContain('ran out of tool calls');
		expect(result.failures).toEqual([]);
		expect(await stagedComments()).toEqual(wanted);
	});

	it('after a stop, keeps the cut budget and lists only the stopped passes dismissed notes', async () => {
		const storyId = await seedStory(2);
		const [sceneId, other] = await sceneIds(storyId);
		const note = (id: string, body: string) =>
			createThread(db, { storyId, sceneId: id, anchor: null, author: { assistant: true }, body });
		const resolve = (body: string) =>
			pool.query(
				`update review_threads set resolved_at = now() where id in
					(select thread_id from review_comments where body_md = $1)`,
				[body]
			);
		// From an earlier run: one still open, one resolved.
		await note(sceneId, 'Older open note.');
		await note(sceneId, 'Older resolved note.');
		await resolve('Older resolved note.');
		const { rows } = await pool.query<{ at: string }>(`select clock_timestamp()::text as at`);
		const stamp = rows[0].at;
		// What the stopped pass left, all dismissed since, and a note elsewhere.
		await note(sceneId, 'The gate is open here.');
		await resolve('The gate is open here.');
		const edit = await createSuggestion(db, {
			storyId,
			sceneId,
			author: { assistant: true },
			range: { start: 0, end: 4 },
			replacement: 'Text'
		});
		if (!edit.ok) throw new Error(edit.reason);
		await pool.query(`update review_suggestions set status = 'rejected' where id = $1`, [
			edit.suggestionId
		]);
		await note(other, 'Other scene note.');
		await resolve('Other scene note.');
		await saveReviewRun(db, {
			jobId: 'dismissed-capped',
			userId,
			state: {
				...emptyReviewRun(),
				scope: reviewScopeKey({ storyId, categories: ['mechanics', 'prose'] }),
				phase: 'scenes',
				total: 2,
				capped: true,
				completed: [other],
				reviewed: 1,
				reviewedAt: { [sceneId]: stamp },
				budgetStops: { [sceneId]: 1 }
			}
		});
		const wanted = notesList(70);
		const { provider: p, passes } = noteReviewer(sceneId, wanted, 10);
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, categories: ['mechanics', 'prose'], jobId: 'dismissed-next' },
			{ provider: p }
		);

		// One area's 64, not two areas' 128: 64 notes, then the last 6.
		expect(passes).toHaveLength(2);
		expect(result.notes).toBe(70);
		const first = asked(passes[0]);
		// The older open note is prior, but not a reason to carry on.
		expect(first).toContain('[comment] Older open note.');
		expect(first).not.toContain('ran out of tool calls');
		expect(first).toContain('The writer rejected or resolved these notes');
		expect(first).toContain('- [comment] The gate is open here.');
		expect(first).toContain('- [suggested edit] replace "Body" with "Text"');
		expect(first).not.toContain('Older resolved note.');
		expect(first).not.toContain('Other scene note.');
		// The second pass carries on from the first one's open notes.
		expect(asked(passes[1])).toContain('ran out of tool calls');
	});

	it('counts the notes a pass staged before a cancel', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const controller = new AbortController();
		// The first round stages four notes; the second is cancelled.
		const { provider: p } = noteReviewer(sceneId, notesList(12), 4, (req) => {
			if (req.messages.some((m) => m.role === 'assistant')) {
				controller.abort();
				throw new Error('The request was cancelled.');
			}
		});
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'abort-notes', signal: controller.signal },
			{ provider: p }
		);

		expect(result.aborted).toBe(true);
		expect(result.notes).toBe(4);
		expect((await loadReviewRun(db, 'abort-notes'))?.notes).toBe(4);
	});

	it('keeps the first stamp of a stop sequence, so an edit during a later pass counts', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		const stamps: (string | undefined)[] = [];
		const { provider: p, passes } = noteReviewer(sceneId, notesList(12), 4, async (req, count) => {
			if (!req.messages.some((m) => m.role === 'assistant')) {
				stamps[count - 1] = (await loadReviewRun(db, 'stamp-1'))?.reviewedAt?.[sceneId];
			}
		});
		await reviewStoryScenes(db, { userId, storyId, jobId: 'stamp-1' }, { provider: p });

		expect(passes).toHaveLength(2);
		expect(stamps[0]).toBeDefined();
		expect(stamps[1]).toBe(stamps[0]);
		expect((await loadReviewRun(db, 'stamp-1'))?.reviewedAt?.[sceneId]).toBe(stamps[0]);
	});

	it('counts the notes a pass staged before it failed', async () => {
		const storyId = await seedStory(1);
		const [sceneId] = await sceneIds(storyId);
		// The first round stages four notes; every later request fails.
		const { provider: p } = noteReviewer(sceneId, notesList(12), 4, (req) => {
			if (req.messages.some((m) => m.role === 'assistant')) {
				throw new Error('The endpoint refused the request.');
			}
		});
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, jobId: 'fail-notes' },
			{ provider: p }
		);

		expect(result.failed).toBe(1);
		expect(result.notes).toBe(4);
		expect((await loadReviewRun(db, 'fail-notes'))?.notes).toBe(4);
		expect(await stagedComments()).toHaveLength(4);
	});

	it('counts the notes the cross-scene pass staged before it failed', async () => {
		const storyId = await seedStory(2);
		const [one, two] = await sceneIds(storyId);
		const p: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				const text = asked(req.messages);
				if (text.includes('survey stage of the cross-scene continuity pass')) {
					return {
						content: JSON.stringify([
							{ sceneIds: [one, two], claim: 'The gate moves.' },
							{ sceneIds: [one, two], claim: 'The bell changes.' }
						]),
						toolCalls: []
					};
				}
				if (!text.includes('confirm stage of the continuity pass')) {
					return { content: 'no notes', toolCalls: [] };
				}
				const gate = text.includes('The gate moves.');
				// The second round stages its note, then its next request fails.
				if (req.messages.some((m) => m.role === 'tool')) {
					if (!gate) throw new Error('The endpoint refused the request.');
					return { content: 'Done.', toolCalls: [] };
				}
				return {
					content: '',
					toolCalls: [
						{
							id: gate ? 'c1' : 'c2',
							name: 'leave_comment',
							arguments: JSON.stringify({
								sceneId: two,
								comment: gate ? 'The gate is open here.' : 'The bell is silver here.'
							})
						}
					]
				};
			},
			async listModels() {
				return [];
			}
		};
		const result = await reviewStoryScenes(
			db,
			{ userId, storyId, categories: ['mechanics', 'prose', 'lore'], jobId: 'cross-fail' },
			{ provider: p }
		);

		expect(result.failures.map((f) => f.message)).toEqual([
			'The cross-scene pass failed: The endpoint refused the request.'
		]);
		expect(await stagedComments()).toEqual(['The bell is silver here.', 'The gate is open here.']);
		expect(result.notes).toBe(2);
		expect((await loadReviewRun(db, 'cross-fail'))?.notes).toBe(2);
	});

	it('counts the notes the cross-scene pass staged before a cancel between its rounds', async () => {
		const storyId = await seedStory(2);
		const [one, two] = await sceneIds(storyId);
		const controller = new AbortController();
		const p: Provider = {
			async *chatStream() {
				yield { type: 'done' };
			},
			async respond(req) {
				const text = asked(req.messages);
				if (text.includes('survey stage of the cross-scene continuity pass')) {
					return {
						content: JSON.stringify([
							{ sceneIds: [one, two], claim: 'The gate moves.' },
							{ sceneIds: [one, two], claim: 'The bell changes.' }
						]),
						toolCalls: []
					};
				}
				if (!text.includes('confirm stage of the continuity pass')) {
					return { content: 'no notes', toolCalls: [] };
				}
				// The first round stages its note and finishes; the writer cancels
				// before the second starts.
				if (req.messages.some((m) => m.role === 'tool')) {
					controller.abort();
					return { content: 'Done.', toolCalls: [] };
				}
				return {
					content: '',
					toolCalls: [
						{
							id: 'c1',
							name: 'leave_comment',
							arguments: JSON.stringify({ sceneId: two, comment: 'The gate is open here.' })
						}
					]
				};
			},
			async listModels() {
				return [];
			}
		};
		const result = await reviewStoryScenes(
			db,
			{
				userId,
				storyId,
				categories: ['mechanics', 'prose', 'lore'],
				jobId: 'cross-abort',
				signal: controller.signal
			},
			{ provider: p }
		);

		expect(result.aborted).toBe(true);
		expect(await stagedComments()).toEqual(['The gate is open here.']);
		expect(result.notes).toBe(1);
	});
});
