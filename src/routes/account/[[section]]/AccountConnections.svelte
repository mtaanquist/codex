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
	import { connectionGate, markSwitching, type LeaveState } from '#lib/saved-form.svelte';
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
	// The forms with unsaved edits, and the ones on their way.
	const dirty = new SvelteSet<string>();
	const busy = new SvelteSet<string>();
	// The ids the last Discover found, offered until another profile opens.
	let listed = $state<string[]>([]);
	// Another profile's page starts clean. On the id, not the object: every
	// reload of the page data makes a new one.
	const selectedId = $derived(selected?.id);
	$effect(() => {
		void selectedId;
		untrack(() => {
			added = [];
			newModel = '';
			listed = [];
			dirty.clear();
			unanswered = null;
		});
	});

	// "Leave without saving": the edits go, and the forms show what is saved.
	let cleared = $state(0);
	export function discard() {
		unanswered = null;
		added = [];
		newModel = '';
		dirty.clear();
		cleared += 1;
	}

	export function leaveState(): LeaveState {
		return {
			unsaved: dirty.size > 0,
			saving: ['name', 'key', 'url', 'models'].some((n) => busy.has(n))
		};
	}

	// Marks a form edited; the model id box (no name) saves nothing itself.
	// The base URL changed under the page (another tab's move, shown by a
	// reload): a key typed for the old one goes. Not after this tab's own move,
	// whose new server the writer may be typing a key for.
	// This tab's own base URL move is landing (a refused one is not).
	let movedHere = false;
	let shownAt = untrack(() => ({ id: selectedId, endpoint: selected?.endpoint }));
	$effect(() => {
		const now = { id: selectedId, endpoint: selected?.endpoint };
		untrack(() => {
			if (now.id === shownAt.id && now.endpoint !== shownAt.endpoint && !movedHere) {
				emptyKeys(document.getElementById('connection-detail'));
				dirty.delete('key');
			}
			shownAt = now;
		});
	});
	// Empties the key boxes under `root`, with an input event so a reload that
	// keeps typed text does not put a key back. Returns how many there were.
	function emptyKeys(root: Element | null): number {
		const keys = root?.querySelectorAll<HTMLInputElement>('input[type="password"]') ?? [];
		for (const key of keys) {
			key.value = '';
			key.dispatchEvent(new Event('input', { bubbles: true }));
		}
		return keys.length;
	}
	const edited = (name: string) => (event: Event) => {
		if ((event.target as HTMLInputElement).name) dirty.add(name);
	};

	// One press at a time per form. A landed press clears the form's edits; a
	// 409 (the base URL moved elsewhere) reloads and keeps what was typed. A
	// key box is emptied after a landed or refused press, and whenever the
	// stored base URL changes under it (above), so a key is never posted for
	// another server than the one it was typed for. No form.reset(): Svelte's
	// value= sets no defaultValue, so a reset would empty the boxes of stored
	// settings (#2628).
	// The press that came back with no answer, and what its form says.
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
					movedHere = name === 'url' && result.type === 'success';
					if (result.type === 'error') {
						unanswered = { scope: `connection-${name}`, message: noAnswerMessage(result) };
						await reloadWithin(() => reloadKeepingTyped(invalidateAll));
						return;
					}
					// Keeping typed text: the first reload after the page loads would
					// write stored values over it (see reloadKeepingTyped).
					const landed = result.type === 'success' ? formElement : undefined;
					await reloadKeepingTyped(() => update({ reset: false }), landed);
					const stale = result.type === 'failure' && result.status === 409;
					if (stale) await reloadKeepingTyped(invalidateAll);
					if ((stale || result.type === 'success') && emptyKeys(formElement) > 0) {
						dirty.delete(name);
					}
					if (result.type === 'success') {
						dirty.delete(name);
						await opts.done?.(result);
					}
				} finally {
					if (name === 'url') movedHere = false;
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
	const saved = (scope: string) =>
		unanswered?.scope !== scope && form?.scope === scope && 'saved' in form && !!form.saved;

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

	const confirmMove = press('url', {
		change: () => inUseChange(),
		ask: (posted) =>
			askConfirm({
				title: 'Change the base URL?',
				body:
					moveBody[selected!.type] +
					(String(posted.get('endpoint') ?? '').trim() === selected!.endpoint ? '' : indexNote()),
				confirmLabel: 'Change base URL'
			})
	});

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
			dirty.clear();
			await goto(listHref);
			// Shown as the Embeddings picker shows a switch's notice.
			if (result.type === 'success' && result.data?.notice) {
				const data = { scope: 'connection-use', type: 'embeddings', saved: true };
				await applyAction({ ...result, data: { ...data, message: result.data.notice } });
			}
		}
	});

	const afterModels = press('models', { done: () => (added = []) });
</script>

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
	{#key `${connection.id}:${cleared}`}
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
					use:enhance={press('name')}
					oninput={edited('name')}
				>
					<input type="hidden" name="id" value={connection.id} />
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
					<div class="settings-actions">
						<FormStatus
							error={message('connection-name')}
							success={saved('connection-name') ? 'Saved.' : null}
						/>
						<button type="submit" class="btn btn-primary" aria-disabled={busy.has('name')}>
							Rename
						</button>
					</div>
				</form>

				<form
					method="POST"
					action="?/connectionKey"
					autocomplete="off"
					use:enhance={press('key')}
					oninput={edited('key')}
				>
					<input type="hidden" name="id" value={connection.id} />
					<input type="hidden" name="shownEndpoint" value={connection.endpoint} />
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
					<div class="settings-actions">
						<FormStatus
							error={message('connection-key')}
							success={saved('connection-key') ? 'Saved.' : null}
						/>
						<button type="submit" class="btn btn-primary" aria-disabled={busy.has('key')}>
							Save key
						</button>
					</div>
				</form>

				{#if provider && !provider.baseUrl}
					<form
						method="POST"
						action="?/moveConnection"
						use:enhance={confirmMove}
						oninput={edited('url')}
					>
						<input type="hidden" name="id" value={connection.id} />
						<input type="hidden" name="shownEndpoint" value={connection.endpoint} />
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
						<div class="settings-actions">
							<FormStatus
								error={gate.heldAt('url') ??
									(saved('connection-url') ? null : message('connection-url'))}
								success={saved('connection-url') ? (message('connection-url') ?? 'Saved.') : null}
							/>
							<button type="submit" class="btn btn-primary" aria-disabled={busy.has('url')}>
								Change base URL
							</button>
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
					use:enhance={afterModels}
					oninput={edited('models')}
					onchange={edited('models')}
				>
					<input type="hidden" name="id" value={connection.id} />
					<input type="hidden" name="type" value={connection.type} />
					<input type="hidden" name="shownEndpoint" value={connection.endpoint} />
					{#if rows.length > 0}
						<div class="role-table">
							{#each rows as model (model)}
								{@const entry = connection.models[model] ?? {}}
								<input type="hidden" name="model" value={model} />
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
													aria-label="{model} price per million tokens sent, in dollars"
													value={perMillion(entry.priceManual?.prompt)}
													placeholder={entry.price ? perMillion(entry.price.prompt) : 'Price in'}
												/>
												<input
													class="input"
													type="number"
													min="0"
													step="any"
													name="price-out-{model}"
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
						<button type="button" class="btn btn-ghost btn-sm" onclick={addModel}>Add model</button>
					</div>
					{#if rows.length > 0}
						<div class="settings-actions">
							<FormStatus
								error={message('connection-models')}
								success={saved('connection-models') ? 'Saved.' : null}
							/>
							<button type="submit" class="btn btn-primary" aria-disabled={busy.has('models')}>
								Save
							</button>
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
