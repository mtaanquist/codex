import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import { identityProviderName, listIdentities, oidcSettings } from '#lib/server/oidc';
import { emailSecurityChange } from '#lib/server/oidc-email';
import { resetPassword } from '#lib/server/password-reset';
import { formText } from '#lib/server/validation';

export const load: PageServerLoad = async ({ url }) => {
	// Carry the token to the form so it survives the round trip without the user
	// seeing or retyping it.
	return { token: url.searchParams.get('token') ?? '' };
};

export const actions: Actions = {
	default: async ({ request }) => {
		const data = await request.formData();
		const token = formText(data, 'token');
		const password = formText(data, 'password');

		const result = await resetPassword(db, token, password);
		if (!result.ok) {
			return fail(400, { message: result.reason });
		}
		await emailSecurityChange(result.userId, 'The password of your account was changed');
		// A reset takes back an account, but a provider someone else connected
		// still signs them in, so the owner is shown what is connected (with the
		// provider's email only when it is an address, see providerEmail).
		const settings = oidcSettings();
		const providers = (await listIdentities(db, result.userId)).map((row) => {
			const name = identityProviderName(row.issuer, settings);
			return row.email ? `${name} (${row.email})` : name;
		});
		return { done: true, providers };
	}
};
