import { describe, it, expect, beforeEach, vi } from 'vitest';

// The activity center and navigation are browser-side; the point here is what
// the caller is told about the job, so both are stubbed out.
vi.mock('$app/navigation', () => ({ goto: vi.fn(async () => {}) }));
vi.mock('#lib/activity.svelte', () => ({
	flashActivity: vi.fn(),
	resolveActivity: vi.fn(),
	startActivity: vi.fn(() => 'activity-1'),
	trackJob: vi.fn(async () => {}),
	labelJob: vi.fn()
}));

const {
	startBackgroundReview,
	startSummariesJob,
	startEmbeddingsIndex,
	startNarration,
	startSceneDraft,
	startReviewReply,
	resumeRunningJobs,
	watchRunningJobs,
	UNCONFIRMED_START_MESSAGE,
	START_NOT_CONFIRMED_LABEL,
	NOT_RUNNING_MESSAGE,
	sameScope
} = await import('./assistant-actions');
const { flashActivity, trackJob, labelJob } = await import('#lib/activity.svelte');

type Handled = { jobId: string | null; message?: string; reason?: string; status?: number };

function collect(): { calls: Handled[]; onJobId: (id: string | null, f?: unknown) => void } {
	const calls: Handled[] = [];
	return {
		calls,
		onJobId: (jobId, failure) => {
			const f = failure as { message?: string; reason?: string; status?: number } | undefined;
			calls.push({ jobId, message: f?.message, reason: f?.reason, status: f?.status });
		}
	};
}

function review(onJobId: (id: string | null, f?: unknown) => void) {
	return startBackgroundReview({
		storyId: 'story-1',
		categories: [],
		label: 'your story',
		reviewHref: '/stories/x/review',
		onJobId
	});
}

describe('startBackgroundReview job start reporting', () => {
	beforeEach(() => {
		vi.unstubAllGlobals();
	});

	it('hands the job id over when the review is queued', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(JSON.stringify({ ok: true, jobId: 'job-1' }), { status: 200 }))
		);
		const { calls, onJobId } = collect();
		await review(onJobId);
		expect(calls).toEqual([{ jobId: 'job-1', message: undefined, reason: undefined }]);
	});

	it('reports a refused start with the reason, not a silent null', async () => {
		// A duplicate that coalesces into a running review comes back as a 503, and
		// the caller has to be able to tell that from a review that finished.
		vi.stubGlobal(
			'fetch',
			vi.fn(
				async () =>
					new Response(JSON.stringify({ message: 'Could not start the review. Try again.' }), {
						status: 503
					})
			)
		);
		const { calls, onJobId } = collect();
		await review(onJobId);
		expect(calls).toHaveLength(1);
		expect(calls[0].jobId).toBeNull();
		expect(calls[0].reason).toBe('rejected');
		expect(calls[0].message).toBe('Could not start the review. Try again.');
	});

	function unreadableStart(jobs: unknown[]) {
		vi.mocked(flashActivity).mockClear();
		const fetch = vi.fn(async (url: string) =>
			url === '/api/jobs'
				? new Response(JSON.stringify({ jobs }), { status: 200 })
				: new Response('<html>proxy page</html>', { status: 200 })
		);
		vi.stubGlobal('fetch', fetch);
		return fetch;
	}

	it('answers when the reply is not the JSON it expects, and picks up the job', async () => {
		const fetch = unreadableStart([
			{ id: 'job-9', kind: 'review', mode: 'full', title: 'Tides', storyId: 'story-1' }
		]);
		const { calls, onJobId } = collect();
		await review(onJobId);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			jobId: null,
			reason: 'network',
			message: UNCONFIRMED_START_MESSAGE
		});
		expect(fetch.mock.calls.map(([url]) => url)).toContain('/api/jobs');
		// The job is running: its own card shows, no other.
		expect(flashActivity).not.toHaveBeenCalled();
	});

	it('says the start was not confirmed when the running job of that kind is elsewhere', async () => {
		unreadableStart([
			{ id: 'job-9', kind: 'review', mode: 'full', title: 'Other', storyId: 'story-2' }
		]);
		const { onJobId } = collect();
		await review(onJobId);
		expect(flashActivity).toHaveBeenCalledWith(
			'done',
			START_NOT_CONFIRMED_LABEL,
			NOT_RUNNING_MESSAGE
		);
	});

	it('says the start was not confirmed when no such job is running', async () => {
		unreadableStart([]);
		const { calls, onJobId } = collect();
		await review(onJobId);
		expect(calls).toHaveLength(1);
		expect(flashActivity).toHaveBeenCalledWith(
			'done',
			START_NOT_CONFIRMED_LABEL,
			NOT_RUNNING_MESSAGE
		);
	});

	it('gives up on a start that never answers', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(
				(_url: string, init: RequestInit) =>
					new Promise((_resolve, reject) => {
						// Stands in for the time limit running out.
						expect(init.signal).toBeInstanceOf(AbortSignal);
						reject(new DOMException('The operation timed out.', 'TimeoutError'));
					})
			)
		);
		const { calls, onJobId } = collect();
		await review(onJobId);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ jobId: null, reason: 'network' });
	});

	it('reports a request that never landed', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => {
				throw new Error('offline');
			})
		);
		const { calls, onJobId } = collect();
		await review(onJobId);
		expect(calls).toHaveLength(1);
		expect(calls[0].jobId).toBeNull();
		expect(calls[0].reason).toBe('network');
	});
});

describe('a started job named as the jobs list names it', () => {
	beforeEach(() => {
		vi.unstubAllGlobals();
		vi.mocked(trackJob).mockClear();
	});

	function replies(body: unknown) {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }))
		);
	}

	it('labels a narration with the title the server sent', async () => {
		replies({ ok: true, jobId: 'n1', title: 'Tides: Chapter 2' });
		await startNarration({
			storyId: 'story-1',
			chapterId: 'ch-2',
			label: 'Chapter 2',
			expect: { voiceKey: 'v', price: null }
		});
		expect(vi.mocked(trackJob).mock.calls[0][0]).toMatchObject({
			jobId: 'n1',
			runningLabel: 'Narrating "Tides: Chapter 2"...',
			doneLabel: 'Finished narrating "Tides: Chapter 2"'
		});
	});

	it('labels a review the same way, and keeps the page label without a title', async () => {
		replies({ ok: true, jobId: 'r1', title: 'Tides' });
		await review(() => {});
		expect(vi.mocked(trackJob).mock.calls[0][0]).toMatchObject({
			runningLabel: 'Reviewing "Tides"...'
		});
		replies({ ok: true, jobId: 'r2', title: null });
		await review(() => {});
		expect(vi.mocked(trackJob).mock.calls[1][0]).toMatchObject({
			runningLabel: 'Reviewing your story...'
		});
	});

	it('labels a scene draft with the title the server sent', async () => {
		replies({ ok: true, jobId: 'd1', draftId: 'x', title: 'Tides: The harbour' });
		await startSceneDraft({
			storyId: 'story-1',
			sceneId: 'scene-1',
			brief: '',
			targetWords: 500,
			pov: '',
			label: 'this scene'
		});
		expect(vi.mocked(trackJob).mock.calls[0][0]).toMatchObject({
			jobId: 'd1',
			runningLabel: 'Drafting "Tides: The harbour"...'
		});
	});
});

describe('a request that joined a job already running (#1046)', () => {
	beforeEach(() => {
		vi.unstubAllGlobals();
		vi.mocked(trackJob).mockClear();
		vi.mocked(flashActivity).mockClear();
	});

	it('shows the running job instead of a failure card', async () => {
		const running = {
			id: 'j9',
			kind: 'summaries',
			mode: 'full',
			storyId: 's1',
			chapterId: null,
			universeId: null,
			title: 'Saltglass'
		};
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) =>
				url === '/api/jobs'
					? new Response(JSON.stringify({ jobs: [running] }), { status: 200 })
					: new Response(JSON.stringify({ message: 'Already going.' }), { status: 409 })
			)
		);
		await startSummariesJob('s1');
		await vi.waitFor(() => expect(trackJob).toHaveBeenCalled());

		expect(vi.mocked(flashActivity).mock.calls.map(([state]) => state)).toEqual(['done']);
		expect(vi.mocked(flashActivity).mock.calls[0][2]).toBe('Already going.');
		expect(vi.mocked(trackJob).mock.calls[0][0]).toMatchObject({ jobId: 'j9', kind: 'summaries' });
	});

	it('follows the waiting answer a review question joined, with no card (#2337)', async () => {
		const waiting = {
			id: 'r1',
			kind: 'reply',
			storyId: 's1',
			threadId: 't1',
			title: 'Saltglass'
		};
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) =>
				url === '/api/jobs'
					? new Response(JSON.stringify({ jobs: [waiting] }), { status: 200 })
					: new Response(JSON.stringify({ message: 'Joined.' }), { status: 409 })
			)
		);
		await startReviewReply({ storyId: 's1', threadId: 't1', label: '"Saltglass"' });
		await vi.waitFor(() => expect(trackJob).toHaveBeenCalled());

		expect(flashActivity).not.toHaveBeenCalled();
		expect(vi.mocked(trackJob).mock.calls[0][0]).toMatchObject({ jobId: 'r1', kind: 'reply' });
	});

	it('still flashes a failure for any other refusal', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(JSON.stringify({ message: 'Down.' }), { status: 503 }))
		);
		await startSummariesJob('s1');
		expect(vi.mocked(flashActivity).mock.calls.map(([state]) => state)).toEqual(['failed']);
		expect(trackJob).not.toHaveBeenCalled();
	});

	it('leaves a changed-estimate refusal of an index to the page, with no failure card (#1953)', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(JSON.stringify({ message: 'Changed.' }), { status: 412 }))
		);
		const { calls, onJobId } = collect();
		await startEmbeddingsIndex({
			universeId: 'u1',
			name: '"Saltmarsh"',
			estimated: { model: 'm', server: 's', price: null },
			onJobId
		});
		expect(calls).toEqual([{ jobId: null, message: 'Changed.', reason: 'rejected', status: 412 }]);
		expect(flashActivity).not.toHaveBeenCalled();
		expect(trackJob).not.toHaveBeenCalled();
	});
});

describe('resumeRunningJobs', () => {
	beforeEach(() => {
		vi.unstubAllGlobals();
		vi.mocked(trackJob).mockClear();
	});

	it('follows each job the server still has running, named by its title', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({
							jobs: [
								{
									id: 'j1',
									kind: 'review',
									mode: 'full',
									storyId: 's1',
									chapterId: null,
									universeId: null,
									title: 'Saltglass'
								},
								{
									id: 'j2',
									kind: 'review',
									mode: 'continuity',
									storyId: null,
									chapterId: null,
									universeId: 'u1',
									title: 'Hollow Coast'
								},
								{
									id: 'j3',
									kind: 'summaries',
									mode: 'full',
									storyId: 's1',
									chapterId: null,
									universeId: null,
									title: 'Saltglass'
								}
							]
						}),
						{ status: 200 }
					)
			)
		);
		await resumeRunningJobs();

		const calls = vi.mocked(trackJob).mock.calls.map(([opts]) => opts);
		expect(calls).toHaveLength(3);
		expect(calls[0]).toMatchObject({
			jobId: 'j1',
			kind: 'review',
			scope: { storyId: 's1', mode: 'full' },
			runningLabel: 'Reviewing "Saltglass"...'
		});
		expect(calls[0].href).toMatch(/\/stories\/s1\/review$/);
		expect(calls[1]).toMatchObject({
			runningLabel: 'Checking continuity in "Hollow Coast"...',
			href: undefined
		});
		expect(calls[2]).toMatchObject({
			kind: 'summaries',
			runningLabel: 'Updating summaries for "Saltglass"...'
		});
		// A job this tab already follows is given its title in the list.
		expect(labelJob).toHaveBeenCalledWith('j1', 'Reviewing "Saltglass"...');
	});

	it('does nothing when the list cannot be read', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('', { status: 500 }))
		);
		await resumeRunningJobs();
		expect(trackJob).not.toHaveBeenCalled();
	});
});

describe('watchRunningJobs', () => {
	it('checks again when the tab comes back into view, at most every ten seconds', async () => {
		vi.useFakeTimers();
		const fetch = vi.fn(async () => new Response(JSON.stringify({ jobs: [] }), { status: 200 }));
		vi.stubGlobal('fetch', fetch);
		const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
		vi.stubGlobal('document', doc);
		const show = () => doc.dispatchEvent(new Event('visibilitychange'));

		const stop = watchRunningJobs();
		expect(fetch).toHaveBeenCalledTimes(1);

		show();
		expect(fetch).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(10_000);
		doc.visibilityState = 'hidden';
		show();
		expect(fetch).toHaveBeenCalledTimes(1);
		doc.visibilityState = 'visible';
		show();
		expect(fetch).toHaveBeenCalledTimes(2);

		stop();
		vi.advanceTimersByTime(10_000);
		show();
		expect(fetch).toHaveBeenCalledTimes(2);
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});
});

describe('sameScope', () => {
	it('matches the same story, chapter and scene, a missing chapter meaning the whole story', () => {
		expect(sameScope({ storyId: 's1' }, { storyId: 's1' })).toBe(true);
		expect(sameScope({ storyId: 's2' }, { storyId: 's1' })).toBe(false);
		expect(sameScope({ storyId: 's1', chapterId: 'c1' }, { storyId: 's1', chapterId: 'c1' })).toBe(
			true
		);
		expect(sameScope({ storyId: 's1', chapterId: 'c2' }, { storyId: 's1', chapterId: 'c1' })).toBe(
			false
		);
		// A chapter job against a story-wide start, and the reverse.
		expect(sameScope({ storyId: 's1', chapterId: 'c1' }, { storyId: 's1' })).toBe(false);
		expect(sameScope({ storyId: 's1', chapterId: null }, { storyId: 's1', chapterId: 'c1' })).toBe(
			false
		);
		expect(sameScope({ storyId: 's1', sceneId: 'x2' }, { storyId: 's1', sceneId: 'x1' })).toBe(
			false
		);
		expect(sameScope({ storyId: 's1' }, undefined)).toBe(true);
	});

	it('lets a universe job stand for a start naming a story in it', () => {
		expect(sameScope({ universeId: 'u1' }, { storyId: 's1' })).toBe(true);
		expect(sameScope({ universeId: 'u1' }, { universeId: 'u1' })).toBe(true);
		expect(sameScope({ universeId: 'u2' }, { universeId: 'u1' })).toBe(false);
		expect(sameScope({ storyId: 's1' }, { universeId: 'u1' })).toBe(false);
	});

	it('tells a continuity check from a full review of the same story', () => {
		expect(sameScope({ storyId: 's1', mode: 'full' }, { storyId: 's1', mode: 'continuity' })).toBe(
			false
		);
		expect(
			sameScope({ storyId: 's1', mode: 'continuity' }, { storyId: 's1', mode: 'continuity' })
		).toBe(true);
		expect(sameScope({ storyId: 's1', mode: 'continuity' }, { storyId: 's1', mode: 'full' })).toBe(
			false
		);
		expect(sameScope({ storyId: 's1', mode: 'full' }, { storyId: 's1' })).toBe(true);
	});
});
