import { describe, expect, it } from 'vitest';
import { readErrorBody } from './stream.ts';

function body(parts: string[], seen: { pulled: number; closed: boolean }) {
	return {
		[Symbol.asyncIterator]() {
			let i = 0;
			return {
				async next() {
					if (i >= parts.length) return { value: undefined, done: true as const };
					seen.pulled += 1;
					return { value: new TextEncoder().encode(parts[i++]), done: false as const };
				},
				async return() {
					seen.closed = true;
					return { value: undefined, done: true as const };
				}
			};
		}
	};
}

describe('readErrorBody', () => {
	it('reads a short body whole', async () => {
		const seen = { pulled: 0, closed: false };
		expect(await readErrorBody({ body: body(['{"error":', '"no"}'], seen) })).toBe(
			'{"error":"no"}'
		);
	});

	it('stops at the limit and closes the body without reading the rest', async () => {
		const seen = { pulled: 0, closed: false };
		const parts = ['a'.repeat(6), 'b'.repeat(6), 'c'.repeat(6), 'd'.repeat(6)];
		expect(await readErrorBody({ body: body(parts, seen) }, 10)).toBe('aaaaaabbbb');
		expect(seen.pulled).toBe(2);
		expect(seen.closed).toBe(true);
	});

	it('does not split a multi-byte character at the limit into garbage', async () => {
		const seen = { pulled: 0, closed: false };
		// "e" with an acute accent is two bytes; the limit falls between them.
		const text = await readErrorBody({ body: body(['abcé'], seen) }, 4);
		expect(text.startsWith('abc')).toBe(true);
	});
});
