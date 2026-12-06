<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { withQuery } from '#lib/href';
	import type { ReauthState } from './reauth.svelte';

	// At the top of a section with sensitive forms, for an account with an
	// outside provider connected: confirm with the provider once instead of
	// typing the password into each form, and what came of the last try.
	let { reauth, section }: { reauth: ReauthState; section: 'security' | 'apps' } = $props();

	const href = $derived(
		withQuery(resolve('/account/reauth'), {
			return: resolve('/account/[[section]]', { section })
		})
	);
	const result = $derived(page.url.searchParams.get('reauth_error'));

	function errorText(code: string | null, name: string): string | null {
		switch (code) {
			case 'stale':
				return `${name} did not ask you to sign in again, so it could not confirm it is you. Sign out of ${name}, then try again.`;
			case 'cancelled':
				return `Confirming with ${name} was cancelled.`;
			case 'expired':
				return 'That took too long or was started in another tab. Try again.';
			case 'unavailable':
				return `${name} is not available right now. Try again later.`;
			case 'failed':
				return `Confirming with ${name} did not work. Make sure you sign in to the ${name} account connected here, then try again.`;
			default:
				return null;
		}
	}
</script>

{#if reauth.provider}
	{@const error = reauth.granted ? null : errorText(result, reauth.provider)}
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
	{:else}
		<div class="status-banner warn">
			<span class="x">
				{#if reauth.hasPassword}
					The changes below ask for your password. You can confirm with {reauth.provider} instead, which
					covers them all for the next few minutes.
				{:else}
					Before you make the changes below, confirm it is you with {reauth.provider}. It covers
					them all for the next few minutes.
				{/if}
			</span>
			<a class="btn btn-secondary btn-sm" style="margin-left:auto;" {href} data-sveltekit-reload>
				Confirm with {reauth.provider}
			</a>
		</div>
	{/if}
{/if}
