// A scene editor's version held after Load newer version (SceneConflictFlow kept):
// which parts of it each conflict copy gave, so declining one copy lets go
// only what that copy gave (#2719).

type Edited = { bodyEdited: boolean; titleEdited: boolean };
export type HeldPart = { id: string; body: boolean; title: boolean };

/** The parts the newest copy gives the held version on this load: those the
 * writer changed that it does not hold yet (all of them on a first load). */
export const partsGiven = (kept: Edited | null, now: Edited) => ({
	body: now.bodyEdited && !kept?.bodyEdited,
	title: now.titleEdited && !kept?.titleEdited
});

/** The held version once the writer declined copy id: the parts it gave are let
 * go, and the whole version once nothing of it is left (null). */
export function withoutCopy<T extends Edited>(
	kept: T | null,
	parts: HeldPart[],
	id: string
): T | null {
	const from = parts.find((part) => part.id === id);
	if (!kept || !from) return kept;
	const left = {
		...kept,
		bodyEdited: kept.bodyEdited && !from.body,
		titleEdited: kept.titleEdited && !from.title
	};
	return left.bodyEdited || left.titleEdited ? left : null;
}
