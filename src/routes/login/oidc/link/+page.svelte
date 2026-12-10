<script lang="ts">
	import { resolve } from '$app/paths';
	import AuthShell from '#lib/components/AuthShell.svelte';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();
</script>

<svelte:head>
	<title>Connect {data.providerName} - Codex</title>
</svelte:head>

<AuthShell title="Connect {data.providerName}">
	<form method="POST">
		<p class="auth-lede">
			An account here already uses {data.email}.
			{#if data.factor === 'password_totp'}
				To connect {data.providerName} to it and sign in, enter the password for that account and the
				6-digit code from your authenticator app.
			{:else}
				To connect {data.providerName} to it and sign in, enter the password for that account.
			{/if}
		</p>
		{#if form?.message}
			<p class="form-error" role="alert">{form.message}</p>
		{/if}
		<div class="field">
			<label for="link-password">Password</label>
			<input
				id="link-password"
				class="input"
				type="password"
				name="password"
				autocomplete="current-password"
				required
			/>
		</div>
		{#if data.factor === 'password_totp'}
			<div class="field">
				<label for="link-code">Authentication code</label>
				<input
					id="link-code"
					class="input"
					type="text"
					name="code"
					inputmode="numeric"
					pattern="[0-9]*"
					maxlength="6"
					autocomplete="one-time-code"
					required
				/>
			</div>
		{/if}
		<div class="auth-actions">
			<button class="btn btn-primary" type="submit">Connect and sign in</button>
		</div>
	</form>
	<p class="auth-alt">
		Not your account, or cannot use it? <a href={resolve('/login')}>Sign in another way</a>.
	</p>
</AuthShell>
