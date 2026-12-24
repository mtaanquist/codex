import { describe, it, expect, vi } from 'vitest';

vi.mock('#lib/server/db', () => ({ db: {} }));
vi.mock('#lib/server/oidc-email', () => ({ emailSecurityChange: vi.fn() }));
vi.mock('#lib/server/passkeys', () => ({
	PASSKEY_CHALLENGE_COOKIE: 'pk_challenge',
	finishPasskeyRegistration: vi.fn()
}));

const { emailSecurityChange } = await import('#lib/server/oidc-email');
const { finishPasskeyRegistration } = await import('#lib/server/passkeys');
const { POST } = await import('./+server');

const post = () =>
	POST({
		cookies: { get: vi.fn(), delete: vi.fn() },
		locals: { user: { id: 'user-1' } },
		request: new Request('http://localhost/', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ response: {}, name: 'phone' })
		}),
		url: new URL('http://localhost/api/passkeys/register')
	} as never);

describe('passkey register', () => {
	it('emails the owner about an added passkey, and only then', async () => {
		vi.mocked(finishPasskeyRegistration).mockResolvedValueOnce({ ok: false, reason: 'No.' });
		await expect(post()).rejects.toMatchObject({ status: 400 });
		expect(emailSecurityChange).not.toHaveBeenCalled();

		vi.mocked(finishPasskeyRegistration).mockResolvedValueOnce({ ok: true });
		expect((await post()).status).toBe(200);
		expect(emailSecurityChange).toHaveBeenCalledWith(
			'user-1',
			'A passkey was added to your account'
		);
	});
});
