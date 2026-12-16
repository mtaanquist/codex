<script lang="ts">
	import type { SubmitFunction } from '$app/forms';
	import { enhance } from '#lib/enhance';
	import { invalidateAll } from '$app/navigation';
	import {
		noAnswerMessage,
		ownAction,
		reloadKeepingTyped,
		reloadWithin,
		SAVE_TIME_LIMIT_MS
	} from '#lib/autosave-form';
	import { limitTime } from '#lib/submit-time-limit';
	import { markSwitching, markTyped } from '#lib/saved-form.svelte';
	import { tick } from 'svelte';
	import type { ProfileProvider, ProfileType } from '#lib/server/connection-profiles';
	import FormStatus from './FormStatus.svelte';

	// Adds a connection profile of one type, in place: a provider, a name
	// (the provider's, until the writer types one), a base URL for a server
	// the writer enters, and the key. Posts to the account page's
	// createConnection action; with `use`, the new connection is also the one
	// in use, so first-time setup is this one step.
	let {
		type,
		providers,
		secretsAvailable,
		use = false,
		confirmUse,
		taken = [],
		oncreated,
		oncancel
	}: {
		type: ProfileType;
		providers: ProfileProvider[];
		secretsAvailable: boolean;
		use?: boolean;
		// Asked before a connection is added in use; false adds nothing.
		confirmUse?: () => Promise<boolean>;
		// Names of this type already in use, so the suggested one is free.
		taken?: string[];
		oncreated?: (id: string) => void;
		oncancel?: () => void;
	} = $props();

	const uid = $props.id();
	// svelte-ignore state_referenced_locally
	let provider = $state(providers[0]?.id ?? '');
	const chosen = $derived(providers.find((p) => p.id === provider) ?? providers[0]);
	let typedName = $state<string | null>(null);
	const suggested = $derived.by(() => {
		const base = chosen?.label ?? '';
		let name = base;
		for (let n = 2; taken.includes(name); n++) name = `${base} ${n}`;
		return name;
	});
	let error = $state<string | null>(null);
	let busy = $state(false);
	// A base URL or key typed and not added yet: leaving the section asks.
	let typed = $state(false);
	let formEl = $state<HTMLFormElement>();
	const recount = () => {
		typed = ['endpoint', 'apiKey'].some(
			(name) => !!formEl?.querySelector<HTMLInputElement>(`[name="${name}"]`)?.value
		);
	};
	// "Leave without saving": what was typed goes.
	const me = {
		reset: () => {
			formEl?.reset();
			provider = providers[0]?.id ?? '';
			typedName = null;
			typed = false;
		}
	};
	$effect(() => {
		markTyped(me, typed);
		return () => markTyped(me, false);
	});
	// A provider with its own base URL takes the base URL box away.
	$effect(() => {
		void provider;
		void tick().then(recount);
	});

	const submit: SubmitFunction = async ({ cancel, controller }) => {
		if (busy) return cancel();
		// A request that never settles would hold the use's forms (markSwitching).
		limitTime(controller, SAVE_TIME_LIMIT_MS);
		busy = true;
		error = null;
		// As posted: once the new one is in use, a picker may turn `use` off.
		const using = use;
		if (using && confirmUse && !(await confirmUse())) {
			busy = false;
			return cancel();
		}
		// Added in use: the forms of the use wait until it lands.
		if (using) markSwitching(type, true);
		return async ({ result, update }) => {
			try {
				busy = false;
				if (result.type === 'error') {
					// It may still be added later: the page shows what is stored.
					error = noAnswerMessage(result);
					await reloadWithin(() => reloadKeepingTyped(invalidateAll));
					return;
				}
				if (result.type === 'failure') {
					error = String(result.data?.message ?? 'Not added. Try again.');
					return;
				}
				await reloadKeepingTyped(() => update({ reset: false }));
				if (result.type === 'success' && result.data?.created) {
					typed = false;
					oncreated?.(String(result.data.created));
				}
			} finally {
				if (using) markSwitching(type, false);
			}
		};
	};
</script>

<form
	class="admin-card connection-create"
	method="POST"
	action={ownAction('createConnection')}
	autocomplete="off"
	use:enhance={submit}
	bind:this={formEl}
	oninput={recount}
>
	<input type="hidden" name="type" value={type} />
	{#if use}<input type="hidden" name="use" value="1" />{/if}
	<div class="field">
		<label for="{uid}-provider">Provider</label>
		<select id="{uid}-provider" name="provider" class="select" bind:value={provider}>
			{#each providers as option (option.id)}
				<option value={option.id}>{option.label}</option>
			{/each}
		</select>
	</div>
	<div class="field">
		<label for="{uid}-name">Name</label>
		<input
			id="{uid}-name"
			name="name"
			class="input"
			required
			maxlength="200"
			value={typedName ?? suggested}
			defaultValue={suggested}
			oninput={(event) => (typedName = event.currentTarget.value)}
		/>
	</div>
	{#if chosen && !chosen.baseUrl}
		<div class="field">
			<label for="{uid}-endpoint">Base URL</label>
			<input
				id="{uid}-endpoint"
				name="endpoint"
				class="input"
				type="url"
				placeholder="http://localhost:11434/v1"
			/>
		</div>
	{/if}
	<div class="field">
		<label for="{uid}-key">API key</label>
		<div>
			<!-- A key typed for one provider is not posted with another. -->
			{#key provider}
				<input
					id="{uid}-key"
					name="apiKey"
					class="input"
					type="password"
					placeholder={chosen?.keyHint ?? ''}
					required={secretsAvailable && !!chosen?.keyRequired}
					disabled={!secretsAvailable}
				/>
			{/key}
			{#if !secretsAvailable}
				<p class="field-hint">
					This Codex cannot store keys until the site admin sets APP_SECRET on the server.
				</p>
			{/if}
		</div>
	</div>
	<div class="settings-actions">
		<FormStatus live {error} />
		{#if oncancel}
			<button type="button" class="btn btn-ghost" onclick={oncancel}>Cancel</button>
		{/if}
		<button type="submit" class="btn btn-primary" aria-disabled={busy}>
			{busy ? 'Adding...' : 'Add connection'}
		</button>
	</div>
</form>
