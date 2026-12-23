import { describe, expect, it } from 'vitest';
import { MAX_EMAIL_LENGTH } from './signup';
import { formEmail, formText } from './validation';

describe('formText', () => {
	it('returns the field value, or an empty string when it is missing', () => {
		const data = new FormData();
		data.set('title', 'The Long Road');
		expect(formText(data, 'title')).toBe('The Long Road');
		expect(formText(data, 'missing')).toBe('');
	});
});

describe('formEmail', () => {
	it('reads the address as accounts store it, and cuts one too long to be real', () => {
		const data = new FormData();
		data.set('email', ' Nora@Example.com ');
		expect(formEmail(data)).toBe('nora@example.com');
		data.set('email', 'x'.repeat(10_000));
		expect(formEmail(data)).toHaveLength(MAX_EMAIL_LENGTH + 1);
	});
});
