import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import { verifyCredentials } from '#lib/server/auth';
import {
	ACCOUNT_GATE_MESSAGES,
	continueSignIn,
	LOGIN_ACCOUNT_LIMIT,
	LOGIN_IP_LIMIT,
	LOGIN_WINDOW_MS
} from '#lib/server/sign-in';
import { signupMode } from '#lib/server/settings';
import {
	oidcErrorMessage,
	oidcLoginOption,
	oidcNoticeMessage,
	oidcSettings
} from '#lib/server/oidc';
import { addressKey, rateLimit } from '#lib/server/rate-limit';
import { logEvent } from '#lib/server/log';
import { formEmail, formText } from '#lib/server/validation';

// The mode, not a boolean: what the page says about getting an account depends
// on whether a visitor without an invite code can finish a sign-up.
export const load: PageServerLoad = async ({ url }) => {
	const [mode, oidc] = await Promise.all([signupMode(db), oidcLoginOption()]);
	// The provider callback lands back here with a code when it cannot sign in.
	const oidcError = oidcErrorMessage(
		url.searchParams.get('oidc_error'),
		oidc?.name ?? oidcSettings()?.name ?? 'your sign-in provider'
	);
	// Or with what happens next for an account it has just made.
	const oidcNotice = oidcNoticeMessage(url.searchParams.get('oidc_notice'));
	return { signupMode: mode, oidc, oidcError, oidcNotice };
};

export const actions: Actions = {
	default: async ({ request, cookies, getClientAddress }) => {
		const data = await request.formData();
		const email = formEmail(data);
		const password = formText(data, 'password');

		if (!email || !password) {
			return fail(400, { email, message: 'Enter your email and password.' });
		}

		const tooMany = () => {
			logEvent('warn', 'login.rate_limited', { email });
			return fail(429, {
				email,
				message: 'Too many sign-in attempts. Wait a few minutes and try again.'
			});
		};
		if (
			!rateLimit(`login:ip:${addressKey(getClientAddress())}`, LOGIN_IP_LIMIT, LOGIN_WINDOW_MS)
				.allowed
		) {
			return tooMany();
		}
		if (!rateLimit(`login:${email}`, LOGIN_ACCOUNT_LIMIT, LOGIN_WINDOW_MS).allowed) {
			return tooMany();
		}

		const result = await verifyCredentials(db, email, password);
		const wrong = () => {
			logEvent('info', 'login.failed', { email });
			return fail(400, { email, message: 'Wrong email or password.' });
		};
		if (result.status === 'invalid') return wrong();
		if (result.status !== 'ok') {
			return fail(403, { email, message: ACCOUNT_GATE_MESSAGES[result.status] });
		}

		const next = await continueSignIn(
			db,
			result.user.id,
			{ request, cookies, getClientAddress },
			'password',
			{ passwordHash: result.passwordHash! }
		);
		// The password was changed while this request ran.
		if (!next) return wrong();
		redirect(303, next);
	}
};
