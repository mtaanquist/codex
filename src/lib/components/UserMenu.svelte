<script lang="ts">
	import { signOutSubmit } from '#lib/sign-out';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { dismiss } from '#lib/dismiss';
	import { menu } from '#lib/menu';
	import { BACK_UP, CHANGE_PLACE, QUIT, desktopApp } from '#lib/desktop-app';
	import { authorInitials } from '#lib/review-ui';
	import Icon from './Icon.svelte';

	type MenuUser = {
		displayName: string;
		email: string;
		isAdmin: boolean;
		isModerator?: boolean;
	};
	const user = $derived(page.data.user as MenuUser | null);

	const local = $derived(page.data.local);
	const app = desktopApp();

	let open = $state(false);
	let trigger = $state<HTMLButtonElement>();
</script>

{#if user}
	<div
		class="avatar-menu"
		class:open
		use:dismiss={{
			enabled: open,
			close: () => (open = false),
			refocus: () => trigger?.focus()
		}}
	>
		<button
			bind:this={trigger}
			class="avatar"
			type="button"
			title={local ? 'App' : 'Account'}
			aria-label={local ? 'App menu' : 'Account menu'}
			aria-haspopup="menu"
			aria-expanded={open}
			onclick={() => (open = !open)}
		>
			{authorInitials(user.displayName)}
		</button>

		{#if open}
			<div
				class="avatar-dropdown"
				role="menu"
				use:menu={{ close: () => (open = false), refocus: () => trigger?.focus() }}
			>
				<div class="avatar-dd-head">
					<span class="avatar-dd-pic">{authorInitials(user.displayName)}</span>
					<div>
						<div class="avatar-dd-name">{user.displayName}</div>
						{#if !local}<div class="avatar-dd-mail">{user.email}</div>{/if}
					</div>
				</div>

				<div class="avatar-dd-sep"></div>
				<div class="avatar-dd-group">
					<a
						class="avatar-dd-item"
						role="menuitem"
						href={resolve('/account/[[section]]', {})}
						onclick={() => (open = false)}
					>
						<Icon name="gear" size={16} />
						<span class="lbl">{local ? 'App settings' : 'Account settings'}</span>
					</a>
					{#if app && !local}
						<a
							class="avatar-dd-item"
							role="menuitem"
							href={resolve('/account/[[section]]', { section: 'app' })}
							onclick={() => (open = false)}
						>
							<Icon name="gear" size={16} />
							<span class="lbl">App settings</span>
						</a>
					{/if}
					{#if user.isAdmin}
						<a
							class="avatar-dd-item"
							role="menuitem"
							href={resolve('/admin/[[section]]', {})}
							onclick={() => (open = false)}
						>
							<Icon name="shield" size={16} />
							<span class="lbl">Site admin</span>
							<span class="avatar-dd-tag">Admin</span>
						</a>
					{:else if user.isModerator}
						<a
							class="avatar-dd-item"
							role="menuitem"
							href={resolve('/admin/reports')}
							onclick={() => (open = false)}
						>
							<Icon name="shield" size={16} />
							<span class="lbl">Moderation</span>
						</a>
					{/if}
				</div>

				<div class="avatar-dd-sep"></div>
				<div class="avatar-dd-group">
					<a
						class="avatar-dd-item"
						role="menuitem"
						href={resolve('/docs/[topic]', { topic: 'shortcuts' })}
						onclick={() => (open = false)}
					>
						<Icon name="book" size={16} />
						<span class="lbl">Keyboard shortcuts</span>
					</a>
				</div>

				{#if app}
					<div class="avatar-dd-sep"></div>
					<div class="avatar-dd-group">
						{#each local ? [BACK_UP, CHANGE_PLACE, QUIT] : [CHANGE_PLACE, QUIT] as { command, label } (command)}
							<button
								class="avatar-dd-item"
								role="menuitem"
								type="button"
								onclick={() => {
									open = false;
									trigger?.focus();
									void app.run(command);
								}}
							>
								<Icon
									name={command === 'quit' ? 'close' : command === 'back-up' ? 'copy' : 'arrow-out'}
									size={16}
								/>
								<span class="lbl">{label}</span>
							</button>
						{/each}
					</div>
				{/if}

				{#if !local}
					<div class="avatar-dd-sep"></div>
					<div class="avatar-dd-group">
						<form method="POST" action={resolve('/logout')} onsubmit={signOutSubmit}>
							<input type="hidden" name="agreed-session" />
							<button class="avatar-dd-item danger" role="menuitem" type="submit">
								<Icon name="logout" size={16} />
								<span class="lbl">Sign out</span>
							</button>
						</form>
					</div>
				{/if}
			</div>
		{/if}
	</div>
{/if}

<style>
	/* The dropdown form wrapper should not break the item layout. */
	.avatar-dd-group form {
		display: contents;
	}
</style>
