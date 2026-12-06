// How the account's sensitive forms ask who is there, from the page data's
// `reauth`: a password field, nothing while a fresh sign-in with the outside
// provider is still good, or (for an account with no password) a request to
// confirm with the provider first.

export type ReauthData = {
	hasPassword: boolean;
	// The outside provider's name, when one is connected to the account.
	provider: string | null;
	// When the last provider confirmation runs out (ms since the epoch).
	grantExpiresAt: number | null;
	// Why the last confirmation with the provider failed (a code), if it did.
	error: string | null;
};

export type ReauthState = ReturnType<typeof reauthState>;

export function reauthState(get: () => ReauthData) {
	let now = $state(Date.now());
	// Show the password fields again the moment a confirmation runs out.
	$effect(() => {
		const expires = get().grantExpiresAt;
		if (expires === null) return;
		const timer = setTimeout(() => (now = Date.now()), Math.max(0, expires - Date.now()) + 250);
		return () => clearTimeout(timer);
	});
	const granted = () => {
		const expires = get().grantExpiresAt;
		return expires !== null && expires > now;
	};
	return {
		get provider() {
			return get().provider;
		},
		get hasPassword() {
			return get().hasPassword;
		},
		get error() {
			return get().error;
		},
		get granted() {
			return granted();
		},
		// Each form shows a password field.
		get needsPassword() {
			return get().hasPassword && !granted();
		},
		// Nothing can be confirmed in the form itself: confirm with the provider.
		get locked() {
			return !get().hasPassword && !granted();
		},
		// No password and no provider to confirm with: only the password reset
		// email gets the account a way to confirm again.
		get stranded() {
			return !get().hasPassword && !get().provider && !granted();
		}
	};
}
