<script lang="ts">
	import { page } from '$app/state';
	import { beforeNavigate } from '$app/navigation';
	import { flushBeforeNavigate } from '#lib/autosave-form';
	import { leaveGuard } from '#lib/saved-form.svelte';
	import type { Section } from './sections';
	import type { ActionData, PageData } from './$types';
	import AdminOverview from './AdminOverview.svelte';
	import AdminUsers from './AdminUsers.svelte';
	import AdminAi from './AdminAi.svelte';
	import AdminUsage from './AdminUsage.svelte';
	import AdminPlans from './AdminPlans.svelte';
	import AdminBackups from './AdminBackups.svelte';
	import AdminAudit from './AdminAudit.svelte';
	import AdminInstance from './AdminInstance.svelte';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// The shell and its sidebar live in ../+layout.svelte. Forms post to the
	// section they sit on, so an action result lands where it belongs.
	let active: Section = $derived((page.params.section as Section) ?? 'overview');

	// The connection forms (asset storage, backups, email) ask before the admin
	// leaves them with changes not saved.
	let usage = $state<ReturnType<typeof AdminUsage>>();
	let backups = $state<ReturnType<typeof AdminBackups>>();
	let instance = $state<ReturnType<typeof AdminInstance>>();
	const holdsLeaving = leaveGuard(() => {
		const held = [usage?.leaveState(), backups?.leaveState(), instance?.leaveState()];
		return {
			unsaved: held.some((state) => state?.unsaved),
			saving: held.some((state) => state?.saving)
		};
	});
	// The autosaving forms (AI, Instance) hold a navigation, and ask before the
	// tab is closed, while a save is in flight or has failed.
	beforeNavigate((navigation) => {
		if (holdsLeaving(navigation)) return;
		flushBeforeNavigate(navigation);
	});
</script>

<!-- ========== OVERVIEW ========== -->
<section class="admin-section" class:active={active === 'overview'}>
	<AdminOverview {data} />
</section>

<!-- ========== USERS & ACCESS ========== -->
<section class="admin-section" class:active={active === 'users'}>
	<AdminUsers {data} {form} />
</section>

<!-- ========== PLANS ========== -->
<section class="admin-section" class:active={active === 'plans'}>
	<AdminPlans {data} {form} />
</section>

<!-- ========== AI (stub) ========== -->
<section class="admin-section" class:active={active === 'ai'}>
	<AdminAi {data} {form} />
</section>

<!-- ========== USAGE & STORAGE ========== -->
<section class="admin-section" class:active={active === 'usage'}>
	<AdminUsage bind:this={usage} {data} {form} />
</section>

<!-- ========== BACKUPS ========== -->
<section class="admin-section" class:active={active === 'backups'}>
	<AdminBackups bind:this={backups} {data} {form} />
</section>

<!-- ========== AUDIT (stub) ========== -->
<section class="admin-section" class:active={active === 'audit'}>
	<AdminAudit />
</section>

<!-- ========== INSTANCE ========== -->
<section class="admin-section" class:active={active === 'instance'}>
	<AdminInstance bind:this={instance} {data} {form} />
</section>
