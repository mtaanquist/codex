import type { SyncOp } from './server/sync-ops';
import type { ReviewSuggestion, ReviewThread } from './review-ui';

// A story as the offline page shows it (#2053): the offline copy as the
// server last sent it (offline-copy.ts), with the changes queued on this
// device since (outbox.ts) laid on top, the way the server will apply them.
// Scene text is not here: the editor puts back its own unsaved copy.

type OfflineChapter = { id: string; title: string | null; summaryMd: string | null };
export type OfflineScene = {
	id: string;
	chapterId: string | null;
	title: string | null;
	bodyMd: string;
	status: string;
	summaryMd: string | null;
	trashed: boolean;
};
export type OfflineStory = {
	id: string;
	title: string;
	chapters: OfflineChapter[];
	// Live scenes per chapter, in order; the key null holds those outside any.
	order: Map<string | null, string[]>;
	scenes: Map<string, OfflineScene>;
	reviews: Map<string, { threads: ReviewThread[]; suggestions: ReviewSuggestion[] }>;
};

type Row = { kind: string; value: Record<string, unknown> };
const str = (value: unknown) => (typeof value === 'string' ? value : null);
const num = (value: unknown) => (typeof value === 'number' ? value : 0);

/** The story from its stored rows (offline-copy's story index), with ops. */
export function offlineStory(storyId: string, rows: Row[], ops: SyncOp[]): OfflineStory | null {
	const story = rows.find((row) => row.kind === 'stories')?.value;
	if (!story || story.deletedAt) return null;
	const of = (kind: string) => rows.filter((row) => row.kind === kind).map((row) => row.value);
	const chapters = of('chapters')
		.sort((a, b) => num(a.position) - num(b.position))
		.map((c) => ({ id: String(c.id), title: str(c.title), summaryMd: str(c.summaryMd) }));
	const scenes = new Map<string, OfflineScene>();
	const order = new Map<string | null, string[]>([[null, []]]);
	for (const chapter of chapters) order.set(chapter.id, []);
	for (const s of of('scenes').sort((a, b) => num(a.globalPosition) - num(b.globalPosition))) {
		const scene: OfflineScene = {
			id: String(s.id),
			chapterId: str(s.chapterId),
			title: str(s.title),
			bodyMd: str(s.bodyMd) ?? '',
			status: str(s.status) ?? 'draft',
			summaryMd: str(s.summaryMd),
			trashed: Boolean(s.deletedAt)
		};
		scenes.set(scene.id, scene);
		if (!scene.trashed) (order.get(scene.chapterId) ?? order.get(null)!).push(scene.id);
	}
	const reviews = new Map(
		of('reviews').map((r) => [
			String(r.sceneId),
			{
				threads: structuredClone(r.threads ?? []) as ReviewThread[],
				suggestions: structuredClone(r.suggestions ?? []) as ReviewSuggestion[]
			}
		])
	);
	const view: OfflineStory = {
		id: storyId,
		title: str(story.title) ?? 'Untitled story',
		chapters,
		order,
		scenes,
		reviews
	};
	for (const op of ops) if (op.storyId === storyId) apply(view, op);
	return view;
}

// Takes the scene out of the order, wherever it is.
function unplace(view: OfflineStory, sceneId: string) {
	for (const list of view.order.values()) {
		const at = list.indexOf(sceneId);
		if (at >= 0) list.splice(at, 1);
	}
}

// After afterId (first when null); at the end when afterId is not there,
// outside any chapter when the chapter is not, as the server does.
function place(
	view: OfflineStory,
	sceneId: string,
	chapterId: string | null,
	afterId: string | null
) {
	const scene = view.scenes.get(sceneId);
	const list = view.order.get(chapterId) ?? view.order.get(null)!;
	if (scene) scene.chapterId = view.order.has(chapterId) ? chapterId : null;
	const at = afterId === null ? 0 : list.indexOf(afterId) + 1 || list.length;
	list.splice(at, 0, sceneId);
}

function apply(view: OfflineStory, op: SyncOp) {
	switch (op.type) {
		case 'chapter.create':
			if (view.order.has(op.chapterId)) break;
			view.chapters.push({ id: op.chapterId, title: op.title ?? null, summaryMd: null });
			view.order.set(op.chapterId, []);
			break;
		case 'chapter.rename': {
			const chapter = view.chapters.find((c) => c.id === op.chapterId);
			if (chapter) chapter.title = op.title;
			break;
		}
		case 'chapter.move': {
			const from = view.chapters.findIndex((c) => c.id === op.chapterId);
			if (from < 0) break;
			const [chapter] = view.chapters.splice(from, 1);
			const at =
				op.afterId === null
					? 0
					: view.chapters.findIndex((c) => c.id === op.afterId) + 1 || view.chapters.length;
			view.chapters.splice(at, 0, chapter);
			break;
		}
		case 'scene.create':
			if (view.scenes.has(op.sceneId)) break;
			view.scenes.set(op.sceneId, {
				id: op.sceneId,
				chapterId: op.chapterId,
				title: null,
				bodyMd: '',
				status: 'draft',
				summaryMd: null,
				trashed: false
			});
			place(view, op.sceneId, op.chapterId, (view.order.get(op.chapterId) ?? []).at(-1) ?? null);
			break;
		case 'scene.move':
			if (!view.scenes.has(op.sceneId) || view.scenes.get(op.sceneId)!.trashed) break;
			unplace(view, op.sceneId);
			place(view, op.sceneId, op.chapterId, op.afterId);
			break;
		case 'scene.trash': {
			const scene = view.scenes.get(op.sceneId);
			if (!scene || scene.trashed) break;
			scene.trashed = true;
			unplace(view, op.sceneId);
			break;
		}
		case 'scene.restore': {
			const scene = view.scenes.get(op.sceneId);
			if (!scene || !scene.trashed) break;
			scene.trashed = false;
			place(
				view,
				scene.id,
				scene.chapterId,
				(view.order.get(scene.chapterId) ?? []).at(-1) ?? null
			);
			break;
		}
		case 'thread.reply':
		case 'suggestion.reply': {
			const thread = [...view.reviews.values()]
				.flatMap((r) => r.threads)
				.find((t) =>
					op.type === 'thread.reply' ? t.id === op.threadId : t.suggestionId === op.suggestionId
				);
			const comment = {
				id: op.id,
				body: op.body,
				authorName: 'You',
				isOwner: true,
				isAssistant: false,
				mine: true,
				createdAt: new Date().toISOString()
			};
			if (thread) thread.comments.push(comment);
			else if (op.type === 'suggestion.reply') {
				const suggestion = findSuggestion(view, op.suggestionId);
				if (!suggestion) break;
				view.reviews.get(suggestion.sceneId)?.threads.push({
					id: op.id,
					sceneId: suggestion.sceneId,
					suggestionId: op.suggestionId,
					anchor: null,
					anchorLost: false,
					resolvedAt: null,
					createdAt: comment.createdAt,
					comments: [comment]
				});
			}
			break;
		}
		case 'thread.resolve':
		case 'thread.reopen':
			for (const review of view.reviews.values()) {
				const thread = review.threads.find((t) => t.id === op.threadId);
				if (thread)
					thread.resolvedAt = op.type === 'thread.resolve' ? new Date().toISOString() : null;
			}
			break;
		case 'suggestion.accept':
		case 'suggestion.reject': {
			const suggestion = findSuggestion(view, op.suggestionId);
			if (suggestion) suggestion.status = op.type === 'suggestion.accept' ? 'accepted' : 'rejected';
			break;
		}
	}
}

function findSuggestion(view: OfflineStory, id: string) {
	for (const review of view.reviews.values()) {
		const found = review.suggestions.find((s) => s.id === id);
		if (found) return found;
	}
	return undefined;
}

/** The live scenes in reading order: each chapter's, then those outside any. */
export function readingOrder(view: OfflineStory): OfflineScene[] {
	return [...view.chapters.map((c) => c.id), null].flatMap((id) =>
		(view.order.get(id) ?? []).map((sceneId) => view.scenes.get(sceneId)!)
	);
}

/** The scene.move that takes a scene one step up or down, across chapter
 * edges; null at the very top or bottom. */
export function stepMove(
	view: OfflineStory,
	sceneId: string,
	direction: -1 | 1
): { chapterId: string | null; afterId: string | null } | null {
	const groups: (string | null)[] = [...view.chapters.map((c) => c.id), null];
	const g = groups.findIndex((id) => view.order.get(id)?.includes(sceneId));
	if (g < 0) return null;
	const list = view.order.get(groups[g])!.filter((id) => id !== sceneId);
	const at = view.order.get(groups[g])!.indexOf(sceneId) + direction;
	if (at >= 0 && at <= list.length) {
		return { chapterId: groups[g], afterId: at === 0 ? null : list[at - 1] };
	}
	const next = groups[g + direction];
	if (next === undefined) return null;
	const target = view.order.get(next) ?? [];
	return { chapterId: next, afterId: direction === 1 ? null : (target.at(-1) ?? null) };
}

/** Where a page load that found no connection was going (from=, as the service
 * worker sends it): a story's pane and scene, the library (home), or another
 * page of this site, by path. */
export function pageFrom(
	from: string,
	origin: string,
	home: string
): { story: string | null; scene: string | null; pane: string | null; from?: string } {
	const library = { story: null, scene: null, pane: null };
	let url: URL;
	try {
		url = new URL(from, origin);
	} catch {
		return library;
	}
	// Only a path on this site: "//host" (or "/.//host") would leave it.
	if (url.origin !== origin || url.pathname.startsWith('//')) return library;
	const scene = url.searchParams.get('scene');
	const story = url.pathname.match(/\/stories\/([^/]+)(?:\/(plan|review))?\/?$/);
	if (story) return { story: story[1], scene, pane: story[2] ?? null };
	if (url.pathname === new URL(home, origin).pathname) return library;
	return { ...library, from: url.pathname + url.search };
}
