import { fail } from '@sveltejs/kit';
import { publicOrigin } from '#lib/server/origin';
import type { Actions, PageServerLoad } from './$types';
import { db } from '#lib/server/db';
import {
	registerUser,
	signupAllowed,
	signupNotification,
	VERIFY_TTL_MINUTES
} from '#lib/server/signup';
import { signupMode } from '#lib/server/settings';
import { requestUnconfirmedReset } from '#lib/server/password-reset';
import { reserveToken } from '#lib/server/tokens';
import { queueEmail } from '#lib/server/jobs';
import { notifyAdmins } from '#lib/server/notify';
import { logEvent } from '#lib/server/log';
import { formEmail, formText } from '#lib/server/validation';

// An invite link (/signup?code=...) prefills the code field. The mode decides
// which face the page shows: closed, code required, or the form.
export const load: PageServerLoad = async ({ url }) => {
	return {
		mode: await signupMode(db),
		prefillCode: url.searchParams.get('code') ?? ''
	};
};

export const actions: Actions = {
	default: async ({ request, url, getClientAddress }) => {
		const data = await request.formData();
		const email = formEmail(data);
		const password = formText(data, 'password');
		const displayName = formText(data, 'displayName');
		const inviteCode = formText(data, 'inviteCode');
		const note = formText(data, 'note');
		const mode = await signupMode(db);
		// Whether this sign-up waits in the approval queue. Derived from the
		// form rather than the result so a duplicate email renders the same
		// page as a fresh account.
		const pendingApproval = mode === 'approval' && inviteCode.trim() === '';

		// On the limit, return the same response without registering or mailing,
		// so the page still reveals nothing about whether the address is taken.
		if (!signupAllowed(getClientAddress(), email)) {
			logEvent('warn', 'signup.rate_limited', { email });
			return { sent: true, pendingApproval };
		}

		const result = await registerUser(db, { email, password, displayName, inviteCode, note }, mode);

		// A taken email is treated like success so the page never reveals whether
		// an address already has an account; no second account is made. One that was
		// never confirmed gets a way back in, since the first link may be lost.
		if (!result.ok && result.reason !== 'duplicate') {
			return fail(400, { email, displayName, inviteCode, note, message: result.reason });
		}

		if (!result.ok) {
			const tokenId = await requestUnconfirmedReset(db, email);
			if (tokenId) await queueEmail({ tokenId, to: email, origin: publicOrigin(url) });
		} else {
			const tokenId = await reserveToken(db, result.userId, 'email_verify', VERIFY_TTL_MINUTES);
			await queueEmail({ tokenId, to: email, origin: publicOrigin(url) });

			// Let the admins know there is someone to review (or that someone
			// joined, on an invite or an open instance). Goes through the
			// notification matrix: the bell always, email per preference.
			await notifyAdmins(
				db,
				'account_pending',
				signupNotification({ displayName, email, ...result })
			);
		}

		return { sent: true, pendingApproval };
	}
};
