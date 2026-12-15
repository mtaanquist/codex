<script lang="ts">
	import type { SubmitFunction } from '$app/forms';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { enhance } from '#lib/enhance';
	import { askConfirm } from '#lib/confirm.svelte';
	import { withQuery } from '#lib/href';
	import ConnectionPicker from '#lib/components/ConnectionPicker.svelte';
	import { confirmEmbeddingsSwitch } from '#lib/embeddings-switch';
	import FormStatus from '#lib/components/FormStatus.svelte';
	import type { ProfileModel, ProfileType } from '#lib/server/connection-profiles';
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
		data.connections.find((c) => c.id === page.url.searchParams.get('connection')) ?? null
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
	let listed = $state<string[]>([]);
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
		form?.scope === scope && 'message' in form && form.message ? String(form.message) : null;
	const saved = (scope: string) => form?.scope === scope && 'saved' in form && !!form.saved;

	const moveBody: Record<ProfileType, string> = {
		assistant:
			'If the new address is on another server, the saved key is cleared, and so are the prices and context windows that server reported. The prices and context windows you typed, and Can read images, are kept.',
		embeddings:
			'If the new address is on another server, the saved key is cleared, and so are the vector sizes found on the old server. The prices you typed are kept, so check them for the new server.',
		narration:
			'If the new address is on another server, the saved key is cleared. The prices you typed are kept, so check them for the new server.'
	};

	const confirmMove: SubmitFunction = async ({ cancel }) => {
		if (
			!(await askConfirm({
				title: 'Change the base URL?',
				body: moveBody[selected!.type],
				confirmLabel: 'Change base URL'
			}))
		)
			cancel();
	};

	const afterDuplicate: SubmitFunction = () => {
		return async ({ result, update }) => {
			await update();
			if (result.type === 'success' && result.data?.created) {
				added = [];
				await goto(profileHref(String(result.data.created)));
			}
		};
	};

	const confirmDelete: SubmitFunction = async ({ cancel }) => {
		if (
			!(await askConfirm({
				title: `Delete ${selected!.name}?`,
				body: 'Its key and model settings go with it. This cannot be undone.',
				confirmLabel: 'Delete connection',
				danger: true
			}))
		) {
			cancel();
			return;
		}
		return async ({ result, update }) => {
			await update();
			if (result.type === 'success') await goto(listHref);
		};
	};

	const afterModels: SubmitFunction = () => {
		return async ({ result, update }) => {
			await update({ reset: false });
			if (result.type === 'success') added = [];
		};
	};

	const afterDiscover: SubmitFunction = () => {
		return async ({ result, update }) => {
			await update();
			if (result.type === 'success' && Array.isArray(result.data?.listed)) {
				listed = result.data.listed.map(String);
			}
		};
	};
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
		{@const own = data.connections.filter((c) => c.type === type.id)}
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
								<a class="btn btn-ghost btn-sm" href={profileHref(connection.id)}>Manage</a>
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
				confirmPick={type.id === 'embeddings'
					? (id) => confirmEmbeddingsSwitch(data.embeddingsSwitchStales, id)
					: undefined}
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

				<form method="POST" action="?/renameConnection" use:enhance>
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
						<button type="submit" class="btn btn-primary">Rename</button>
					</div>
				</form>

				<form method="POST" action="?/connectionKey" autocomplete="off" use:enhance>
					<input type="hidden" name="id" value={connection.id} />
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
						<button type="submit" class="btn btn-primary">Save key</button>
					</div>
				</form>

				{#if provider && !provider.baseUrl}
					<form method="POST" action="?/moveConnection" use:enhance={confirmMove}>
						<input type="hidden" name="id" value={connection.id} />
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
								error={saved('connection-url') ? null : message('connection-url')}
								success={saved('connection-url') ? (message('connection-url') ?? 'Saved.') : null}
							/>
							<button type="submit" class="btn btn-primary">Change base URL</button>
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
				<form method="POST" action="?/testConnection" use:enhance>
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
							error={form?.scope === 'connection-test' && 'message' in form && form.message
								? String(form.message)
								: null}
							success={form?.scope === 'connection-test' && 'reply' in form && form.reply
								? String(form.reply)
								: null}
						/>
						<button type="submit" class="btn btn-secondary">Test connection</button>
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
					<form method="POST" action="?/discoverConnectionModels" use:enhance={afterDiscover}>
						<input type="hidden" name="id" value={connection.id} />
						<div class="settings-actions start">
							<button type="submit" class="btn btn-secondary btn-sm">Discover models</button>
							<FormStatus
								error={message('connection-discover')}
								success={listed.length > 0
									? `Found ${listed.length} ${listed.length === 1 ? 'model' : 'models'}.`
									: null}
							/>
						</div>
					</form>
				{/if}
				<form method="POST" action="?/saveConnectionModels" use:enhance={afterModels}>
					<input type="hidden" name="id" value={connection.id} />
					<input type="hidden" name="type" value={connection.type} />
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
							<button type="submit" class="btn btn-primary">Save</button>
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
						<button type="submit" class="btn btn-secondary">Duplicate</button>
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
								{#each data.connections.filter((c) => c.type === connection.type && c.id !== connection.id) as other (other.id)}
									<option value={other.id}>{other.name}</option>
								{/each}
								<option value="none">{typeInfo(connection.type).none}</option>
							</select>
						</div>
					{/if}
					<div class="settings-actions">
						<FormStatus error={message('connection-delete')} />
						<button type="submit" class="btn btn-danger">Delete connection</button>
					</div>
				</form>
			</div>
		</div>
	{/key}
{/if}
