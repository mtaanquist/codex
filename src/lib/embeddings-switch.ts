import { askConfirm } from '#lib/confirm.svelte';

// A switch to an Embeddings connection on another model or server, while an
// index exists, leaves it out of date or stops its run, so it asks first.
// stales: the profiles ('' for none) that would (embeddingsSwitchStales).
export async function confirmEmbeddingsSwitch(stales: string[], profileId: string) {
	return (
		!stales.includes(profileId) ||
		askConfirm({
			title: 'Switch embeddings connection?',
			body: 'This connection runs another model or server. Indexing that is running stops, and an index made with another model or server reads as out of date until you index again or switch back. Indexing again takes a while and, on a paid service, costs money.',
			confirmLabel: 'Switch connection'
		})
	);
}
