<script lang="ts">
	import { signOutSubmit } from '#lib/sign-out';
	import type { ResolvedPathname } from '$app/types';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { trackSectionInView } from '#lib/section-tracker.svelte';
	import { beforeNavigate } from '$app/navigation';
	import { flushBeforeNavigate, flushFocusedField } from '#lib/autosave-form';
	import AppBar from '#lib/components/AppBar.svelte';
	import { libraryCrumb, pageCrumb } from '#lib/chrome';
	import { desktopApp } from '#lib/desktop-app';
	import SettingsShell from '#lib/components/SettingsShell.svelte';
	import SettingsNavItem from '#lib/components/SettingsNavItem.svelte';
	import AccountProfile from './AccountProfile.svelte';
	import AccountSecurity from './AccountSecurity.svelte';
	import AccountInvites from './AccountInvites.svelte';
	import AccountApps from './AccountApps.svelte';
	import AccountAssistant from './AccountAssistant.svelte';
	import AccountVoice from './AccountVoice.svelte';
	import AccountConnections from './AccountConnections.svelte';
	import { discardTyped, leaveGuard, typedElsewhere } from '#lib/saved-form.svelte';
	import AccountDisplay from './AccountDisplay.svelte';
	import AccountApp from './AccountApp.svelte';
	import AccountEditor from './AccountEditor.svelte';
	import AccountNotifications from './AccountNotifications.svelte';
	import AccountPageSetup from './AccountPageSetup.svelte';
	import AccountActivity from './AccountActivity.svelte';
	import AccountUsage from './AccountUsage.svelte';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// The settings forms save on change instead of with a button; see
	// #lib/autosave-form. One-shot actions (claim a handle, change the
	// password, test the connection) keep their buttons, and so do the
	// Assistant and Voice sections' forms, which ask before the writer leaves them with
	// changes not saved. Flushing a focused field before navigation is
	// page-level, across every section.
	let assistant = $state<ReturnType<typeof AccountAssistant>>();
	let voice = $state<ReturnType<typeof AccountVoice>>();
	let connections = $state<ReturnType<typeof AccountConnections>>();
	// A Connections profile is a query on this path, so leaving it with
	// unsaved edits asks too; the other sections keep their same-path pass.
	const holdsLeaving = leaveGuard(
		() => {
			const held = [assistant?.leaveState(), voice?.leaveState(), connections?.leaveState()];
			return {
				unsaved: held.some((state) => state?.unsaved) || typedElsewhere(),
				saving: held.some((state) => state?.saving)
			};
		},
		{
			askOnSamePath: () => !!connections?.leaveState().unsaved || typedElsewhere(),
			onLeave: () => {
				assistant?.discard();
				voice?.discard();
				connections?.discard();
				discardTyped();
			}
		}
	);
	beforeNavigate((navigation) => {
		if (holdsLeaving(navigation)) return;
		flushBeforeNavigate(navigation);
	});

	type Section =
		| 'profile'
		| 'security'
		| 'invites'
		| 'apps'
		| 'assistant'
		| 'connections'
		| 'voice'
		| 'display'
		| 'app'
		| 'editor'
		| 'notifications'
		| 'pagesetup'
		| 'activity'
		| 'usage';

	// The Invites section only exists once an admin has granted invites (or
	// codes remain from an earlier grant).
	const hasInvites = $derived(data.inviteAllowance > 0 || data.myInvites.length > 0);

	// Each section is its own page (/account/security, /account/display);
	// a plain /account is the profile. Forms post to the section they sit
	// on, so an action result lands where it belongs without any bookkeeping.
	let active: Section = $derived((page.params.section as Section) ?? 'profile');

	// Known only in the browser, so after the page is hydrated.
	let inApp = $state(false);
	$effect(() => void (inApp = desktopApp() !== undefined));
	const title = $derived(data.local || active === 'app' ? 'App settings' : 'Account');

	// "On this page" links for the sections too long for one screen, nested
	// under the active sidebar item; the ids sit on each group's block in
	// AccountSecurity and AccountAssistant.
	const CONTENTS: Partial<Record<Section, { id: string; label: string }[]>> = {
		security: [
			{ id: 'security-email', label: 'Email' },
			{ id: 'security-password', label: 'Password' },
			{ id: 'security-two-factor', label: 'Two-factor authentication' },
			{ id: 'security-passkeys', label: 'Passkeys' },
			{ id: 'security-provider', label: 'Sign-in provider' },
			{ id: 'security-sessions', label: 'Sessions' },
			{ id: 'security-link-app', label: 'Link the desktop app' },
			{ id: 'security-data', label: 'Your data' },
			{ id: 'security-delete', label: 'Delete account' }
		],
		assistant: [
			{ id: 'assistant-how', label: 'How Codex uses your assistant' },
			{ id: 'assistant-identity', label: 'Identity' },
			{ id: 'assistant-endpoint', label: 'Endpoint' },
			{ id: 'assistant-models', label: 'Models per role' },
			{ id: 'assistant-embeddings', label: 'Embeddings' }
		],
		usage: [
			{ id: 'usage-assistant', label: 'Assistant' },
			{ id: 'usage-embeddings', label: 'Embeddings' },
			{ id: 'usage-voice', label: 'Voice' },
			{ id: 'usage-device', label: 'On this device' }
		]
	};
	// The provider block shows only while one is configured or still connected.
	const oidcShown = $derived(data.oidc.name !== null || data.oidc.identities.length > 0);
	const contents = $derived(
		data.local && active === 'security'
			? undefined
			: CONTENTS[active]?.filter((item) => item.id !== 'security-provider' || oidcShown)
	);
	const inView = trackSectionInView(() => contents?.map((item) => item.id));

	function sectionHref(section: Section): ResolvedPathname {
		return resolve('/account/[[section]]', {
			section: section === 'profile' ? undefined : section
		});
	}

	// The sidebar avatar's letters.
	function initials(name: string): string {
		const parts = name.trim().split(/\s+/).filter(Boolean);
		const first = parts[0]?.[0] ?? '';
		const last = parts.length > 1 ? parts[parts.length - 1][0] : '';
		return (first + last).toUpperCase() || '?';
	}
</script>

<svelte:window onpagehide={flushFocusedField} />

<svelte:head>
	<title>{title} - Codex</title>
</svelte:head>

<SettingsShell>
	{#snippet topbar()}
		<AppBar
			crumbs={[libraryCrumb(), pageCrumb(title)]}
			helpTopic={active === 'security'
				? 'security'
				: active === 'apps'
					? 'connecting-apps'
					: active === 'connections'
						? 'connections'
						: active === 'assistant'
							? 'assistant-setup'
							: active === 'voice'
								? 'listening'
								: 'account'}
			helpLabel={active === 'security'
				? 'account security'
				: active === 'apps'
					? 'connecting an app'
					: active === 'connections'
						? 'connections'
						: active === 'assistant'
							? 'the Assistant'
							: active === 'voice'
								? 'listening'
								: 'your account'}
		/>
	{/snippet}
	{#snippet sidebar()}
		<div class="admin-sidebar-title">
			<span
				class="ic"
				style="background:linear-gradient(140deg,var(--accent-fill),color-mix(in oklab,var(--accent) 55%,#000));color:var(--accent-contrast);font-weight:700;font-size:12px;box-shadow:inset 0 1px 0 rgba(255,255,255,.2);"
			>
				{initials(data.displayName)}
			</span>
			<div>
				<div class="tt">{data.displayName}</div>
				{#if !data.local}<div class="st">{data.email}</div>{/if}
			</div>
		</div>

		<nav class="admin-nav" aria-label={data.local ? 'App settings' : 'Account settings'}>
			<div class="admin-nav-label">You</div>
			<SettingsNavItem
				href={sectionHref('profile')}
				label="Profile"
				active={active === 'profile'}
				{contents}
				inView={inView.id}
			>
				{#snippet icon()}
					<svg
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.7"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path d="M20 21a8 8 0 0 0-16 0" /><circle cx="12" cy="7" r="4" />
					</svg>
				{/snippet}
			</SettingsNavItem>
			<SettingsNavItem
				href={sectionHref('security')}
				label={data.local ? 'Your data' : 'Security'}
				active={active === 'security'}
				{contents}
				inView={inView.id}
			>
				{#snippet icon()}
					<svg
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.7"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" />
					</svg>
				{/snippet}
			</SettingsNavItem>
			{#if hasInvites}
				<SettingsNavItem
					href={sectionHref('invites')}
					label="Invites"
					active={active === 'invites'}
					{contents}
					inView={inView.id}
				>
					{#snippet icon()}
						<svg
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="1.7"
							stroke-linecap="round"
							stroke-linejoin="round"
						>
							<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle
								cx="9"
								cy="7"
								r="4"
							/><line x1="19" y1="8" x2="19" y2="14" /><line x1="22" y1="11" x2="16" y2="11" />
						</svg>
					{/snippet}
				</SettingsNavItem>
			{/if}

			{#if data.externalAccess.shown}
				<SettingsNavItem
					href={sectionHref('apps')}
					label="Connected apps"
					active={active === 'apps'}
					{contents}
					inView={inView.id}
				>
					{#snippet icon()}
						<svg
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="1.7"
							stroke-linecap="round"
							stroke-linejoin="round"
						>
							<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" /><path
								d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"
							/>
						</svg>
					{/snippet}
				</SettingsNavItem>
			{/if}
			<SettingsNavItem
				href={sectionHref('notifications')}
				label="Notifications"
				active={active === 'notifications'}
				{contents}
				inView={inView.id}
			>
				{#snippet icon()}
					<svg
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.7"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" /><path
							d="M13.7 21a2 2 0 0 1-3.4 0"
						/>
					</svg>
				{/snippet}
			</SettingsNavItem>
			<div class="admin-nav-label">Workspace</div>
			<SettingsNavItem
				href={sectionHref('assistant')}
				label="Assistant"
				active={active === 'assistant'}
				{contents}
				inView={inView.id}
			>
				{#snippet icon()}
					<svg
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.7"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path
							d="M12 3v2M12 19v2M5 12H3M21 12h-2M6.3 6.3 4.9 4.9M19.1 19.1l-1.4-1.4M17.7 6.3l1.4-1.4M4.9 19.1l1.4-1.4"
						/><circle cx="12" cy="12" r="4" />
					</svg>
				{/snippet}
			</SettingsNavItem>
			<SettingsNavItem
				href={sectionHref('connections')}
				label="Connections"
				active={active === 'connections'}
				{contents}
				inView={inView.id}
			>
				{#snippet icon()}
					<svg
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.7"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path d="M9 7V3M15 7V3M6 7h12v4a6 6 0 0 1-12 0Z" /><path d="M12 17v4" />
					</svg>
				{/snippet}
			</SettingsNavItem>
			<SettingsNavItem
				href={sectionHref('voice')}
				label="Voice"
				active={active === 'voice'}
				{contents}
				inView={inView.id}
			>
				{#snippet icon()}
					<svg
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.7"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path d="M11 5 6 9H2v6h4l5 4V5Z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /><path
							d="M19 5a10 10 0 0 1 0 14"
						/>
					</svg>
				{/snippet}
			</SettingsNavItem>
			<SettingsNavItem
				href={sectionHref('display')}
				label="Appearance"
				active={active === 'display' || active === 'editor' || active === 'app'}
				subroutes={[
					{ href: sectionHref('display'), label: 'Display', active: active === 'display' },
					{ href: sectionHref('editor'), label: 'Editor', active: active === 'editor' },
					...(inApp
						? [{ href: sectionHref('app'), label: 'Desktop app', active: active === 'app' }]
						: [])
				]}
			>
				{#snippet icon()}
					<svg
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.7"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path
							d="M12 22a10 10 0 1 1 10-10c0 2.8-2.2 4-4 4h-2a2 2 0 0 0-1.4 3.4A1.6 1.6 0 0 1 12 22Z"
						/><circle cx="7.5" cy="11.5" r="1" /><circle cx="10.5" cy="7.5" r="1" /><circle
							cx="15.5"
							cy="8.5"
							r="1"
						/>
					</svg>
				{/snippet}
			</SettingsNavItem>
			<SettingsNavItem
				href={sectionHref('pagesetup')}
				label="Page setup"
				active={active === 'pagesetup'}
				{contents}
				inView={inView.id}
			>
				{#snippet icon()}
					<svg
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.7"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" /><path
							d="M14 2v6h6"
						/><line x1="8" y1="13" x2="16" y2="13" /><line x1="8" y1="17" x2="16" y2="17" />
					</svg>
				{/snippet}
			</SettingsNavItem>
			<SettingsNavItem
				href={sectionHref('activity')}
				label="Activity"
				active={active === 'activity'}
			>
				{#snippet icon()}
					<svg
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.7"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path d="M22 12h-4l-3 9L9 3l-3 9H2" />
					</svg>
				{/snippet}
			</SettingsNavItem>
			<SettingsNavItem
				href={sectionHref('usage')}
				label="Usage"
				active={active === 'usage'}
				{contents}
				inView={inView.id}
			>
				{#snippet icon()}
					<svg
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.7"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<line x1="6" y1="20" x2="6" y2="13" /><line x1="12" y1="20" x2="12" y2="4" /><line
							x1="18"
							y1="20"
							x2="18"
							y2="9"
						/>
					</svg>
				{/snippet}
			</SettingsNavItem>

			{#if data.isAdmin}
				<div class="admin-nav-label">Administration</div>
				<a class="nav-item nav-item-out" href={resolve('/admin/[[section]]', {})}>
					<svg
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.7"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path d="M12 2 4 5v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V5z" />
					</svg>
					<span class="lbl">Site admin</span>
					<svg
						class="nav-out-arrow"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.9"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path d="M15 3h6v6" /><path d="M10 14 21 3" /><path
							d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6"
						/>
					</svg>
				</a>
			{/if}
		</nav>

		{#if !data.local}
			<div
				class="admin-health"
				style="background:transparent;box-shadow:none;border:0;padding:12px 4px 2px;"
			>
				<form method="POST" action={resolve('/logout')} onsubmit={signOutSubmit}>
					<input type="hidden" name="agreed-session" />
					<button
						class="btn btn-secondary"
						type="submit"
						style="width:100%;justify-content:center;"
					>
						Sign out
					</button>
				</form>
			</div>
		{/if}
	{/snippet}

	<!-- ========== PROFILE ========== -->
	<section class="admin-section" class:active={active === 'profile'}>
		<AccountProfile {data} {form} />
	</section>

	<!-- ========== SECURITY ========== -->
	<section class="admin-section" class:active={active === 'security'}>
		<AccountSecurity {data} {form} />
	</section>

	<!-- ========== INVITES ========== -->
	{#if hasInvites}
		<section class="admin-section" class:active={active === 'invites'}>
			<AccountInvites {data} {form} />
		</section>
	{/if}

	<!-- ========== CONNECTED APPS ========== -->
	{#if data.externalAccess.shown}
		<section class="admin-section" class:active={active === 'apps'}>
			<AccountApps {data} {form} />
		</section>
	{/if}

	<!-- ========== ASSISTANT ========== -->
	<section class="admin-section" class:active={active === 'assistant'}>
		<AccountAssistant bind:this={assistant} {data} {form} />
	</section>

	<!-- ========== CONNECTIONS ========== -->
	<section class="admin-section" class:active={active === 'connections'}>
		<!-- Only while open: its forms would otherwise sit, hidden, under the other sections' labels. -->
		{#if active === 'connections'}<AccountConnections bind:this={connections} {data} {form} />{/if}
	</section>

	<!-- ========== VOICE ========== -->
	<section class="admin-section" class:active={active === 'voice'}>
		<AccountVoice bind:this={voice} {data} {form} />
	</section>

	<!-- ========== DISPLAY ========== -->
	<section class="admin-section" class:active={active === 'display'}>
		<AccountDisplay {data} {form} />
	</section>

	<!-- ========== DESKTOP APP ========== -->
	<section class="admin-section" class:active={active === 'app'}>
		{#if active === 'app'}<AccountApp {data} />{/if}
	</section>

	<!-- ========== EDITOR ========== -->
	<section class="admin-section" class:active={active === 'editor'}>
		<AccountEditor {data} {form} />
	</section>

	<!-- ========== NOTIFICATIONS ========== -->
	<section class="admin-section" class:active={active === 'notifications'}>
		<AccountNotifications {data} {form} />
	</section>

	<!-- ========== PAGE SETUP ========== -->
	<section class="admin-section" class:active={active === 'pagesetup'}>
		<AccountPageSetup {data} {form} />
	</section>

	<!-- ========== ACTIVITY ========== -->
	<section class="admin-section" class:active={active === 'activity'}>
		<AccountActivity {data} />
	</section>

	<!-- ========== USAGE ========== -->
	<section class="admin-section" class:active={active === 'usage'}>
		<AccountUsage {data} />
	</section>
</SettingsShell>
