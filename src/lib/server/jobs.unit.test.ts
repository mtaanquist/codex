import { describe, it, expect, vi, beforeEach } from 'vitest';

// The send options are the contract under test, so pg-boss is stood in for and
// the calls are read back off it.
const sends: { queue: string; data: unknown; options: Record<string, unknown> }[] = [];

const start = vi.fn(async () => {});
const stop = vi.fn(async () => {});

vi.mock('pg-boss', () => ({
	PgBoss: class {
		on() {}
		start = start;
		stop = stop;
		async createQueue() {}
		async send(queue: string, data: unknown, options: Record<string, unknown> = {}) {
			sends.push({ queue, data, options });
			return 'job-id';
		}
	}
}));

const {
	queueAssetMigration,
	queueAssistantReview,
	queueAssistantSummaries,
	queueBackup,
	queueExportArtifacts,
	queueUserExport,
	reviewJobState,
	ASSISTANT_REVIEW_QUEUE
} = await import('./jobs');
const { ASSISTANT_JOB_EXPIRY_SECONDS } = await import('./queues');
const { reviewScopeKey, reviewSettingsKey, storyReviewSettingsKey } = await import('./review-runs');
const { NO_PREFERENCES, effectivePreferences } = await import('../assistant-preferences');
const { NO_LANGUAGE } = await import('../writing-languages');

beforeEach(() => {
	sends.length = 0;
});

// First, while no queue handle exists yet: a started one is kept.
it('starts the queue again after a start that failed', async () => {
	start.mockRejectedValueOnce(new Error('database away'));
	vi.spyOn(console, 'error').mockImplementationOnce(() => {});
	await queueAssistantReview({ userId: 'u', storyId: 's', categories: [] }).catch(() => {});
	expect(sends).toHaveLength(0);
	expect(stop).toHaveBeenCalledOnce();

	await queueAssistantReview({ userId: 'u', storyId: 's', categories: [] });
	expect(sends).toHaveLength(1);
});

describe('Assistant job send options (long runs)', () => {
	it('gives a queued review hours to run rather than the 15-minute default', async () => {
		await queueAssistantReview({ userId: 'u', storyId: 's', categories: [] });

		expect(sends[0].queue).toBe(ASSISTANT_REVIEW_QUEUE);
		expect(sends[0].options.expireInSeconds).toBe(ASSISTANT_JOB_EXPIRY_SECONDS);
		expect(ASSISTANT_JOB_EXPIRY_SECONDS).toBeGreaterThanOrEqual(3600);
	});

	it('gives backups, copies and exports hours too', async () => {
		await queueBackup();
		await queueAssetMigration();
		await queueUserExport('e');
		await queueExportArtifacts('p');

		expect(sends).toHaveLength(4);
		for (const send of sends) {
			expect(send.options.expireInSeconds).toBeGreaterThanOrEqual(3600);
			expect(send.options.heartbeatSeconds).toBeGreaterThan(0);
		}
	});

	it('leaves a retry limit in place so a crashed run is picked up again', async () => {
		await queueAssistantReview({ userId: 'u', storyId: 's', categories: [] });
		await queueAssistantSummaries({ userId: 'u', storyId: 's' });

		for (const send of sends) expect(send.options.retryLimit).toBeGreaterThan(0);
	});

	it('gives the summaries job the same expiry', async () => {
		await queueAssistantSummaries({ userId: 'u', storyId: 's' });

		expect(sends[0].options.expireInSeconds).toBe(ASSISTANT_JOB_EXPIRY_SECONDS);
	});

	it('holds one unfinished review per scope, keyed the way a run records it', async () => {
		await queueAssistantReview({
			userId: 'u',
			storyId: 's',
			chapterId: 'c',
			categories: ['prose']
		});

		expect(sends[0].options.singletonKey).toBe(
			reviewScopeKey({ storyId: 's', chapterId: 'c', categories: ['prose'] })
		);
	});

	it('keys a start-over the same as a carry-on, so the two cannot both run', async () => {
		await queueAssistantReview({ userId: 'u', storyId: 's', categories: [] });
		await queueAssistantReview({ userId: 'u', storyId: 's', categories: [], startOver: true });

		expect(sends[1].options.singletonKey).toBe(sends[0].options.singletonKey);
		expect(sends[1].data).toMatchObject({ startOver: true });
		expect(sends[0].data).not.toHaveProperty('startOver');
	});
});

describe('reviewScopeKey', () => {
	it('gives a run with a pattern pass its own scope, and leaves the plain key as it was', () => {
		const plain = reviewScopeKey({ storyId: 's', categories: [] });
		expect(plain).toBe('full:s:general');
		expect(reviewScopeKey({ storyId: 's', categories: [], patterns: 'chapter' })).toBe(
			`${plain}:patterns-chapter`
		);
	});
});

describe('reviewJobState', () => {
	it('calls a forgotten job with unfinished progress stale, not done', () => {
		expect(reviewJobState('done', 'scenes')).toBe('stale');
		expect(reviewJobState('done', 'summaries')).toBe('stale');
	});

	it('leaves a finished run and a live one alone', () => {
		expect(reviewJobState('done', 'done')).toBe('done');
		expect(reviewJobState('running', 'scenes')).toBe('running');
		expect(reviewJobState('failed', 'scenes')).toBe('failed');
	});
});

describe('reviewScopeKey', () => {
	it('names the mode and the target', () => {
		expect(reviewScopeKey({ storyId: 's' })).toBe('full:s:general');
		expect(reviewScopeKey({ storyId: 's', chapterId: 'c', categories: ['prose'] })).toBe(
			'full:s:c:prose'
		);
		expect(reviewScopeKey({ storyId: 's', mode: 'continuity' })).toBe('continuity:s');
		expect(reviewScopeKey({ universeId: 'u', mode: 'continuity' })).toBe('continuity:universe:u');
	});

	it('tells copyedits with different categories apart, whatever order they arrive in', () => {
		const prose = reviewScopeKey({ storyId: 's', categories: ['prose'] });
		expect(prose).not.toBe(reviewScopeKey({ storyId: 's', categories: ['mechanics'] }));
		expect(prose).not.toBe(reviewScopeKey({ storyId: 's', categories: [] }));
		expect(reviewScopeKey({ storyId: 's', categories: ['lore', 'mechanics', 'lore'] })).toBe(
			reviewScopeKey({ storyId: 's', categories: ['mechanics', 'lore'] })
		);
		// The continuity pass ignores categories, so they do not split its key.
		expect(reviewScopeKey({ storyId: 's', mode: 'continuity', categories: ['prose'] })).toBe(
			'continuity:s'
		);
	});
});

describe('reviewSettingsKey', () => {
	const notes = { ...NO_PREFERENCES, notes: 'Splices on purpose.' };

	it('changes with the language or the preferences', () => {
		const plain = reviewSettingsKey(NO_LANGUAGE, NO_PREFERENCES, true);
		expect(plain).toBe(reviewSettingsKey(NO_LANGUAGE, { ...NO_PREFERENCES }, true));
		expect(reviewSettingsKey(NO_LANGUAGE, notes, true)).not.toBe(plain);
		expect(reviewSettingsKey({ language: 'da', native: null }, NO_PREFERENCES, true)).not.toBe(
			plain
		);
		expect(
			reviewSettingsKey(
				NO_LANGUAGE,
				{
					...NO_PREFERENCES,
					houseStyle: { ...NO_PREFERENCES.houseStyle, tense: 'past' }
				},
				true
			)
		).not.toBe(plain);
	});

	it('changes with the style sheet, and keeps the old key without one', () => {
		const plain = reviewSettingsKey(NO_LANGUAGE, NO_PREFERENCES, true);
		expect(reviewSettingsKey(NO_LANGUAGE, { ...NO_PREFERENCES, styleSheet: null }, true)).toBe(
			plain
		);
		const grey = reviewSettingsKey(NO_LANGUAGE, { ...NO_PREFERENCES, styleSheet: 'grey' }, true);
		expect(grey).not.toBe(plain);
		expect(
			reviewSettingsKey(NO_LANGUAGE, { ...NO_PREFERENCES, styleSheet: 'gray' }, true)
		).not.toBe(grey);
		expect(
			reviewSettingsKey(NO_LANGUAGE, { ...NO_PREFERENCES, universeStyleSheet: 'grey' }, true)
		).not.toBe(grey);
	});

	it('keeps the key of a run made before numbers, dashes and ellipses existed', () => {
		const plain = reviewSettingsKey(NO_LANGUAGE, NO_PREFERENCES, true);
		const before = {
			...NO_PREFERENCES,
			houseStyle: {
				quoteMarks: null,
				serialComma: null,
				thoughts: null,
				tense: null,
				narration: null
			}
		} as unknown as typeof NO_PREFERENCES;
		expect(reviewSettingsKey(NO_LANGUAGE, before, true)).toBe(plain);
		const numerals = {
			...NO_PREFERENCES,
			houseStyle: { ...NO_PREFERENCES.houseStyle, numbers: 'numerals' as const }
		};
		expect(reviewSettingsKey(NO_LANGUAGE, numerals, true)).not.toBe(plain);
	});

	it("changes when a story turns its universe's notes off", () => {
		const universe = { preferences: {}, notes: 'Fragments are on purpose.' };
		const using = effectivePreferences({ preferences: {}, notes: null }, universe);
		const off = effectivePreferences(
			{ preferences: { useUniverseNotes: 'no' }, notes: null },
			universe
		);
		expect(reviewSettingsKey(NO_LANGUAGE, using, true)).not.toBe(
			reviewSettingsKey(NO_LANGUAGE, off, true)
		);
	});

	it('changes with the feedback, reasons and content limits, even for a pass that skips wording', () => {
		const plain = reviewSettingsKey(NO_LANGUAGE, null, false, null, NO_PREFERENCES);
		expect(reviewSettingsKey(NO_LANGUAGE, null, false)).toBe(plain);
		const limits = (limit: 'avoid' | 'write') => ({
			...NO_PREFERENCES,
			contentLimits: [{ id: 'gore-id', name: 'Gore', limit }]
		});
		const keys = [
			plain,
			reviewSettingsKey(NO_LANGUAGE, null, false, null, {
				...NO_PREFERENCES,
				feedback: 'thorough'
			}),
			reviewSettingsKey(NO_LANGUAGE, null, false, null, {
				...NO_PREFERENCES,
				editReasons: 'never'
			}),
			reviewSettingsKey(NO_LANGUAGE, null, false, null, limits('avoid')),
			reviewSettingsKey(NO_LANGUAGE, null, false, null, limits('write'))
		];
		expect(new Set(keys).size).toBe(keys.length);
		// The order the limits were listed in does not count.
		const two = (a: string, b: string) => ({
			...NO_PREFERENCES,
			contentLimits: [
				{ id: a.toLowerCase(), name: a, limit: 'avoid' as const },
				{ id: b.toLowerCase(), name: b, limit: 'avoid' as const }
			]
		});
		expect(reviewSettingsKey(NO_LANGUAGE, null, false, null, two('Gore', 'War'))).toBe(
			reviewSettingsKey(NO_LANGUAGE, null, false, null, two('War', 'Gore'))
		);
		// Keyed by the warning's id: a rename (new name and slug, same id) keeps
		// the key, another warning does not.
		const named = (id: string, name: string) => ({
			...NO_PREFERENCES,
			contentLimits: [{ id, name, limit: 'avoid' as const }]
		});
		expect(reviewSettingsKey(NO_LANGUAGE, null, false, null, named('t1', 'Gore'))).toBe(
			reviewSettingsKey(NO_LANGUAGE, null, false, null, named('t1', 'Graphic violence'))
		);
		expect(reviewSettingsKey(NO_LANGUAGE, null, false, null, named('t1', 'Gore'))).not.toBe(
			reviewSettingsKey(NO_LANGUAGE, null, false, null, named('t2', 'Gore'))
		);
		// Read through effectivePreferences, a rename moves the slug and keeps the id.
		const read = (slug: string, name: string) =>
			effectivePreferences({ preferences: { [`warning:${slug}`]: 'avoid' }, notes: null }, null, [
				{ id: 't1', name, slug, merged: [] }
			]);
		expect(reviewSettingsKey(NO_LANGUAGE, null, false, null, read('gore', 'Gore'))).toBe(
			reviewSettingsKey(NO_LANGUAGE, null, false, null, read('graphic-gore', 'Graphic gore'))
		);
	});

	it('treats reasons "when not obvious" like not set', () => {
		expect(
			reviewSettingsKey(NO_LANGUAGE, null, false, null, {
				...NO_PREFERENCES,
				editReasons: 'unobvious'
			})
		).toBe(reviewSettingsKey(NO_LANGUAGE, null, false, null, NO_PREFERENCES));
	});

	it('keys the feedback amount only for the sparing review, which states it', () => {
		const settings = { language: NO_LANGUAGE, preferences: NO_PREFERENCES, styleNotes: null };
		const more = { ...settings, preferences: { ...NO_PREFERENCES, feedback: 'thorough' as const } };
		expect(storyReviewSettingsKey(more, [], undefined)).not.toBe(
			storyReviewSettingsKey(settings, [], undefined)
		);
		expect(storyReviewSettingsKey(more, ['lore'], undefined)).toBe(
			storyReviewSettingsKey(settings, ['lore'], undefined)
		);
	});

	// #2333: a queries-only pass suggests no edits, so states no reasons.
	it('leaves the reasons setting out of a queries-only run', () => {
		const settings = { language: NO_LANGUAGE, preferences: NO_PREFERENCES, styleNotes: null };
		const never = {
			...settings,
			preferences: { ...NO_PREFERENCES, editReasons: 'never' as const }
		};
		expect(storyReviewSettingsKey(never, ['queries'], undefined)).toBe(
			storyReviewSettingsKey(settings, ['queries'], undefined)
		);
		expect(storyReviewSettingsKey(never, ['lore', 'queries'], undefined)).not.toBe(
			storyReviewSettingsKey(settings, ['lore', 'queries'], undefined)
		);
	});

	// #2274: the canon line of a queries pass depends on the flag.
	it('keys the established setting only for a run with queries', () => {
		const settings = { language: NO_LANGUAGE, preferences: NO_PREFERENCES, styleNotes: null };
		const canon = { ...settings, established: true };
		expect(storyReviewSettingsKey(canon, ['queries'], undefined)).not.toBe(
			storyReviewSettingsKey(settings, ['queries'], undefined)
		);
		expect(storyReviewSettingsKey(canon, ['lore'], undefined)).toBe(
			storyReviewSettingsKey(settings, ['lore'], undefined)
		);
		// A run without queries keys as it did before the flag was keyed.
		expect(storyReviewSettingsKey(canon, ['lore'], undefined)).toBe(
			reviewSettingsKey(NO_LANGUAGE, null, false, null, NO_PREFERENCES)
		);
	});

	it('changes with the style notes, which the prose is judged against', () => {
		const plain = reviewSettingsKey(NO_LANGUAGE, NO_PREFERENCES, true);
		const noir = reviewSettingsKey(NO_LANGUAGE, NO_PREFERENCES, true, 'Hardboiled noir.');
		expect(noir).not.toBe(plain);
		expect(reviewSettingsKey(NO_LANGUAGE, NO_PREFERENCES, true, 'Cosy mystery.')).not.toBe(noir);
		// No notes keys as it did before style notes were part of the key.
		expect(reviewSettingsKey(NO_LANGUAGE, NO_PREFERENCES, true, null)).toBe(plain);
		expect(reviewSettingsKey(NO_LANGUAGE, NO_PREFERENCES, true, '  ')).toBe(plain);
	});

	it('changes with the native language only where the prompts hint at it', () => {
		const english = { language: 'en-GB', native: 'da' } as const;
		const swedish = { language: 'en-GB', native: 'sv' } as const;
		// A pass that never hints at it: a lore-only or general review.
		expect(reviewSettingsKey(english, null, false)).toBe(reviewSettingsKey(swedish, null, false));
		// A pass that does.
		expect(reviewSettingsKey(english, NO_PREFERENCES, true)).not.toBe(
			reviewSettingsKey(swedish, NO_PREFERENCES, true)
		);
		// No hint without a story language to compare, or when they match.
		expect(reviewSettingsKey({ language: null, native: 'da' }, NO_PREFERENCES, true)).toBe(
			reviewSettingsKey(NO_LANGUAGE, NO_PREFERENCES, true)
		);
		expect(reviewSettingsKey({ language: 'en-GB', native: 'en-US' }, NO_PREFERENCES, true)).toBe(
			reviewSettingsKey({ language: 'en-GB', native: null }, NO_PREFERENCES, true)
		);
	});

	it('ignores the order the habits were left alone in', () => {
		expect(
			reviewSettingsKey(
				NO_LANGUAGE,
				{
					...NO_PREFERENCES,
					leaveAlone: ['epithets', 'commaSplices']
				},
				true
			)
		).toBe(
			reviewSettingsKey(
				NO_LANGUAGE,
				{
					...NO_PREFERENCES,
					leaveAlone: ['commaSplices', 'epithets']
				},
				true
			)
		);
	});
});
