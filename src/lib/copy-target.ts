// What an unsaved copy on the device is of, as its target names it: a scene's
// text from its Write pane ("scene:<id>") or the review centre ("review:<id>"),
// a note ("note:<id>"), or an entry as opened in a story
// ("characters:<id>:<story id, or none at universe scope>"). A version held
// after a conflict has the same target with ":held" (record-conflict).
export type CopyTarget = {
	kind: 'scene' | 'review' | 'note' | 'characters' | 'places' | 'lore';
	id: string;
	storyId: string | null;
	held: boolean;
};

const TARGET = /^(?:(scene|review|note):([^:]+)|(characters|places|lore):([^:]+):([^:]*))(:held)?$/;

export function parseTarget(target: unknown): CopyTarget | null {
	const match = typeof target === 'string' ? TARGET.exec(target) : null;
	if (!match) return null;
	return {
		kind: (match[1] ?? match[3]) as CopyTarget['kind'],
		id: match[2] ?? match[4],
		storyId: match[5] || null,
		held: match[6] !== undefined
	};
}

export const isSceneText = (target: CopyTarget | null) =>
	target?.kind === 'scene' || target?.kind === 'review';
