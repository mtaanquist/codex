import { formatNumber, pluralSuffix } from '#lib/format';

// The search index of one universe as the account page and the universe page
// show it. The shape of embeddingIndexStatus in
// #lib/server/llm/embeddings/scene-index.ts, which explains each state.
export type SearchIndexState = 'off' | 'deleted' | 'partial' | 'current' | 'model-changed';
export type SearchIndexStatus = {
	universeId: string;
	name: string;
	state: SearchIndexState;
	held: boolean;
	scenes: number;
	indexed: number;
};

// What the estimate of /api/assistant/embeddings-index sends back.
export type IndexEstimate = {
	model: string;
	server: string;
	price: number | null;
	scenes: number;
	estTokens: number;
	estCostUsd?: number;
	confirm: boolean;
};

type Shown = { running: boolean; ready: boolean; autoIndex: boolean };

// One sentence on how far the index is, and what to select next. The buttons
// it names show only while embeddings are ready.
export function indexStatusText(index: SearchIndexStatus, shown: Shown): string {
	const of = `${formatNumber(index.indexed)} of ${formatNumber(index.scenes)} scene${pluralSuffix(index.scenes)} indexed`;
	if (shown.running) return `Indexing: ${of}.`;
	if (index.held) return 'Not indexed. Waiting for you: select Index to build it.';
	// A deleted index is worth saying only while others index on their own.
	if (index.state === 'off' || (index.state === 'deleted' && !shown.autoIndex)) {
		return 'Not indexed.';
	}
	const ready = shown.ready;
	if (index.state === 'deleted') {
		return ready
			? 'Not indexed. It will not be indexed on its own. Select Index to build it.'
			: 'Not indexed. It will not be indexed on its own.';
	}
	if (index.state === 'model-changed') {
		return ready
			? 'Indexed with another embeddings model or server. Index it again to search it.'
			: 'Indexed with another embeddings model or server.';
	}
	if (index.state === 'partial') {
		if (index.indexed === 0) {
			return ready ? 'Nothing indexed yet. Select Index to start.' : 'Nothing indexed yet.';
		}
		return ready
			? `Not finished: ${of}. Select Continue to index the rest.`
			: `Not finished: ${of}.`;
	}
	return index.indexed === index.scenes
		? `Up to date: ${of}. Changes are indexed as you write.`
		: `Catching up: ${of}. Changes are indexed as you write.`;
}

// The short label of the universe page's status pill.
export function indexStatusLabel(index: SearchIndexStatus, running: boolean): string {
	if (running) return 'Indexing';
	if (index.held) return 'Waiting for you';
	switch (index.state) {
		case 'current':
			return 'Indexed';
		case 'partial':
			return index.indexed > 0 ? 'Partly indexed' : 'Not indexed';
		case 'deleted':
			return 'Index deleted';
		// Made with another model or server, so it cannot be searched.
		case 'model-changed':
			return 'Out of date';
		case 'off':
			return 'Not indexed';
	}
}

// The button that builds the index, or null when there is nothing to do.
export function indexActionLabel(index: SearchIndexStatus): string | null {
	if (index.state === 'current') return null;
	if (index.state === 'partial') return index.indexed > 0 ? 'Continue' : 'Index';
	if (index.state === 'model-changed') return 'Index again';
	return 'Index';
}

export function estimatePhrase(estimate: IndexEstimate): string {
	const size = `${formatNumber(estimate.scenes)} scene${pluralSuffix(estimate.scenes)}, about ${formatNumber(estimate.estTokens)} tokens`;
	if (estimate.estCostUsd === undefined) return size;
	return estimate.estCostUsd < 0.01
		? `${size} (less than $0.01)`
		: `${size} (about $${estimate.estCostUsd.toFixed(2)})`;
}
