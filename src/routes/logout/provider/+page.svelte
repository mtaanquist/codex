<script lang="ts">
	import AuthShell from '#lib/components/AuthShell.svelte';
	import { checkDeviceData } from '#lib/sign-out';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	// Replace, so going back from the provider does not land here again. Once
	// the device data the sign-out released is wiped.
	$effect(() => {
		void checkDeviceData(false).then(() => window.location.replace(data.continueTo));
	});
</script>

<svelte:head>
	<title>Signing out - Codex</title>
</svelte:head>

<AuthShell title="Signing out">
	<p class="auth-lede">
		You are signed out of Codex. Taking you to {data.providerName} to sign out there too.
	</p>
	<div class="auth-actions">
		<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
		<a class="btn btn-primary" href={data.continueTo}>Continue to {data.providerName}</a>
	</div>
</AuthShell>
