import { trackedJobs } from '#lib/activity.svelte';
import { startEmbeddingsIndex } from '#lib/assistant-actions';
import { askConfirm } from '#lib/confirm.svelte';
import { apiErrorMessage } from '#lib/format';
import type { IndexEstimate } from '#lib/search-index';

type Target = { universeId: string; name: string };

export function indexRunning(universeId: string): boolean {
	return trackedJobs.list.some((job) => job.kind === 'embeddings' && job.universeId === universeId);
}

async function postIndex(method: 'POST' | 'DELETE', body: Record<string, unknown>) {
	return await fetch('/api/assistant/embeddings-index', {
		method,
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
}

// Building or deleting a universe's search index through
// /api/assistant/embeddings-index, shared by the account page and the universe
// page. Indexing runs in the background and shows in Background jobs. reload
// fetches the page data again after a change.
export class SearchIndexFlow {
	// The estimate waiting for the writer's answer.
	ask = $state<{ index: Target; estimate: IndexEstimate } | null>(null);
	// The universe whose request is in flight.
	busy = $state<string | null>(null);
	note = $state<{ universeId: string; text: string } | null>(null);
	#reload: () => Promise<unknown>;

	constructor(reload: () => Promise<unknown>) {
		this.#reload = reload;
	}

	// Count first, then index at once when it is small, or ask. always asks
	// whatever the size, after the settings changed under an earlier estimate.
	async askIndex(index: Target, always = false) {
		this.ask = null;
		if (!always) this.note = null;
		this.busy = index.universeId;
		let estimate: IndexEstimate | null = null;
		try {
			const response = await postIndex('POST', { universeId: index.universeId, estimate: true });
			if (response.ok) estimate = (await response.json()) as IndexEstimate;
			else {
				this.note = {
					universeId: index.universeId,
					text: await apiErrorMessage(response, 'Could not count what to index.')
				};
			}
		} catch {
			this.note = { universeId: index.universeId, text: 'Check your connection and try again.' };
		}
		this.busy = null;
		if (!estimate) return;
		if (estimate.confirm || always) {
			this.ask = { index, estimate };
			return;
		}
		await this.runIndex(index, estimate);
	}

	async runIndex(index: Target, estimate: IndexEstimate) {
		this.ask = null;
		this.note = null;
		this.busy = index.universeId;
		let changed: string | null = null;
		try {
			await startEmbeddingsIndex({
				universeId: index.universeId,
				name: `"${index.name}"`,
				estimated: { model: estimate.model, server: estimate.server, price: estimate.price },
				onJobId: (_jobId, failure) => {
					if (failure?.reason === 'rejected' && failure.status === 412) changed = failure.message;
				}
			});
		} finally {
			this.busy = null;
		}
		if (changed !== null) {
			// Reload first, so the settings shown match the new estimate.
			await this.#reload();
			this.note = { universeId: index.universeId, text: changed };
			await this.askIndex(index, true);
			return;
		}
		// Also for a job that never started: the universe was turned on before
		// it was queued.
		await this.#reload();
	}

	async removeIndex(index: Target) {
		const go = await askConfirm({
			title: `Delete the index of "${index.name}"?`,
			body: 'Indexing stops, and what has been indexed is deleted. You can index it again later.',
			confirmLabel: 'Delete index'
		});
		if (!go) return;
		this.busy = index.universeId;
		try {
			const response = await postIndex('DELETE', { universeId: index.universeId });
			if (!response.ok) {
				this.note = {
					universeId: index.universeId,
					text: await apiErrorMessage(response, 'Could not delete the index.')
				};
			}
		} catch {
			this.note = { universeId: index.universeId, text: 'Check your connection and try again.' };
		}
		this.busy = null;
		await this.#reload();
	}
}

// Reloads when indexing one of the shown universes ends, however it was
// picked up (started here, or found running after a reload or in another
// tab), so the page shows where it stopped rather than the load's state. Call
// it while a component starts.
export function reloadWhenIndexingEnds(shown: () => string[], reload: () => Promise<unknown>) {
	let before: string[] = [];
	$effect(() => {
		const now = trackedJobs.list.flatMap((job) =>
			job.kind === 'embeddings' && job.universeId ? [job.universeId] : []
		);
		const ids = shown();
		const ended = before.some((id) => !now.includes(id) && ids.includes(id));
		before = now;
		if (ended) void reload();
	});
}
