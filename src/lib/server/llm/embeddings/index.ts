// The writer's embeddings model: the setting, the adapter, and embed(). See
// ./embed.ts for the entry point the indexing job calls.
export {
	embed,
	testEmbeddings,
	EmbeddingsDisabledError,
	ModelChangedError,
	EMBED_BATCH_SIZE,
	type EmbedDeps
} from './embed.ts';
export {
	embeddingsSettings,
	embeddingsView,
	EmbeddingsKeyError,
	saveEmbeddingsConfig
} from './config.ts';
export type { EmbeddingsProvider } from './openai.ts';
