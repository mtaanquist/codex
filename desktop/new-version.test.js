import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isNewer } from './new-version.js';

test('compares releases by number', () => {
	assert.equal(isNewer('v6.0.1', '6.0.0'), true);
	assert.equal(isNewer('v6.10.0', '6.9.9'), true);
	assert.equal(isNewer('v6.0.0', '6.0.0'), false);
	assert.equal(isNewer('v5.9.9', '6.0.0'), false);
	assert.equal(isNewer('nightly', '6.0.0'), false);
});
