export type SceneSpot = { chapterId: string | null; index: number };

// Where Move up and Move down put a scene: past its neighbour, or into the
// group before or after at the ends. groups: the outline as it reads, with the
// unfiled scenes (chapterId null) last. The index counts the scene itself while
// it is still in its old place, as a drop does. Null when there is no such spot.
export function neighbourSpot(
	groups: { chapterId: string | null; sceneIds: string[] }[],
	sceneId: string,
	direction: 'up' | 'down'
): SceneSpot | null {
	const at = groups.findIndex((group) => group.sceneIds.includes(sceneId));
	if (at === -1) return null;
	const { chapterId, sceneIds } = groups[at];
	const index = sceneIds.indexOf(sceneId);
	if (direction === 'up') {
		if (index > 0) return { chapterId, index: index - 1 };
		const before = groups[at - 1];
		return before ? { chapterId: before.chapterId, index: before.sceneIds.length } : null;
	}
	if (index < sceneIds.length - 1) return { chapterId, index: index + 2 };
	const after = groups[at + 1];
	return after ? { chapterId: after.chapterId, index: 0 } : null;
}
