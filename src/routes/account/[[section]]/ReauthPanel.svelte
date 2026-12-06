<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { enhance } from '#lib/enhance';
	import type { ReauthState } from './reauth.svelte';

	// At the top of a section with sensitive forms, for an account with an
	// outside provider connected: confirm with the provider once instead of
	// typing the password into each form, and what came of the last try. For an
	// account with neither a password nor a provider, where to get a password.
	let {
		reauth,
		section,
		form
	}: {
		reauth: ReauthState;
		section: 'security' | 'apps';
		// The page's action result: startReauth answers with where to go.
		form: unknown;
	} = $props();

	const answer = $derived(
		form && typeof form === 'object' && 'scope' in form && form.scope === 'reauth'
			? (form as { continueTo?: string; message?: string })
			: null
	);
	// The action answers with the provider's address rather than a redirect,
	// which the page policy's form-action 'self' would stop in some browsers.
	// Replace, so going back from the provider does not land on a page that
	// still says it is leaving.
	$effect(() => {
		if (answer?.continueTo) window.location.replace(answer.continueTo);
	});
	const result = $derived(page.url.searchParams.get('reauth_error'));

	function errorText(code: string | null, name: string): string | null {
		switch (code) {
			case 'stale':
				return `${name} did not ask you to sign in again, so it could not confirm it is you. Sign out of ${name}, then try again.`;
			case 'cancelled':
				return `Confirming with ${name} was cancelled.`;
			case 'expired':
				return 'That took too long or was started in another tab. Try again.';
			case 'rate_limited':
				return 'Too many sign-in attempts. Wait a few minutes and try again.';
			case 'unavailable':
				return `${name} is not available right now. Try again later.`;
			case 'failed':
				return `Confirming with ${name} did not work. Make sure you sign in to the ${name} account connected here, then try again.`;
			default:
				return null;
		}
	}
</script>

{#if reauth.stranded}
	<div class="status-banner warn" role="status">
		<span class="x">
			This account has no password and no sign-in provider, so the changes below cannot be
			confirmed. To set a password, sign out, choose "Forgot your password?" on the sign-in page,
			and follow the link in the email.
		</span>
	</div>
{:else if reauth.provider}
	{@const error = reauth.granted ? null : (answer?.message ?? errorText(result, reauth.provider))}
	{#if error}
		<div class="status-banner error" role="alert">
			<span class="x">{error}</span>
		</div>
	{/if}
	{#if reauth.granted}
		<div class="status-banner ok" role="status">
			<span class="dot"></span>
			<span class="v">Confirmed with {reauth.provider}.</span>
			<span class="x">For the next few minutes, the changes below do not ask for a password.</span>
		</div>
	{:else if answer?.continueTo}
		<div class="status-banner warn" role="status">
			<span class="x">
				Taking you to {reauth.provider}. If nothing happens,
				<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- the provider's own address, outside this site -->
				<a href={answer.continueTo} rel="noreferrer">continue</a>.
			</span>
		</div>
	{:else}
		<form method="POST" action="?/startReauth" use:enhance class="status-banner warn">
			<input type="hidden" name="return" value={resolve('/account/[[section]]', { section })} />
			<span class="x">
				{#if reauth.hasPassword}
					The changes below ask for your password. You can confirm with {reauth.provider} instead, which
					covers them all for the next few minutes.
				{:else}
					Before you make the changes below, confirm it is you with {reauth.provider}. It covers
					them all for the next few minutes.
				{/if}
			</span>
			<button type="submit" class="btn btn-secondary btn-sm action">
				Confirm with {reauth.provider}
			</button>
		</form>
	{/if}
{/if}
