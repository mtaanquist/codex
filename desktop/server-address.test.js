import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serverOrigin } from './server-address.js';

test('reads the address a writer types', () => {
	assert.equal(serverOrigin(' codex.example.com/login '), 'https://codex.example.com');
	assert.equal(serverOrigin('localhost:3000'), 'https://localhost:3000');
	assert.equal(serverOrigin('http://192.168.1.5:3000'), 'http://192.168.1.5:3000');
	for (const wrong of ['', 'file:///etc/passwd', 'not an address']) {
		assert.equal(serverOrigin(wrong), null);
	}
});
