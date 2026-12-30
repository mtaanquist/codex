// The character-arc instruction: from the scenes a character appears in across the
// universe, in reading order (each as its summary, or the passage around the mention),
// a short account of what happens to them. No tools. It states no language: its request
// is the fingerprint that says whether a stored arc is current (see arcRequests).

import type { SummaryLength } from './summary.ts';

export type ArcScene = {
	storyTitle: string;
	sceneTitle: string | null;
	// The scene's summary, or the passage around the mention when it has none.
	text: string;
	passage?: boolean;
};

export function buildArcMessage(
	name: string,
	scenes: ArcScene[],
	length: SummaryLength = 'short'
): string {
	const lines = scenes.map((scene, i) => {
		const where = [scene.storyTitle, scene.sceneTitle ?? ''].filter(Boolean).join(' / ');
		return `${i + 1}. [${where}${scene.passage ? ', passage only' : ''}] ${scene.text}`;
	});
	return [
		`Write a short account of what happens to the character "${name}" across these stories, in the order given.`,
		'Cover where they start, what changes for them, and where they are at the end of the latest scene. Use only what the scenes below support; never invent events.',
		`Reply with only the account, in plain prose of ${length === 'detailed' ? 'one or two short paragraphs' : 'at most five sentences'} - no preamble, no heading, no list. When the scenes span more than one story, name the story at each turn.`,
		...(scenes.some((scene) => scene.passage)
			? [
					'A scene marked "passage only" is the text around the first mention of the character, not the whole scene. Do not guess at what it leaves out.'
				]
			: []),
		'Write in the same language as the scenes.',
		'',
		'---',
		lines.join('\n')
	].join('\n');
}
