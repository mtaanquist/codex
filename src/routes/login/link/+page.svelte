<script lang="ts">
	import { resolve } from '$app/paths';
	import AuthShell from '#lib/components/AuthShell.svelte';
	import { signOutSubmit } from '#lib/sign-out';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// A link that fails when used drops back to the request form; one that was
	// only rate limited keeps its button, since it is still good.
	const retry = $derived(Boolean(form && 'retry' in form && form.retry));
	const usable = $derived(data.token !== '' && (!form?.message || retry));
	const message = $derived(form?.message ?? data.message);
</script>

<svelte:head>
	<title>Sign in with a link - Codex</title>
</svelte:head>

<AuthShell title="Sign in with a link">
	{#if data.signedInAs}
		<form method="POST" action={resolve('/logout')} onsubmit={signOutSubmit}>
			<input type="hidden" name="agreed-session" />
			<p class="auth-lede">
				You are signed in as <strong>{data.signedInAs}</strong>. To use this link, sign out and then
				open the link from your email, or paste your key in the app, again.
			</p>
			<div class="auth-actions">
				<button class="btn btn-primary" type="submit">Sign out</button>
			</div>
		</form>
	{:else if usable}
		<form method="POST" action="?/use">
			{#if message}
				<p class="form-error" role="alert">{message}</p>
			{/if}
			<p class="auth-lede">
				Select the button to sign in as <strong>{data.email}</strong>. If your account uses
				two-factor authentication, you are asked for a code next.
			</p>
			<input type="hidden" name="token" value={data.token} />
			<div class="auth-actions">
				<button class="btn btn-primary" type="submit">Sign in</button>
			</div>
		</form>
	{:else if form && 'sent' in form}
		<p class="auth-note" role="status">
			If an account uses that email address, we have sent it a sign-in link. The link is good for {data.minutes}
			minutes and works once.
		</p>
	{:else}
		<form method="POST" action="?/send">
			{#if message}
				<p class="form-error" role="alert">{message}</p>
			{/if}
			<p class="auth-lede">
				Enter your email address and we will send you a link that signs you in without your
				password.
			</p>
			<div class="field">
				<label for="link-email">Email</label>
				<input
					id="link-email"
					class="input"
					type="email"
					name="email"
					required
					autocomplete="email"
				/>
			</div>
			<div class="auth-actions">
				<button class="btn btn-primary" type="submit">Send sign-in link</button>
			</div>
		</form>
	{/if}
	<div class="auth-links">
		{#if data.signedInAs}
			<a href={resolve('/')}>Back to your library</a>
		{:else}
			<a href={resolve('/login')}>Back to sign in</a>
		{/if}
	</div>
</AuthShell>
