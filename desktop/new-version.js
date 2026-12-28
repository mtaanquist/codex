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

/**
 * Whether a release's file installs the app on this system (see `artifactName`
 * in package.json).
 * @param {string} name @param {string} platform @param {string} arch
 */
export function isInstallerFor(name, platform, arch) {
	if (platform === 'darwin') return name.endsWith(`-mac-${arch}.dmg`);
	if (platform === 'win32') return name.endsWith(`-win-${arch}.exe`);
	return name.endsWith(`-linux-${arch === 'x64' ? 'amd64' : arch}.deb`);
}
