import { askConfirm } from '#lib/confirm.svelte';

// A switch to an Embeddings connection on another model or server leaves the
// search index out of date, so it asks first. stales: the profiles that
// would (the account page's embeddingsSwitchStales).
export async function confirmEmbeddingsSwitch(stales: string[], profileId: string) {
	return (
		!stales.includes(profileId) ||
		askConfirm({
			title: 'Switch embeddings connection?',
			body: 'This connection runs another model or server, so your search index goes out of date and indexing that is running stops. Indexing again takes a while and, on a paid service, costs money. Switching back makes the current index current again.',
			confirmLabel: 'Switch connection'
		})
	);
}
