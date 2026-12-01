import { describe, expect, it } from 'vitest';
import { EXTRA_PARAMS_MESSAGE, extraParamsProblem, reservedParamsMessage } from './reserved-params';

describe('extraParamsProblem', () => {
	it('takes an object, or nothing', () => {
		expect(extraParamsProblem('')).toBe('');
		expect(extraParamsProblem('  ')).toBe('');
		expect(extraParamsProblem('{"top_p": 0.9}')).toBe('');
	});

	it('refuses text that is not a JSON object, as the server does', () => {
		for (const text of ['{top_p', '[1]', '5', 'null', '"x"']) {
			expect(extraParamsProblem(text)).toBe(EXTRA_PARAMS_MESSAGE);
		}
	});

	it('refuses a field Codex sets itself, with the server message', () => {
		expect(extraParamsProblem('{"max_tokens": 500, "top_p": 1}')).toBe(
			'Codex sets max_tokens itself. Remove it from your extra settings.'
		);
		expect(reservedParamsMessage(['stream', 'model', 'stream'])).toBe(
			'Codex sets model, stream itself. Remove them from your extra settings.'
		);
	});
});
