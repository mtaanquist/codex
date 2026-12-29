import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serverOrigin, serverPage } from './server-address.js';

test('reads the address a writer types', () => {
	assert.equal(serverOrigin(' codex.example.com/login '), 'https://codex.example.com');
	assert.equal(serverOrigin('localhost:3000'), 'https://localhost:3000');
	assert.equal(serverOrigin('http://192.168.1.5:3000'), 'http://192.168.1.5:3000');
	for (const wrong of ['', 'file:///etc/passwd', 'not an address']) {
		assert.equal(serverOrigin(wrong), null);
	}
});

test('reads a key from the account page', () => {
	const key = ' https://codex.example.com/login/link?token=aB-_9\n';
	assert.equal(serverOrigin(key), 'https://codex.example.com');
	assert.equal(serverPage(key), '/login/link?token=aB-_9');
	assert.equal(serverPage('codex.example.com/stories'), '/');
});
