<script lang="ts">
	import '@fontsource-variable/hanken-grotesk/index.css';
	import '@fontsource/spectral/400.css';
	import '@fontsource/spectral/400-italic.css';
	import '@fontsource/spectral/500.css';
	import '@fontsource/spectral/600.css';
	import '@fontsource-variable/jetbrains-mono/index.css';
	import '#lib/styles/tokens.css';
	import '#lib/styles/theme.css';
	import '#lib/styles/board.css';
	import '#lib/styles/pages.css';
	import '#lib/styles/admin.css';
	import '#lib/styles/editor.css';
	import '#lib/styles/review.css';
	import '#lib/styles/menus.css';
	// Late, so the consolidated primitives win over any screen-local skin.
	import '#lib/styles/primitives.css';
	// Late: the one navigation bar, which beats the bars it replaces.
	import '#lib/styles/chrome.css';
	// Last of all: the secondary surfaces (right-pane panels, the reader, the
	// creation menus), so they beat any screen-local skin they replace.
	import '#lib/styles/surfaces.css';
	// After the surfaces, because the signed-out pages reuse the reading pages'
	// footer and the shared primitives and then set their own type on top.
	import '#lib/styles/public.css';
	import favicon from '#lib/assets/favicon.svg';
	import { browser } from '$app/env';
	import { applyAppearance } from '#lib/appearance-apply';
	import { followSystemTheme } from '#lib/theme';
	import { TIMEZONE_COOKIE, TIMEZONE_TRIED_KEY, browserTimeZone } from '#lib/timezone';
	import { afterNavigate, beforeNavigate, goto, refreshAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { withQuery } from '#lib/href';
	import { page } from '$app/state';
	import { withRememberedAdult } from '#lib/browse';
	import { browseAdultRemembered, syncBrowseAdult } from '#lib/browse-adult.svelte';
	import CommandPalette from '#lib/components/CommandPalette.svelte';
	import NotesCard from '#lib/components/NotesCard.svelte';
	import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
	import ActivityCenter from '#lib/components/ActivityCenter.svelte';
	import UpdatePrompt from '#lib/components/UpdatePrompt.svelte';
	import { watchRunningJobs } from '#lib/assistant-actions';
	import { dropAppShell, dropCopy, keepAppShell, keepCopyCurrent } from '#lib/offline-copy';
	import { isSharedComputer } from '#lib/shared-computer';
	import { checkDeviceData } from '#lib/sign-out';
	import { keepEarlySelection } from '#lib/early-selection';
	import { refreshSyncStatus, replayAndRefresh } from '#lib/sync-status.svelte';
	import { untrack, type Snippet } from 'svelte';
	import type { LayoutData } from './$types';

	let { children, data }: { children: Snippet; data: LayoutData } = $props();

	// Every page has one main with id="main", which the link targets. Moving
	// focus by hand puts the next Tab inside main in every browser; tabindex
	// lets a non-control take focus.
	function skipToMain(event: MouseEvent) {
		const main = document.getElementById('main');
		if (!main) return;
		event.preventDefault();
		if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
		main.focus();
	}

	// Marks the document once the client has taken over. Server-rendered markup
	// is clickable before its handlers are attached, so a test that clicks
	// straight after a navigation can hit a button that does nothing; this gives
	// the end-to-end suite something to wait for. Effects only run in the
	// browser, and only once the component tree is mounted. The root layout's
	// script runs before any page field hydrates, so it notes the selection then.
	const restoreSelection = browser ? keepEarlySelection() : null;
	$effect(() => {
		restoreSelection?.();
		document.documentElement.dataset.hydrated = 'true';
	});

	// Times render on the author's clock. The server learns it from a cookie;
	// on the first visit (or a changed clock) set it and reload the data once,
	// so every time on the page re-renders in the right zone.
	// Once per tab: a zone the server does not know comes back as UTC, and
	// asking again would reload the data on every page load.
	let timeZoneSent = false;
	$effect(() => {
		const timeZone = browserTimeZone();
		if (timeZone && timeZone === data.timeZone) {
			// Accepted: if the cookie goes missing later, set it again.
			try {
				sessionStorage.removeItem(TIMEZONE_TRIED_KEY);
			} catch {
				// No storage.
			}
			return;
		}
		if (timeZoneSent || !timeZone) return;
		timeZoneSent = true;
		try {
			if (sessionStorage.getItem(TIMEZONE_TRIED_KEY) === timeZone) return;
			sessionStorage.setItem(TIMEZONE_TRIED_KEY, timeZone);
		} catch {
			// No storage (a private window): fall back to once per page load.
		}
		const secure = location.protocol === 'https:' ? '; secure' : '';
		document.cookie = `${TIMEZONE_COOKIE}=${encodeURIComponent(timeZone)}; path=/; max-age=31536000; samesite=lax${secure}`;
		void refreshAll();
	});

	// Browse includes adult work when the reader chose that on this device.
	// Links to it read the choice once mounted, and again whenever another tab
	// changes it; any other navigation into Browse is sent to adult=show here,
	// before its data loads, so the page is not fetched (and counted against
	// its rate limit) twice.
	$effect(() => syncBrowseAdult());
	beforeNavigate((navigation) => {
		const to = navigation.to;
		// A full page load is left to the pre-paint script, and going back to an
		// older entry to the universal load (and the afterNavigate below).
		if (navigation.willUnload || navigation.type === 'popstate') return;
		if (!to || to.route.id !== '/browse') return;
		const target = withRememberedAdult(to.url, browseAdultRemembered());
		if (!target) return;
		navigation.cancel();
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- the navigation's own address
		void goto(target);
	});
	// No connection: the library and a story open from the copy on this
	// device instead (the /offline-app page), rather than failing to load.
	beforeNavigate((navigation) => {
		const to = navigation.to;
		if (!to || navigation.willUnload || !account || navigator.onLine || isSharedComputer()) return;
		const id = to.route.id;
		const pages = ['/stories/[id]', '/stories/[id]/plan', '/stories/[id]/review'];
		const story = id && pages.includes(id) ? to.params?.id : null;
		if (id !== '/' && !story) return;
		const pane = id?.endsWith('/plan') ? 'plan' : id?.endsWith('/review') ? 'review' : null;
		navigation.cancel();
		void goto(
			withQuery(resolve('/offline-app'), { story, scene: to.url.searchParams.get('scene'), pane })
		);
	});
	// Going back or forward does not update the address when the load
	// redirects, so it would still read the older address while the page shows
	// adult work. Put the loaded address in the current entry.
	afterNavigate((navigation) => {
		const to = navigation.to;
		if (navigation.type !== 'popstate' || to?.route.id !== '/browse') return;
		if (to.url.href === location.href) return;
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- the navigation's own address
		void goto(to.url, { replace: true, shallow: true, state: page.state });
	});

	// With no theme choice stored on this device, the palette follows the system
	// and keeps following it while the page is open. A reader who has not chosen
	// gets the theme their system asks for, including when it changes mid-page.
	$effect(() => followSystemTheme());

	// Pick up the Assistant jobs still running from before this page loaded or
	// started in another tab, so their activity cards and the story's run note
	// show here too.
	const signedIn = $derived(Boolean(data.user));
	$effect(() => {
		if (signedIn) return watchRunningJobs();
	});

	// Send what waits on this device, then keep the offline copy of the
	// writer's stories current, unless they signed in on a shared computer,
	// which keeps none. Both at start, on reconnect and every few minutes.
	const account = $derived(data.user?.id);
	// No one signed in, or the session ended without the sign-out form: the
	// stories leave the device; unsent text and changes wait for the next sign-in,
	// with the rows of the scenes that text belongs to (see dropCopy).
	const dropOffline = (account?: string) =>
		void Promise.all([dropCopy(account), dropAppShell()]).catch(() => {});
	$effect(() => {
		const signedIn = account ?? false;
		untrack(() => void checkDeviceData(signedIn, data.user?.sessionId));
		if (!account) {
			dropOffline();
			return;
		}
		// Another account's stories (signed in here without signing out first)
		// leave the device; its unsent text waits for its next sign-in.
		void dropCopy(account, true).catch(() => {});
		const shared = isSharedComputer();
		// Asked again each time below: another tab can sign in as shared later.
		const keepShell = () => {
			if (!isSharedComputer()) void keepAppShell(account).catch(() => {});
		};
		if (shared) dropOffline(account);
		else keepShell();
		// A new service worker deletes the old build's files the kept shell loads:
		// keep the new build's shell.
		const worker = shared ? undefined : navigator.serviceWorker;
		worker?.addEventListener('controllerchange', keepShell);
		const status = () => refreshSyncStatus(account);
		void status();
		window.addEventListener('offline', status);
		const stop = keepCopyCurrent(account, {
			copy: () => !isSharedComputer(),
			before: async () => {
				const { result, sent } = await replayAndRefresh(account);
				// A shared computer keeps a scene's row only while its text waits.
				if (result === 'signed-out' || isSharedComputer()) dropOffline(account);
				// Changes made offline are on the server now: show them on this page.
				if (result !== 'signed-out' && sent) void refreshAll();
			},
			after: status,
			onSignedOut: () => dropOffline(account)
		});
		return () => {
			stop();
			window.removeEventListener('offline', status);
			worker?.removeEventListener('controllerchange', keepShell);
		};
	});

	// Apply the signed-in user's saved theme and accent, syncing the pre-paint
	// keys so the next load matches without a flash.
	$effect(() => {
		if (!browser || !data.appearance) return;
		applyAppearance(
			data.appearance.theme,
			data.appearance.accent,
			data.appearance.systemLightTheme,
			data.appearance.systemDarkTheme
		);
	});
</script>

<svelte:head>
	<link rel="icon" href={favicon} />
</svelte:head>

<a class="skip-link" href="#main" onclick={skipToMain}>Skip to content</a>
{@render children()}
<ConfirmDialog />
<UpdatePrompt />
{#if data.user}
	<CommandPalette />
	<NotesCard />
{/if}
<!-- Guests too: a review action of theirs that fails says so here. -->
<ActivityCenter />
