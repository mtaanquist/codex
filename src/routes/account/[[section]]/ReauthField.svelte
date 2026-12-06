<script lang="ts">
	import type { ReauthState } from './reauth.svelte';

	// The password a sensitive form asks for. Left out while a confirmation
	// with the outside provider is still good, and for an account with no
	// password (ReauthPanel offers the provider instead). While it is left out
	// for a confirmation, the form says so (reauthGrant), so a confirmation
	// that runs out before the form is sent gets its own answer; and a form
	// with `acknowledge` asks for an "I understand" tick in its place, which
	// stands in for the confirm dialog when JavaScript is off.
	let {
		reauth,
		inline = false,
		short = false,
		acknowledge = false,
		id,
		name = 'password',
		label = 'Confirm your password'
	}: {
		reauth: ReauthState;
		// The compact field beside a small button, labelled by its placeholder.
		inline?: boolean;
		// The narrower field, for a column of short values.
		short?: boolean;
		acknowledge?: boolean;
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
{:else if reauth.granted}
	<input type="hidden" name="reauthGrant" value="1" />
	{#if acknowledge && inline}
		<label class="check-row">
			<input type="checkbox" name="understood" required />
			I understand
		</label>
	{:else if acknowledge}
		<div class="field">
			<label class="check-row">
				<input type="checkbox" name="understood" required />
				I understand
			</label>
		</div>
	{/if}
{/if}
