import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { oidcSettings, providerLogoutUrl } from '#lib/server/oidc';
import { publicOrigin } from '#lib/server/origin';
import { landingPath, PROVIDER_LOGOUT_COOKIE } from '#lib/server/provider-logout';
import { LANDING_PARAM } from '#lib/local-copies';

// The page between a Codex sign-out and the provider's sign-out page. The page
// policy's form-action 'self' stops some browsers following a redirect
// off-site after the sign-out form's post, so the page navigates there
// instead. Without the cookie the sign-out set, it goes to the sign-in page.
export const load: PageServerLoad = async ({ cookies, url }) => {
	const issuer = cookies.get(PROVIDER_LOGOUT_COOKIE) ?? null;
	cookies.delete(PROVIDER_LOGOUT_COOKIE, { path: '/logout' });
	const target = await providerLogoutUrl(issuer, publicOrigin(url));
	if (!target) redirect(303, landingPath('/login', url.searchParams.get(LANDING_PARAM)));
	return { continueTo: target.href, providerName: oidcSettings()?.name ?? 'your sign-in provider' };
};
