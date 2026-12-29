import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isInstallerFor, isNewer } from './new-version.js';

test('compares releases by number', () => {
	assert.equal(isNewer('v6.0.1', '6.0.0'), true);
	assert.equal(isNewer('v6.10.0', '6.9.9'), true);
	assert.equal(isNewer('v6.0.0', '6.0.0'), false);
	assert.equal(isNewer('v5.9.9', '6.0.0'), false);
	assert.equal(isNewer('nightly', '6.0.0'), false);
});

test('knows its own installer by name', () => {
	const files = [
		'codex-library-6.0.0-mac-arm64.dmg',
		'codex-library-6.0.0-mac-x64.dmg',
		'codex-library-6.0.0-win-x64.exe',
		'codex-library-6.0.0-linux-amd64.deb',
		'codex-library-6.0.0-linux-x86_64.AppImage'
	];
	/** @param {string} platform @param {string} arch */
	const found = (platform, arch) => files.filter((name) => isInstallerFor(name, platform, arch));
	assert.deepEqual(found('darwin', 'x64'), [files[1]]);
	assert.deepEqual(found('win32', 'x64'), [files[2]]);
	assert.deepEqual(found('win32', 'arm64'), []);
	assert.deepEqual(found('linux', 'x64'), [files[3]]);
});
