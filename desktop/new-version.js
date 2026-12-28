/**
 * Whether a release tag is newer than the version that runs.
 * @param {string} tag @param {string} version
 */
export function isNewer(tag, version) {
	const [theirs, ours] = [tag, version].map((text) =>
		/^v?(\d+)\.(\d+)\.(\d+)$/.exec(text)?.slice(1).map(Number)
	);
	if (!theirs || !ours) return false;
	const differs = theirs.findIndex((part, index) => part !== ours[index]);
	return differs !== -1 && theirs[differs] > ours[differs];
}
