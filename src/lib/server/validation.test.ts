import { describe, expect, it } from 'vitest';
import { MAX_EMAIL_LENGTH } from './signup';
import { formEmail, formText, readJson } from './validation';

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

describe('a null character', () => {
	const read = (body: unknown) =>
		readJson(new Request('http://localhost', { method: 'POST', body: JSON.stringify(body) }));

	it('is refused anywhere in a JSON body or a form field, and its written form is not', async () => {
		await expect(read({ fields: [{ value: 'a\u0000b' }] })).rejects.toMatchObject({ status: 400 });
		const written = { bodyMd: 'typed as \\u0000' };
		expect(await read(written)).toEqual(written);

		const data = new FormData();
		data.set('body', 'a\u0000b');
		expect(() => formText(data, 'body')).toThrow(expect.objectContaining({ status: 400 }));
	});
});
