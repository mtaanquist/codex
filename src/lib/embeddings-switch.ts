import { askConfirm } from '#lib/confirm.svelte';

// Said on every change of the Embeddings connection in use. The page cannot
// tell which index the change leaves current; the server's notice says so.
export const INDEX_NOTE =
	' Indexing that is running stops, and if embeddings then run on another model or server, search by meaning needs a new index. Indexing again takes a while and, on a paid service, costs money.';

export function confirmEmbeddingsModel() {
	return askConfirm({
		title: 'Change the embeddings model?',
		body: INDEX_NOTE.trim(),
		confirmLabel: 'Change model'
	});
}

// first: no Embeddings connection is in use yet.
export function confirmEmbeddingsSwitch(first: boolean) {
	return askConfirm({
		title: first ? 'Use this embeddings connection?' : 'Switch embeddings connection?',
		body: INDEX_NOTE.trim(),
		confirmLabel: first ? 'Use connection' : 'Switch connection'
	});
}
