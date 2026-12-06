<script lang="ts">
	import type { ReauthState } from './reauth.svelte';

	// The password a sensitive form asks for. Left out while a confirmation
	// with the outside provider is still good, and for an account with no
	// password (ReauthPanel offers the provider instead).
	let {
		reauth,
		inline = false,
		short = false,
		id,
		name = 'password',
		label = 'Confirm your password'
	}: {
		reauth: ReauthState;
		// The compact field beside a small button, labelled by its placeholder.
		inline?: boolean;
		// The narrower field, for a column of short values.
		short?: boolean;
		id?: string;
		name?: string;
		label?: string;
	} = $props();
</script>

{#if reauth.needsPassword}
	{#if inline}
		<input
			type="password"
			{name}
			placeholder="Current password"
			autocomplete="current-password"
			aria-label="Current password"
			required
		/>
	{:else}
		<div class="field">
			<label for={id}>{label}</label>
			<input
				{id}
				class={short ? 'input short' : 'input'}
				type="password"
				{name}
				required
				autocomplete="current-password"
			/>
		</div>
	{/if}
{/if}
