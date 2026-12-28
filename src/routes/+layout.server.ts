import type { LayoutServerLoad } from './$types';
import { db } from '#lib/server/db';
import { userPreferences } from '#lib/server/preferences';
import { requestTimeZone } from '#lib/server/timezone';
import { browseEnabled } from '#lib/server/settings';
import { isLocalLibrary } from '#lib/server/local-library';

// The signed-in user's appearance, so the layout can apply the saved theme and
// accent across the app and on a fresh device. Null for guests, who keep the
// pre-paint script's per-device choice.
// timeZone is the author's clock, read by every date and time on the page
// (page.data.timeZone) so the server renders what the browser would.
// browse says whether the public Browse page is on, for the links to it in
// the public bars and footers.
// local says this is the desktop app's own library (see local-library.ts).
export const load: LayoutServerLoad = async ({ locals, cookies }) => {
	const timeZone = requestTimeZone(cookies);
	const local = isLocalLibrary();
	const browse = !local && (await browseEnabled(db));
	if (!locals.user) return { appearance: null, user: null, timeZone, browse, local };
	const prefs = await userPreferences(db, locals.user.id);
	return {
		appearance: {
			theme: prefs.theme,
			systemLightTheme: prefs.systemLightTheme,
			systemDarkTheme: prefs.systemDarkTheme,
			accent: prefs.accent
		},
		// Drives the avatar menu in the top bars.
		user: {
			// Keys the unsaved text kept on this device (see local-copies).
			id: locals.user.id,
			// Not secret (the cookie holds a token, not this id): tells tabs a new
			// sign-in from the session a sign-out ended (local-copies).
			sessionId: locals.session?.id,
			displayName: locals.user.displayName,
			email: locals.user.email,
			isAdmin: locals.user.role === 'admin',
			isModerator: locals.user.role === 'moderator'
		},
		timeZone,
		browse,
		local
	};
};
