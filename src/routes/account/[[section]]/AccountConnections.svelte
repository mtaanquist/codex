<script lang="ts">
	import { applyAction, type ActionResult, type SubmitFunction } from '$app/forms';
	import { goto, invalidateAll } from '$app/navigation';
	import { untrack } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { enhance } from '#lib/enhance';
	import {
		noAnswerMessage,
		PRESS_TIME_LIMIT_MS,
		reloadKeepingTyped,
		reloadWithin,
		SAVE_TIME_LIMIT_MS
	} from '#lib/autosave-form';
	import { limitTime } from '#lib/submit-time-limit';
	import { askConfirm } from '#lib/confirm.svelte';
	import { withQuery } from '#lib/href';
	import ConnectionPicker from '#lib/components/ConnectionPicker.svelte';
	import { confirmEmbeddingsSwitch, INDEX_NOTE } from '#lib/embeddings-switch';
	import FormStatus from '#lib/components/FormStatus.svelte';
	import type { ProfileModel, ProfileType } from '#lib/server/connection-profiles';
	import {
		connectionGate,
		markSwitching,
		savedForm,
		statusOf,
		type LeaveState,
		type SavedForm
	} from '#lib/saved-form.svelte';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// The writer's connection profiles, by type, with the one each use runs on;
	// ?connection=<id> opens one profile's own page.
	const TYPES: { id: ProfileType; title: string; use: string; none: string; blurb: string }[] = [
		{
			id: 'assistant',
			title: 'Assistant',
			use: 'Connection the Assistant uses',
			none: 'None',
			blurb: 'Chat models the Assistant talks to.'
		},
		{
			id: 'embeddings',
			title: 'Embeddings',
			use: 'Connection search by meaning uses',
			none: 'None',
			blurb: 'Embeddings models that index your universes for search by meaning.'
		},
		{
			id: 'narration',
			title: 'Narration',
			use: 'Connection listening uses',
			none: 'The device voice',
			blurb: 'Speech services that read your scenes aloud.'
		}
	];

	const listHref = resolve('/account/[[section]]', { section: 'connections' });
	const profileHref = (id: string) => withQuery(listHref, { connection: id });
	const selected = $derived(
		data.connectionDetails.find((c) => c.id === page.url.searchParams.get('connection')) ?? null
	);
	const typeInfo = (type: ProfileType) => TYPES.find((t) => t.id === type)!;

	function providerOf(type: ProfileType, id: string) {
		return data.connectionProviders[type].find((p) => p.id === id);
	}

	function serverOf(endpoint: string): string {
		try {
			return new URL(endpoint).host;
		} catch {
			return 'No base URL yet';
		}
	}

	// Stored per token; typed per million tokens.
	function perMillion(value: number | undefined): string {
		return value === undefined ? '' : String(Number((value * 1_000_000).toPrecision(12)));
	}

	// A model gets a row once the writer has set something for it (or a test
	// found its vector size); what discovery alone reported stays out of the
	// list, which can run to hundreds.
	function hasOwnSettings(model: ProfileModel): boolean {
		return (
			!!model.priceManual ||
			model.contextManual !== undefined ||
			model.vision === true ||
			model.pricePerToken !== undefined ||
			model.pricePer1kCharsUsd !== undefined ||
			model.dimensions !== undefined
		);
	}

	let added = $state<string[]>([]);
	let newModel = $state('');
	// The presses (Test, Discover, Duplicate, Delete) on their way.
	const busy = new SvelteSet<string>();
	// The ids the last Discover found, offered until another profile opens.
	let listed = $state<string[]>([]);

	// The profile's own settings save with their Save button and post only
	// what the writer edited (see savedForm). Each names the base URL it was
	// shown for, and Models the profile's version too: a save made over
	// another tab's is refused (409) and the edits stay on show over it.
	let nameForm = $state<HTMLFormElement>();
	let keyForm = $state<HTMLFormElement>();
	let urlForm = $state<HTMLFormElement>();
	let modelsForm = $state<HTMLFormElement>();
	const nameSave = savedForm({ form: () => nameForm, always: ['id', 'name'] });
	// A key is only for the server it was typed for: a refused one goes too.
	const keySave = savedForm({
		form: () => keyForm,
		always: ['id', 'shownEndpoint', 'apiKey'],
		onCleared: () => {
			const key = keyForm?.elements.namedItem('apiKey');
			if (key instanceof HTMLInputElement) key.value = '';
		}
	});
	const urlSave = savedForm({
		form: () => urlForm,
		always: ['id', 'shownEndpoint', 'endpoint'],
		keepWhenStale: true
	});
	// The base URL and version Models was edited for, kept from its first
	// edit: a reload that brings another tab's save must not let typed prices
	// replace it unseen. This tab's own saves move them forward (see below).
	let modelsShown = $state<{ endpoint: string; version: string } | null>(null);
	const shownNow = () =>
		selected ? { endpoint: selected.endpoint, version: selected.updatedAt.toISOString() } : null;
	const modelsSave = savedForm({
		form: () => modelsForm,
		always: ['id', 'type', 'shownEndpoint', 'shownVersion'],
		keepWhenStale: true,
		onCleared: () => {
			added = [];
			modelsShown = null;
		},
		// The writer now sees what is stored; a row another tab emptied stays
		// for the edits kept on it.
		onStale: (kept) => {
			modelsShown = shownNow();
			// The field prefixes of the type, as the server reads them.
			const prefix =
				selected?.type === 'assistant' ? /^(price-in-|price-out-|context-|vision-)/ : /^price-/;
			const models = kept.map((name) => name.replace(prefix, ''));
			added = [...new Set([...added, ...models])];
		}
	});
	function modelsEdit(event: Event) {
		if (!modelsSave.dirty) modelsShown = shownNow();
		modelsSave.onedit(event);
	}
	const forms = [nameSave, keySave, urlSave, modelsSave];

	// Another profile's page starts clean. On the id, not the object: every
	// reload of the page data makes a new one.
	const selectedId = $derived(selected?.id);
	$effect(() => {
		void selectedId;
		untrack(() => {
			discard();
			listed = [];
		});
	});

	// "Leave without saving": the edits go, and the forms show what is saved.
	export function discard() {
		unanswered = null;
		newModel = '';
		for (const saved of forms) void saved.discard();
	}

	export function leaveState(): LeaveState {
		return {
			unsaved: forms.some((saved) => saved.dirty),
			saving: forms.some((saved) => saved.saving)
		};
	}

	// The base URL changed under the page (another tab's move, shown by a
	// reload): a key typed for the old one goes. Not after this tab's own move,
	// whose new server the writer may be typing a key for.
	let movedHere = false;
	let shownAt = untrack(() => ({ id: selectedId, endpoint: selected?.endpoint }));
	$effect(() => {
		const now = { id: selectedId, endpoint: selected?.endpoint };
		untrack(() => {
			if (now.id === shownAt.id && now.endpoint !== shownAt.endpoint && !movedHere) {
				void keySave.discard();
			}
			shownAt = now;
		});
	});
	// This tab's own save landed. Made over the version Models was edited
	// for, its bump is no news: Models moves to it (and to a base URL it
	// moved to). Made over another tab's save, Models still answers to that.
	function ownLanded(result: ActionResult, moved = false) {
		const versions = result.type === 'success' ? result.data?.versions : undefined;
		if (modelsShown && selected && versions?.before === modelsShown.version) {
			const endpoint = moved ? selected.endpoint : modelsShown.endpoint;
			modelsShown = { endpoint, version: String(versions.after) };
		}
	}
	const ownSave =
		(saved: SavedForm): SubmitFunction =>
		async (input) => {
			const after = await saved.submit(input);
			if (!after) return;
			return async (answer) => {
				await after(answer);
				ownLanded(answer.result);
			};
		};

	// One press at a time each. The press that came back with no answer, and
	// what its form says.
	let unanswered = $state<{ scope: string; message: string } | null>(null);
	function press(
		name: string,
		opts: {
			ask?: (posted: FormData) => Promise<boolean>;
			done?: (result: ActionResult) => unknown;
			// The change of a use's connection this press makes, if any: it goes
			// through the page's gate (see connectionGate).
			change?: (posted: FormData) => { type: ProfileType; toNone: boolean } | null;
		} = {}
	): SubmitFunction {
		return async ({ cancel, controller, formElement, formData }) => {
			if (busy.has(name)) return cancel();
			// One that never settles would hold the press (and a use's forms).
			limitTime(
				controller,
				['test', 'discover'].includes(name) ? PRESS_TIME_LIMIT_MS : SAVE_TIME_LIMIT_MS
			);
			const change = opts.change?.(formData) ?? null;
			if (change && !gate.open(change.type, change.toNone, name)) return cancel();
			busy.add(name);
			if (opts.ask && !(await opts.ask(formData))) {
				busy.delete(name);
				return cancel();
			}
			unanswered = null;
			if (change) markSwitching(change.type, true);
			return async ({ result, update }) => {
				try {
					if (result.type === 'error') {
						unanswered = { scope: `connection-${name}`, message: noAnswerMessage(result) };
						await reloadWithin(() => reloadKeepingTyped(invalidateAll));
						return;
					}
					// Keeping typed text: the first reload after the page loads would
					// write stored values over it (see reloadKeepingTyped).
					const landed = result.type === 'success' ? formElement : undefined;
					await reloadKeepingTyped(() => update({ reset: false }), landed);
					if (result.type === 'success') {
						ownLanded(result);
						await opts.done?.(result);
					}
				} finally {
					busy.delete(name);
					if (change) markSwitching(change.type, false);
				}
			};
		};
	}
	const rows = $derived(
		selected
			? [
					...new Set([
						...Object.entries(selected.models)
							.filter(([, model]) => hasOwnSettings(model))
							.map(([id]) => id),
						...added
					])
				].sort()
			: []
	);
	const suggestions = $derived(
		selected ? [...new Set([...listed, ...Object.keys(selected.models)])].sort() : []
	);

	function addModel() {
		const id = newModel.trim();
		if (id && !rows.includes(id)) added = [...added, id];
		newModel = '';
	}

	const message = (scope: string) =>
		unanswered?.scope === scope
			? unanswered.message
			: form?.scope === scope && 'message' in form && form.message
				? String(form.message)
				: null;
	// A saved form's status line: a move says what it cleared.
	const status = (saved: SavedForm, scope: string) =>
		form?.scope === scope && 'saved' in form && form.saved
			? statusOf(saved, null, message(scope) ?? 'Saved.')
			: statusOf(saved, message(scope), null);

	const moveBody: Record<ProfileType, string> = {
		assistant:
			'If the new address is on another server, the saved key is cleared, and so are the prices and context windows that server reported. If it is also on another host, the prices and context windows you typed and the Can read images marks are cleared too, so set them again for the new server.',
		embeddings:
			'If the new address is on another server, the saved key is cleared, and so are the prices and vector sizes, typed or found, so set them again for the new server.',
		narration:
			'If the new address is on another server, the saved key is cleared, and so are the prices and the default voice, model and format, so set them again for the new server.'
	};

	const indexNote = () => (selected?.type === 'embeddings' && selected.inUse ? INDEX_NOTE : '');

	const gate = connectionGate();
	// Moving or deleting the one in use changes the use's connection.
	const inUseChange = (toNone = false) =>
		selected?.inUse ? { type: selected.type, toNone } : null;

	// Moving the one in use changes the use's connection: it goes through the
	// gate, and the use's forms wait until it lands.
	const confirmMove: SubmitFunction = async (input) => {
		if (urlSave.held) return input.cancel();
		const change = inUseChange();
		if (change && !gate.open(change.type, change.toNone, 'url')) return input.cancel();
		const moved = String(input.formData.get('endpoint') ?? '').trim() !== selected!.endpoint;
		const go = await askConfirm({
			title: 'Change the base URL?',
			body: moveBody[selected!.type] + (moved ? indexNote() : ''),
			confirmLabel: 'Change base URL'
		});
		const after = go ? urlSave.submit(input) : input.cancel();
		if (!after) return;
		if (change) markSwitching(change.type, true);
		return async (answer) => {
			movedHere = answer.result.type === 'success';
			try {
				await after(answer);
				ownLanded(answer.result, true);
				// It may have landed: the page shows what is stored, and says so.
				if (answer.result.type === 'error') {
					urlSave.say({ error: noAnswerMessage(answer.result) });
					await reloadWithin(() => reloadKeepingTyped(invalidateAll));
				}
			} finally {
				movedHere = false;
				if (change) markSwitching(change.type, false);
			}
		};
	};

	const afterDuplicate = press('duplicate', {
		done: (result) =>
			result.type === 'success' && result.data?.created
				? goto(profileHref(String(result.data.created)))
				: undefined
	});

	const confirmDelete = press('delete', {
		change: (posted) => inUseChange(posted.get('replacement') === 'none'),
		ask: () =>
			askConfirm({
				title: `Delete ${selected!.name}?`,
				body: `Its key and model settings go with it. This cannot be undone.${indexNote()}`,
				confirmLabel: 'Delete connection',
				danger: true
			}),
		done: async (result) => {
			// The profile is gone, and its unsaved edits with it.
			discard();
			await goto(listHref);
			// Shown as the Embeddings picker shows a switch's notice.
			if (result.type === 'success' && result.data?.notice) {
				const data = { scope: 'connection-use', type: 'embeddings', saved: true };
				await applyAction({ ...result, data: { ...data, message: result.data.notice } });
			}
		}
	});
</script>

<!-- The profile's own settings save with their Save button; see savedForm. -->
{#snippet saveButtons(saved: SavedForm, label: string)}
	{#if saved.dirty && !saved.held}
		<button type="button" class="btn btn-ghost" onclick={saved.discard}>Discard changes</button>
	{/if}
	<button type="submit" class="btn btn-primary" aria-disabled={saved.held}>
		{saved.saving ? 'Saving...' : label}
	</button>
{/snippet}

<div class="admin-head">
	<p class="admin-eyebrow">Account</p>
	<h1 class="admin-title">Connections</h1>
	<p class="admin-lede">
		Your saved connections to model services, each with its own key. Keep as many as you like and
		pick which one the Assistant, search by meaning and listening use.
	</p>
</div>

{#if !selected}
	{#each TYPES as type (type.id)}
		{@const own = data.connectionDetails.filter((c) => c.type === type.id)}
		<div class="admin-block" id="connections-{type.id}">
			<div class="admin-block-head">
				<h2 class="admin-block-title">{type.title}</h2>
				<p class="admin-block-sub">{type.blurb}</p>
			</div>
			{#if own.length > 0}
				<div class="admin-card tight">
					<div class="attn-list">
						{#each own as connection (connection.id)}
							<div class="list-row">
								<div class="list-main">
									<div class="list-title">
										<a href={profileHref(connection.id)}>{connection.name}</a>
										{#if connection.inUse}<span class="pill pill-accent">In use</span>{/if}
									</div>
									<div class="list-sub">
										{providerOf(type.id, connection.provider)?.label ?? connection.provider} ·
										{serverOf(connection.endpoint)} ·
										{connection.hasKey ? 'Key saved' : 'No key'}
									</div>
								</div>
							</div>
						{/each}
					</div>
				</div>
			{/if}
			<ConnectionPicker
				type={type.id}
				label={type.use}
				connections={data.connections}
				providers={data.connectionProviders[type.id]}
				secretsAvailable={data.secretsAvailable}
				noneLabel={type.none}
				useNew={false}
				confirmPick={type.id === 'embeddings' ? confirmEmbeddingsSwitch : undefined}
			/>
		</div>
	{/each}
{:else}
	{@const connection = selected}
	{@const provider = providerOf(connection.type, connection.provider)}
	{#key connection.id}
		<div id="connection-detail">
			<div class="admin-block">
				<p><a href={listHref}>All connections</a></p>
				<div class="admin-block-head">
					<h2 class="admin-block-title">
						{connection.name}
						{#if connection.inUse}<span class="pill pill-accent">In use</span>{/if}
					</h2>
					<p class="admin-block-sub">
						{typeInfo(connection.type).title} connection · {provider?.label ?? connection.provider}
						· {serverOf(connection.endpoint)} · {connection.hasKey ? 'Key saved' : 'No key'}
					</p>
				</div>

				<form
					method="POST"
					action="?/renameConnection"
					bind:this={nameForm}
					use:enhance={ownSave(nameSave)}
					oninput={nameSave.onedit}
				>
					<input type="hidden" name="id" value={connection.id} />
					<div class="settings-wait" inert={nameSave.saving} aria-busy={nameSave.saving}>
						{#key nameSave.rebuilt}
							<div class="field">
								<label for="connection-name">Name</label>
								<input
									id="connection-name"
									name="name"
									class="input"
									required
									maxlength="200"
									value={connection.name}
								/>
							</div>
						{/key}
					</div>
					<div class="settings-actions">
						<FormStatus {...status(nameSave, 'connection-name')} />
						{@render saveButtons(nameSave, 'Rename')}
					</div>
				</form>

				<form
					method="POST"
					action="?/connectionKey"
					autocomplete="off"
					bind:this={keyForm}
					use:enhance={ownSave(keySave)}
					oninput={keySave.onedit}
				>
					<input type="hidden" name="id" value={connection.id} />
					<input type="hidden" name="shownEndpoint" value={connection.endpoint} />
					<div class="settings-wait" inert={keySave.saving} aria-busy={keySave.saving}>
						{#key keySave.rebuilt}
							<div class="field">
								<label for="connection-key">API key</label>
								<input
									id="connection-key"
									name="apiKey"
									class="input"
									type="password"
									disabled={!data.secretsAvailable}
									placeholder={connection.hasKey
										? 'Saved. Type a new one to replace it.'
										: (provider?.keyHint ?? '')}
								/>
							</div>
						{/key}
					</div>
					<div class="settings-actions">
						<FormStatus {...status(keySave, 'connection-key')} />
						{@render saveButtons(keySave, 'Save key')}
					</div>
				</form>

				{#if provider && !provider.baseUrl}
					<form
						method="POST"
						action="?/moveConnection"
						bind:this={urlForm}
						use:enhance={confirmMove}
						oninput={urlSave.onedit}
					>
						<input type="hidden" name="id" value={connection.id} />
						<input type="hidden" name="shownEndpoint" value={connection.endpoint} />
						<div class="settings-wait" inert={urlSave.saving} aria-busy={urlSave.saving}>
							{#key urlSave.rebuilt}
								<div class="field">
									<label for="connection-url">Base URL</label>
									<div>
										<input
											id="connection-url"
											name="endpoint"
											class="input"
											type="url"
											value={connection.endpoint}
											placeholder="http://localhost:11434/v1"
										/>
										<p class="field-hint">
											A key is only ever sent to the server it was saved for, so moving to another
											server clears it.
										</p>
									</div>
								</div>
							{/key}
						</div>
						<div class="settings-actions">
							{#if gate.heldAt('url')}
								<FormStatus error={gate.heldAt('url')} />
							{:else}
								<FormStatus {...status(urlSave, 'connection-url')} />
							{/if}
							{@render saveButtons(urlSave, 'Change base URL')}
						</div>
					</form>
				{/if}
			</div>

			<div class="admin-block">
				<div class="admin-block-head">
					<h2 class="admin-block-title">Test connection</h2>
					<p class="admin-block-sub">
						{connection.type === 'narration'
							? 'Asks the service for its voices. No sample is read, so it costs nothing.'
							: 'Sends one short request to the model, which your provider may charge for.'}
					</p>
				</div>
				<form method="POST" action="?/testConnection" use:enhance={press('test')}>
					<input type="hidden" name="id" value={connection.id} />
					{#if connection.type !== 'narration'}
						<div class="field">
							<label for="connection-test-model">Model</label>
							<input
								id="connection-test-model"
								name="model"
								class="input"
								list="connection-models"
								required={connection.type === 'embeddings'}
								placeholder={connection.type === 'assistant'
									? 'Leave empty for the suggested chat model'
									: 'text-embedding-3-small'}
							/>
						</div>
					{/if}
					<div class="settings-actions">
						<FormStatus
							live
							error={message('connection-test')}
							success={unanswered?.scope !== 'connection-test' &&
							form?.scope === 'connection-test' &&
							'reply' in form &&
							form.reply
								? String(form.reply)
								: null}
						/>
						<button type="submit" class="btn btn-secondary" aria-disabled={busy.has('test')}>
							Test connection
						</button>
					</div>
				</form>
			</div>

			<div class="admin-block">
				<div class="admin-block-head">
					<h2 class="admin-block-title">Models</h2>
					<p class="admin-block-sub">
						{#if connection.type === 'assistant'}
							Prices are in dollars per million tokens, sent (in) and received (out); cost estimates
							and the spend cap need them. The context window is how much a model takes in one
							request, in tokens. Tick Can read images for a model that accepts pictures. Empty
							boxes use what the server reports.
						{:else if connection.type === 'embeddings'}
							The price is in dollars per million tokens sent; enter 0 for a free model on your own
							machine. Test connection finds the vector size.
						{:else}
							The price is in dollars per 1,000 characters read; enter 0 for a free server.
						{/if}
					</p>
				</div>
				<datalist id="connection-models">
					{#each suggestions as id (id)}<option value={id}></option>{/each}
				</datalist>
				{#if connection.type === 'assistant'}
					<form
						method="POST"
						action="?/discoverConnectionModels"
						use:enhance={press('discover', {
							done: (result) => {
								if (result.type === 'success' && Array.isArray(result.data?.listed))
									listed = result.data.listed.map(String);
							}
						})}
					>
						<input type="hidden" name="id" value={connection.id} />
						<div class="settings-actions start">
							<button
								type="submit"
								class="btn btn-secondary btn-sm"
								aria-disabled={busy.has('discover')}
							>
								Discover models
							</button>
							<FormStatus
								error={message('connection-discover')}
								success={listed.length > 0
									? `Found ${listed.length} ${listed.length === 1 ? 'model' : 'models'}.`
									: null}
							/>
						</div>
					</form>
				{/if}
				<form
					method="POST"
					action="?/saveConnectionModels"
					bind:this={modelsForm}
					use:enhance={modelsSave.submit}
					oninput={modelsEdit}
					onchange={modelsEdit}
				>
					<input type="hidden" name="id" value={connection.id} />
					<input type="hidden" name="type" value={connection.type} />
					<input
						type="hidden"
						name="shownEndpoint"
						value={modelsShown?.endpoint ?? connection.endpoint}
					/>
					<input
						type="hidden"
						name="shownVersion"
						value={modelsShown?.version ?? connection.updatedAt.toISOString()}
					/>
					<div class="settings-wait" inert={modelsSave.saving} aria-busy={modelsSave.saving}>
						{#key modelsSave.rebuilt}
							{#if rows.length > 0}
								<div class="role-table">
									{#each rows as model (model)}
										{@const entry = connection.models[model] ?? {}}
										{@const pair = JSON.stringify([`price-in-${model}`, `price-out-${model}`])}
										<div class="role-row">
											<div class="role-row-label">
												<div class="role-row-name">{model}</div>
												<div class="role-row-hint">
													{#if connection.type === 'assistant'}
														{entry.context
															? `The server reports ${entry.context} tokens.`
															: 'The server reports no context window.'}
													{:else if connection.type === 'embeddings' && entry.dimensions}
														Vectors of {entry.dimensions} numbers.
													{/if}
												</div>
											</div>
											<div class="role-row-controls">
												{#if connection.type === 'assistant'}
													<input
														class="input"
														type="number"
														min="1"
														step="1"
														name="context-{model}"
														aria-label="{model} context window in tokens"
														value={entry.contextManual ?? ''}
														placeholder={entry.context ? String(entry.context) : 'Context window'}
													/>
													<div class="price-pair">
														<input
															class="input"
															type="number"
															min="0"
															step="any"
															name="price-in-{model}"
															data-edits={pair}
															aria-label="{model} price per million tokens sent, in dollars"
															value={perMillion(entry.priceManual?.prompt)}
															placeholder={entry.price
																? perMillion(entry.price.prompt)
																: 'Price in'}
														/>
														<input
															class="input"
															type="number"
															min="0"
															step="any"
															name="price-out-{model}"
															data-edits={pair}
															aria-label="{model} price per million tokens received, in dollars"
															value={perMillion(entry.priceManual?.completion)}
															placeholder={entry.price
																? perMillion(entry.price.completion)
																: 'Price out'}
														/>
													</div>
													<label class="check-row">
														<input
															type="checkbox"
															name="vision-{model}"
															aria-label="{model} can read images"
															checked={entry.vision === true}
														/>
														Can read images
													</label>
												{:else}
													<input
														class="input"
														type="number"
														min="0"
														step="any"
														name="price-{model}"
														aria-label={connection.type === 'embeddings'
															? `${model} price per million tokens, in dollars`
															: `${model} price per 1,000 characters, in dollars`}
														value={connection.type === 'embeddings'
															? perMillion(entry.pricePerToken)
															: (entry.pricePer1kCharsUsd ?? '')}
													/>
												{/if}
											</div>
										</div>
									{/each}
								</div>
							{/if}
							<div class="settings-actions start">
								<input
									class="input short"
									list="connection-models"
									aria-label="Model to add"
									placeholder="Model id"
									bind:value={newModel}
									onkeydown={(event) => {
										if (event.key === 'Enter') {
											event.preventDefault();
											addModel();
										}
									}}
								/>
								<button type="button" class="btn btn-ghost btn-sm" onclick={addModel}>
									Add model
								</button>
							</div>
						{/key}
					</div>
					{#if rows.length > 0}
						<div class="settings-actions">
							<FormStatus {...status(modelsSave, 'connection-models')} />
							{@render saveButtons(modelsSave, 'Save')}
						</div>
					{/if}
				</form>
			</div>

			<div class="admin-block">
				<div class="admin-block-head">
					<h2 class="admin-block-title">Duplicate</h2>
					<p class="admin-block-sub">
						A copy with the same server, key and model settings, to try a variant.
					</p>
				</div>
				<form method="POST" action="?/duplicateConnection" use:enhance={afterDuplicate}>
					<input type="hidden" name="id" value={connection.id} />
					<div class="field">
						<label for="connection-copy">Name of the copy</label>
						<input
							id="connection-copy"
							name="name"
							class="input"
							required
							maxlength="200"
							value="{connection.name} copy"
						/>
					</div>
					<div class="settings-actions">
						<FormStatus error={message('connection-duplicate')} />
						<button type="submit" class="btn btn-secondary" aria-disabled={busy.has('duplicate')}>
							Duplicate
						</button>
					</div>
				</form>
			</div>

			<div class="admin-block">
				<div class="admin-block-head">
					<h2 class="admin-block-title">Delete</h2>
					{#if connection.inUse}
						<p class="admin-block-sub">
							This connection is in use. Pick what is used instead, then delete it.
						</p>
					{/if}
				</div>
				<form method="POST" action="?/deleteConnection" use:enhance={confirmDelete}>
					<input type="hidden" name="id" value={connection.id} />
					{#if connection.inUse}
						<div class="field">
							<label for="connection-replacement">Use instead</label>
							<select id="connection-replacement" name="replacement" class="select" required>
								<option value="" disabled selected>Pick one</option>
								{#each data.connectionDetails.filter((c) => c.type === connection.type && c.id !== connection.id) as other (other.id)}
									<option value={other.id}>{other.name}</option>
								{/each}
								<option value="none">{typeInfo(connection.type).none}</option>
							</select>
						</div>
					{/if}
					<div class="settings-actions">
						<FormStatus error={gate.heldAt('delete') ?? message('connection-delete')} />
						<button type="submit" class="btn btn-danger" aria-disabled={busy.has('delete')}>
							Delete connection
						</button>
					</div>
				</form>
			</div>
		</div>
	{/key}
{/if}
