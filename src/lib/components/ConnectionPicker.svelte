<script lang="ts">
	import { page } from '$app/state';
	import { enhance } from '#lib/enhance';
	import { invalidateAll } from '$app/navigation';
	import type { SubmitFunction } from '$app/forms';
	import { tick } from 'svelte';
	import {
		autosaveSubmit,
		failedSaves,
		noAnswerMessage,
		ownAction,
		reloadKeepingTyped,
		reloadWithin
	} from '#lib/autosave-form';
	import type { ProfileProvider, ProfileType } from '#lib/server/connection-profiles';
	import { connectionGate } from '#lib/saved-form.svelte';
	import ConnectionCreateForm from './ConnectionCreateForm.svelte';
	import FormStatus from './FormStatus.svelte';

	// Which connection profile a use runs on (the Assistant, embeddings,
	// narration): a select of the writer's profiles of one type, saved on
	// change through the account page's useConnection action, and "Add a
	// connection", which opens the create form in place. With no profile of
	// the type yet, the create form shows straight away and the new profile is
	// the one in use, so first-time setup is one step. Not for use inside
	// another form: it holds its own.
	let {
		type,
		label,
		connections,
		providers,
		secretsAvailable,
		noneLabel,
		useNew = true,
		confirmPick
	}: {
		type: ProfileType;
		// The select's label ("Connection").
		label: string;
		// The writer's profiles (any type; only this type is offered), as the
		// page load lists them: inUse marks the one this use runs on.
		connections: { id: string; type: string; name: string; inUse: boolean }[];
		// What a profile of this type can be made with (data.connectionProviders[type]).
		providers: ProfileProvider[];
		secretsAvailable: boolean;
		// Offers running on no profile, under this label ("The device voice"),
		// once there is a profile to pick.
		noneLabel?: string;
		// Whether a profile added here becomes the one in use; 'none-in-use':
		// only while none is. The first one of the type always does (#2608).
		useNew?: boolean | 'none-in-use';
		// Asked before a pick is saved, or a connection added in use; false
		// puts the select back or leaves the form as it is. first: none is in
		// use yet.
		confirmPick?: (first: boolean) => Promise<boolean>;
	} = $props();

	const uid = $props.id();
	const options = $derived(connections.filter((c) => c.type === type));
	const current = $derived(options.find((c) => c.inUse)?.id ?? '');
	let adding = $state(false);
	// A change of connection waits while a form on the page holds edits it
	// would drop, or is saving (see connectionGate).
	const gate = connectionGate();
	const held = $derived(gate.heldAt());
	// The forms that use this connection wait until the pick has landed.
	// A pick refused (the profile went in another tab) or with no answer
	// reloads, and the select goes back to the one in use (#2629).
	let noAnswer = $state<string | null>(null);
	const pickSubmit: SubmitFunction = async (input) => {
		noAnswer = null;
		const after = await autosaveSubmit(input);
		if (!after) return after;
		return async (answer) => {
			await after(answer);
			const { result } = answer;
			if (result.type === 'error') {
				// It may still land: say so in place of "not saved".
				failedSaves.delete(input.formElement);
				noAnswer = noAnswerMessage(result);
			}
			// A 409 has reloaded already (autosaveSubmit).
			const reloaded = result.type === 'failure' && result.status === 409;
			if (result.type !== 'success' && !reloaded) {
				await reloadWithin(() => reloadKeepingTyped(invalidateAll));
			}
			await tick();
			const select = input.formElement.querySelector('select');
			if (select) select.value = current;
		};
	};
	const submitPick = gate.landing(() => type, pickSubmit);
	const confirmUse = async () => gate.open(type) && (!confirmPick || (await confirmPick(!current)));
	let asking = false;
	async function pick(event: Event & { currentTarget: HTMLFormElement }) {
		const form = event.currentTarget;
		const select = event.target as HTMLSelectElement;
		if (!gate.open(type, select.value === '')) {
			select.value = current;
			return;
		}
		if (confirmPick) {
			// A change made while the question is open is not asked about again:
			// the answer goes for the pick showing when it is given.
			if (asking) return;
			asking = true;
			const yes = await confirmPick(!current).finally(() => (asking = false));
			if (!yes) select.value = current;
			if (!yes || select.value === current) return;
		}
		form.requestSubmit();
	}
	// A connection added in use answers like a pick: its notice shows here. A
	// refused add shows in the add form only.
	const status = $derived(
		page.form?.type === type &&
			(page.form.scope === 'connection-use' ||
				(page.form.scope === 'connection-create' && page.form.created))
			? page.form
			: null
	);
	const landed = $derived(!!status && (!!status.saved || !!status.created));
</script>

<div class="connection-picker">
	{#if options.length === 0}
		<p class="field-hint">Add a connection to a model service to use here.</p>
		<FormStatus error={held} success={null} />
		<ConnectionCreateForm {type} {providers} {secretsAvailable} use {confirmUse} />
	{:else}
		<form
			method="POST"
			action={ownAction('useConnection')}
			use:enhance={submitPick}
			onchange={pick}
		>
			<input type="hidden" name="type" value={type} />
			<div class="field">
				<label for="{uid}-pick">{label}</label>
				<div>
					<select id="{uid}-pick" name="profileId" class="select" value={current}>
						{#if noneLabel !== undefined || !current}
							<option value="">{noneLabel ?? 'Pick a connection'}</option>
						{/if}
						{#each options as option (option.id)}
							<option value={option.id}>{option.name}</option>
						{/each}
					</select>
					<FormStatus
						error={held ?? noAnswer ?? (status?.message && !landed ? String(status.message) : null)}
						success={landed && (status?.saved || status?.message)
							? String(status?.message ?? 'Saved.')
							: null}
					/>
				</div>
			</div>
		</form>
		{#if adding}
			<ConnectionCreateForm
				{type}
				{providers}
				{secretsAvailable}
				use={useNew === 'none-in-use' ? !current : useNew}
				{confirmUse}
				taken={options.map((c) => c.name)}
				oncreated={() => (adding = false)}
				oncancel={() => (adding = false)}
			/>
		{:else}
			<div class="settings-actions start">
				<button type="button" class="btn btn-secondary btn-sm" onclick={() => (adding = true)}>
					Add a connection
				</button>
			</div>
		{/if}
	{/if}
</div>
