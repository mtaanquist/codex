<script lang="ts">
	import { resolve } from '$app/paths';
	import { libraryCrumb, pageCrumb } from '#lib/chrome';
	import AppBar from '#lib/components/AppBar.svelte';
	import { AGREED_ELSEWHERE } from '#lib/local-copies';

	// Where POST /logout sends a sign-out it refused (agreedElsewhere).
	const title = 'Nothing was changed';
</script>

<svelte:head>
	<title>{title} - Codex</title>
</svelte:head>

<div class="page-shell">
	<AppBar crumbs={[libraryCrumb(), pageCrumb(title)]} />
	<main id="main" class="page-body">
		<div class="page-container">
			<div class="page-header">
				<h1 class="page-title">{title}</h1>
			</div>
			<div class="empty-state">
				<p class="empty-state-text">{AGREED_ELSEWHERE}</p>
				<a class="btn btn-primary empty-state-action" href={resolve('/')}>Go to your library</a>
			</div>
		</div>
	</main>
</div>
