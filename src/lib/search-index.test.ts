import { describe, expect, it } from 'vitest';
import {
	estimatePhrase,
	indexActionLabel,
	indexStatusLabel,
	indexStatusText,
	type SearchIndexStatus
} from './search-index';

const status = (over: Partial<SearchIndexStatus> = {}): SearchIndexStatus => ({
	universeId: 'u1',
	name: 'Saltmarsh',
	state: 'off',
	held: false,
	scenes: 4,
	indexed: 0,
	...over
});

describe('indexStatusLabel', () => {
	it('names each state', () => {
		expect(indexStatusLabel(status({ state: 'current', indexed: 4 }), false)).toBe('Indexed');
		expect(indexStatusLabel(status({ state: 'current', indexed: 3 }), false)).toBe('Indexed');
		expect(indexStatusLabel(status({ state: 'partial', indexed: 2 }), false)).toBe(
			'Partly indexed'
		);
		expect(indexStatusLabel(status({ state: 'partial', indexed: 0 }), false)).toBe('Not indexed');
		expect(indexStatusLabel(status({ state: 'off' }), false)).toBe('Not indexed');
		expect(indexStatusLabel(status({ state: 'model-changed', indexed: 0 }), false)).toBe(
			'Out of date'
		);
		expect(indexStatusLabel(status({ state: 'deleted' }), false)).toBe('Index deleted');
	});

	it('says waiting for you when held back, and indexing while a run goes', () => {
		expect(indexStatusLabel(status({ held: true }), false)).toBe('Waiting for you');
		expect(indexStatusLabel(status({ state: 'partial', indexed: 2 }), true)).toBe('Indexing');
		expect(indexStatusLabel(status({ held: true }), true)).toBe('Indexing');
	});
});

describe('indexActionLabel', () => {
	it('offers Index, Continue or Index again, and nothing when current', () => {
		expect(indexActionLabel(status({ state: 'off' }))).toBe('Index');
		expect(indexActionLabel(status({ state: 'deleted' }))).toBe('Index');
		expect(indexActionLabel(status({ state: 'partial', indexed: 2 }))).toBe('Continue');
		expect(indexActionLabel(status({ state: 'model-changed' }))).toBe('Index again');
		expect(indexActionLabel(status({ state: 'current', indexed: 4 }))).toBeNull();
	});

	it('offers Index, not Continue, when nothing is indexed yet', () => {
		const started = status({ state: 'partial', indexed: 0 });
		expect(indexActionLabel(started)).toBe('Index');
		expect(indexStatusText(started, { running: false, ready: true, autoIndex: true })).toBe(
			'Nothing indexed yet. Select Index to start.'
		);
	});
});

describe('indexStatusText', () => {
	const shown = { running: false, ready: true, autoIndex: true };

	it('counts the scenes while indexing', () => {
		expect(
			indexStatusText(status({ state: 'partial', indexed: 1 }), { ...shown, running: true })
		).toBe('Indexing: 1 of 4 scenes indexed.');
	});

	it('names the next button only while embeddings are ready', () => {
		const partial = status({ state: 'partial', indexed: 2 });
		expect(indexStatusText(partial, shown)).toBe(
			'Not finished: 2 of 4 scenes indexed. Select Continue to index the rest.'
		);
		expect(indexStatusText(partial, { ...shown, ready: false })).toBe(
			'Not finished: 2 of 4 scenes indexed.'
		);
	});

	it('mentions a deleted index only while others index on their own', () => {
		expect(indexStatusText(status({ state: 'deleted' }), shown)).toBe(
			'Not indexed. It will not be indexed on its own. Select Index to build it.'
		);
		expect(indexStatusText(status({ state: 'deleted' }), { ...shown, autoIndex: false })).toBe(
			'Not indexed.'
		);
	});

	it('tells a held universe to select Index', () => {
		expect(indexStatusText(status({ held: true }), shown)).toBe(
			'Not indexed. Waiting for you: select Index to build it.'
		);
	});

	it('says up to date or catching up when current', () => {
		expect(indexStatusText(status({ state: 'current', indexed: 4 }), shown)).toBe(
			'Up to date: 4 of 4 scenes indexed. Changes are indexed as you write.'
		);
		expect(indexStatusText(status({ state: 'current', indexed: 3 }), shown)).toBe(
			'Catching up: 3 of 4 scenes indexed. Changes are indexed as you write.'
		);
	});
});

describe('estimatePhrase', () => {
	const estimate = {
		model: 'm',
		server: 's',
		price: null,
		scenes: 1,
		estTokens: 60000,
		confirm: true
	};

	it('gives the size, and the cost when there is a price', () => {
		expect(estimatePhrase(estimate)).toBe('1 scene, about 60,000 tokens');
		expect(estimatePhrase({ ...estimate, estCostUsd: 0.004 })).toBe(
			'1 scene, about 60,000 tokens (less than $0.01)'
		);
		expect(estimatePhrase({ ...estimate, estCostUsd: 1.234 })).toBe(
			'1 scene, about 60,000 tokens (about $1.23)'
		);
	});
});
