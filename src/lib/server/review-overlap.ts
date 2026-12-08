import type { RunningAssistantJob } from './running-jobs.ts';
import { reviewScopeKey } from './review-runs.ts';
import type { PatternScope, ReviewCategory } from '../review-shape.ts';

// Whether a review the writer is about to start covers ground a review of
// theirs that is still running (or queued) already covers, so the review
// window can warn before starting. Pure: the caller supplies the running jobs
// (findRunningAssistantJobs) and the request.

export type ReviewRequest = {
	storyId: string;
	universeId: string;
	chapterId?: string;
	categories: ReviewCategory[];
	// As the run will use it (runPatternScope), so an identical request keys the
	// same as the queued job.
	patterns?: PatternScope;
};

export type RunningReviewOverlap = {
	// The story (and chapter) or universe the running review covers.
	title: string;
	// What it checks, in the words the review window uses.
	areas: string;
	// The same scope and areas: the queue refuses a second copy, so starting
	// adds nothing.
	same: boolean;
};

type Area = 'general' | 'continuity' | ReviewCategory;

// The general pass can comment on anything a copyedit checks, so it overlaps
// every copyedit; it is not counted against a continuity check, which only
// compares the scenes, or against fact queries, which it does not raise.
// Entities and lore covers continuity inside each scene.
function areas(mode: 'full' | 'continuity', categories: ReviewCategory[]): Set<Area> {
	if (mode === 'continuity') return new Set(['continuity']);
	if (categories.length === 0) return new Set(['general']);
	const out = new Set<Area>(categories);
	if (categories.includes('lore')) out.add('continuity');
	return out;
}

function areasOverlap(a: Set<Area>, b: Set<Area>): boolean {
	const outsideGeneral = (x: Set<Area>) =>
		[...x].every((a) => a === 'continuity' || a === 'queries');
	const general = (x: Set<Area>, y: Set<Area>) => x.has('general') && !outsideGeneral(y);
	if (general(a, b) || general(b, a)) return true;
	for (const area of a) if (b.has(area)) return true;
	return false;
}

function scopesOverlap(job: RunningAssistantJob, request: ReviewRequest): boolean {
	if (job.universeId) return job.universeId === request.universeId;
	if (job.storyId !== request.storyId) return false;
	// A whole-story review includes every chapter; two chapters overlap only
	// when they are the same one.
	if (!job.chapterId || !request.chapterId) return true;
	return job.chapterId === request.chapterId;
}

const AREA_LABELS: Record<ReviewCategory, string> = {
	mechanics: 'spelling and grammar',
	prose: 'prose and style',
	lore: 'entities and lore',
	queries: 'fact and canon queries'
};

export function areasLabel(job: RunningAssistantJob): string {
	if (job.mode === 'continuity') {
		return job.universeId ? 'continuity between the stories' : 'continuity between the scenes';
	}
	const categories = job.categories ?? [];
	const parts = categories.length
		? categories.map((category) => AREA_LABELS[category])
		: ['general notes'];
	if (job.patterns) parts.push('habits that repeat in the prose');
	// Commas only: the labels hold "and" themselves.
	return parts.join(', ');
}

export function overlappingReviews(
	running: RunningAssistantJob[],
	request: ReviewRequest
): RunningReviewOverlap[] {
	const wanted = areas('full', request.categories);
	// Without the universe, which would key the request as a universe pass.
	const requestKey = reviewScopeKey({
		storyId: request.storyId,
		chapterId: request.chapterId,
		categories: request.categories,
		patterns: request.patterns
	});
	const out: RunningReviewOverlap[] = [];
	for (const job of running) {
		if (job.kind !== 'review' || !scopesOverlap(job, request)) continue;
		if (!areasOverlap(areas(job.mode, job.categories ?? []), wanted)) continue;
		const same =
			job.mode === 'full' &&
			!job.universeId &&
			reviewScopeKey({
				storyId: job.storyId ?? undefined,
				chapterId: job.chapterId ?? undefined,
				categories: job.categories,
				patterns: job.patterns
			}) === requestKey;
		out.push({ title: job.title, areas: areasLabel(job), same });
	}
	return out;
}
