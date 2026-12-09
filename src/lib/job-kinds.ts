// The kinds of background job the activity center follows, shared by the
// browser and the server.
export const JOB_KINDS = [
	'review',
	'summaries',
	'enrich',
	'arc',
	'details',
	'draft',
	'reply',
	'embeddings',
	'narration'
] as const;

export type JobKind = (typeof JOB_KINDS)[number];

export function isJobKind(value: unknown): value is JobKind {
	return (JOB_KINDS as readonly unknown[]).includes(value);
}
