<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { MIN_PASSWORD } from '#lib/password';
	import { refreshAll } from '$app/navigation';
	import { copyText } from '#lib/copy-text';
	import { flashActivity } from '#lib/activity.svelte';
	import { formatDate, formatDateTime } from '#lib/format';
	import ExportPanel from '#lib/components/ExportPanel.svelte';
	import FormStatus from '#lib/components/FormStatus.svelte';
	import { enhance } from '#lib/enhance';
	import { confirmSubmit } from '#lib/confirm.svelte';
	import { deleteAccountSubmit } from '#lib/sign-out';
	import { agreeToRelease } from '#lib/local-copies';
	import { applyAction, type SubmitFunction } from '$app/forms';
	import ReauthField from './ReauthField.svelte';
	import ReauthPanel from './ReauthPanel.svelte';
	import { reauthState } from './reauth.svelte';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// The deletion was refused: the device data the writer agreed to remove with
	// it stays theirs, so no later sign-out of this session removes it unasked.
	$effect(() => {
		const user = page.data.user;
		if (form?.scope === 'delete' && user) agreeToRelease(user.id, user.sessionId, false);
	});

	// Connecting answers with the provider's address rather than a redirect,
	// which the page policy's form-action 'self' would stop in some browsers.
	// Replace, so going back from the provider does not land on a page that
	// still says it is leaving.
	let oidcConnecting = $state(false);
	const oidcContinueTo = $derived(
		form?.scope === 'oidc' && 'continueTo' in form ? form.continueTo : null
	);
	$effect(() => {
		if (oidcContinueTo) window.location.replace(oidcContinueTo);
	});
	// On success the page leaves for the provider, so only the result is
	// applied; reloading the account data first would be wasted.
	const connectOidc: SubmitFunction = () => {
		oidcConnecting = true;
		return async ({ result, update }) => {
			if (result.type === 'success') return applyAction(result);
			oidcConnecting = false;
			await update();
		};
	};

	// The password the sensitive forms below ask for, or a fresh confirmation
	// with the outside provider in its place.
	const reauth = reauthState(() => data.reauth);

	// Adding a passkey is a browser ceremony, not a form post: fetch the
	// creation options, hand them to the authenticator, post the result back.
	let passkeyName = $state('');
	let passkeyPassword = $state('');
	let passkeyCode = $state('');
	let passkeyError = $state<string | null>(null);
	let passkeyAdded = $state(false);
	let passkeyBusy = $state(false);
	async function addPasskey() {
		passkeyBusy = true;
		passkeyError = null;
		passkeyAdded = false;
		try {
			// Adding a passkey re-checks the current password (or a fresh provider
			// confirmation), the same as removing one, so a borrowed session cannot
			// plant a durable credential.
			const optionsResponse = await fetch('/api/passkeys/register-options', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ password: passkeyPassword, code: passkeyCode })
			});
			if (!optionsResponse.ok) {
				throw new Error((await optionsResponse.json()).message ?? 'Could not start.');
			}
			// Spent by now: a retry after a closed prompt needs a new one.
			passkeyCode = '';
			const { startRegistration } = await import('@simplewebauthn/browser');
			const response = await startRegistration({ optionsJSON: await optionsResponse.json() });
			const verifyResponse = await fetch('/api/passkeys/register', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ response, name: passkeyName })
			});
			if (!verifyResponse.ok) {
				throw new Error((await verifyResponse.json()).message ?? 'Could not verify.');
			}
			passkeyName = '';
			passkeyPassword = '';
			passkeyAdded = true;
			await refreshAll();
		} catch (err) {
			// A dismissed browser prompt arrives as NotAllowedError; say it plainly.
			passkeyError =
				err instanceof Error && err.name === 'NotAllowedError'
					? 'The passkey prompt was closed before finishing.'
					: err instanceof Error
						? err.message
						: 'Something went wrong adding the passkey.';
		} finally {
			passkeyBusy = false;
		}
	}

	// The segmented setup code. Each box holds one digit; the joined value posts
	// as `code`. A fresh page load (after a failed confirm) starts empty.
	let otpDigits = $state(['', '', '', '', '', '']);
	let otpBoxes = $state<HTMLElement>();
	const otpCode = $derived(otpDigits.join(''));
	function otpInputs(): HTMLInputElement[] {
		return otpBoxes ? Array.from(otpBoxes.querySelectorAll('input')) : [];
	}
	function onOtpInput(i: number, event: Event) {
		const el = event.target as HTMLInputElement;
		const digit = el.value.replace(/\D/g, '').slice(-1);
		otpDigits[i] = digit;
		el.value = digit;
		if (digit && i < 5) otpInputs()[i + 1]?.focus();
	}
	function onOtpKey(i: number, event: KeyboardEvent) {
		if (event.key === 'Backspace' && !otpDigits[i] && i > 0) otpInputs()[i - 1]?.focus();
	}
	function onOtpPaste(event: ClipboardEvent) {
		const text = (event.clipboardData?.getData('text') ?? '').replace(/\D/g, '').slice(0, 6);
		if (!text) return;
		event.preventDefault();
		otpDigits = Array.from({ length: 6 }, (_, k) => text[k] ?? '');
		otpInputs().forEach((input, k) => (input.value = otpDigits[k]));
		otpInputs()[Math.min(text.length, 5)]?.focus();
	}

	const appKey = $derived(form?.scope === 'link-app' && 'key' in form ? form.key : null);

	async function copy(text: string) {
		if (await copyText(text)) flashActivity('done', 'Copied');
	}
	function downloadCodes(codes: string[]) {
		const blob = new Blob([codes.join('\n') + '\n'], { type: 'text/plain' });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = 'codex-recovery-codes.txt';
		a.click();
		URL.revokeObjectURL(url);
	}
</script>

<div class="admin-head">
	<p class="admin-eyebrow">Account</p>
	<h1 class="admin-title">{data.local ? 'Your data' : 'Security'}</h1>
	<p class="admin-lede">
		{data.local
			? 'A copy of everything you have written.'
			: 'Your email, password, and the devices currently signed in.'}
	</p>
</div>

{#if !data.local}
	<ReauthPanel {reauth} {form} section="security" />

	<div class="admin-block" id="security-email">
		<div class="settings-group">
			<header class="settings-group-header">
				<h2 class="settings-group-title">Email</h2>
				<p class="settings-group-subtitle">
					Your address is <strong>{data.email}</strong>. Changing it sends a confirmation link to
					the new address; your current address stays until you confirm.
				</p>
			</header>
			<form method="POST" action="?/changeEmail">
				<div class="field">
					<label for="new-email">New email</label>
					<input
						id="new-email"
						class="input"
						type="email"
						name="newEmail"
						required
						autocomplete="email"
					/>
				</div>
				<ReauthField {reauth} id="email-password" />
				<div class="settings-actions">
					{#if form?.scope === 'email' && form.message}
						<span class="field-hint" role="alert" style="color:var(--danger-ink);">
							{form.message}
						</span>
					{:else if form?.scope === 'email' && form.sent}
						<span class="field-hint" role="status" style="color:var(--status-final-ink);">
							Check your new inbox for a confirmation link.
						</span>
					{/if}
					<button type="submit" class="btn btn-primary" disabled={reauth.locked}>
						Change email
					</button>
				</div>
			</form>
		</div>
	</div>

	<div class="admin-block" id="security-password">
		<div class="settings-group">
			<header class="settings-group-header">
				<h2 class="settings-group-title">Password</h2>
				{#if !data.reauth.hasPassword}
					<p class="settings-group-subtitle">
						{#if data.reauth.provider}
							You sign in with {data.reauth.provider} and have no password here. Set one to also sign
							in with your email and a password.
						{:else}
							You have no password here.
						{/if}
					</p>
				{/if}
			</header>
			<form method="POST" action="?/changePassword">
				<ReauthField
					{reauth}
					id="current-password"
					name="currentPassword"
					label="Current password"
				/>
				<div class="field">
					<label for="new-password">New password</label>
					<input
						id="new-password"
						class="input"
						type="password"
						name="newPassword"
						required
						minlength={MIN_PASSWORD}
						aria-describedby="new-password-hint"
						autocomplete="new-password"
					/>
					<span class="field-hint" id="new-password-hint">
						At least {MIN_PASSWORD} characters.
					</span>
				</div>
				<div class="settings-actions">
					{#if form?.scope === 'password' && form.message}
						<span class="field-hint" role="alert" style="color:var(--danger-ink);">
							{form.message}
						</span>
					{:else if form?.scope === 'password' && form.saved}
						<span class="field-hint" role="status" style="color:var(--status-final-ink);">
							Password saved. Other devices were signed out.
						</span>
					{/if}
					<button type="submit" class="btn btn-primary" disabled={reauth.locked}>
						{data.reauth.hasPassword ? 'Update password' : 'Set password'}
					</button>
				</div>
			</form>
		</div>
	</div>

	{#snippet codeField()}
		<input
			type="text"
			name="code"
			placeholder="Code"
			autocomplete="one-time-code"
			aria-label="Authenticator or recovery code"
			title="The code from your authenticator app, or a recovery code"
			required
		/>
	{/snippet}

	<div class="admin-block" id="security-two-factor">
		<div class="admin-block-head">
			<h2 class="admin-block-title">Two-factor authentication</h2>
			<p class="admin-block-sub">
				{#if data.reauth.hasPassword}
					Add a one-time code from an authenticator app on top of your password.
				{:else}
					Add a one-time code from an authenticator app, asked for when you sign in with an emailed
					sign-in link.
				{/if}
				{#if data.reauth.provider}
					Signing in with {data.reauth.provider} or a passkey does not ask for the code.
				{/if}
				Codex uses standard TOTP, so any app works - Aegis, Ente Auth, 1Password, Google Authenticator.
			</p>
		</div>

		<div class="admin-card">
			<div class="tfa-status">
				<span class="tfa-ic">
					{#if data.twoFactor.status === 'on'}
						<svg
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="1.7"
							stroke-linecap="round"
							stroke-linejoin="round"
						>
							<path d="M12 2 4 5v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V5z" /><path d="m9 12 2 2 4-4" />
						</svg>
					{:else}
						<svg
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="1.7"
							stroke-linecap="round"
							stroke-linejoin="round"
						>
							<rect x="5" y="11" width="14" height="10" rx="2" /><path
								d="M8 11V7a4 4 0 0 1 8 0v4"
							/>
						</svg>
					{/if}
				</span>
				<div class="tfa-body">
					<div class="tfa-titlerow">
						<span class="tfa-title">Authenticator app</span>
						{#if data.twoFactor.status === 'on'}
							<span class="tfa-badge">On</span>
						{:else if data.twoFactor.status === 'pending'}
							<span class="tfa-badge">Setting up</span>
						{:else}
							<span class="tfa-badge">Off</span>
						{/if}
					</div>
					<p class="tfa-sub">
						{#if data.twoFactor.status === 'on'}
							{#if data.twoFactor.confirmedAt}Enabled {formatDate(
									data.twoFactor.confirmedAt,
									page.data.timeZone
								)} -
							{/if}you are asked for a code each time you sign in with {data.reauth.hasPassword
								? 'your password or'
								: ''} an emailed link. {data.twoFactor.recoveryRemaining} recovery codes remain.
						{:else if data.twoFactor.status === 'pending'}
							Scan the code, then enter a code to confirm.
						{:else if !data.twoFactor.available}
							Two-factor authentication is not set up on this site.
						{:else if data.reauth.hasPassword}
							Not enabled. Anyone with your password can sign in.
						{:else}
							Not enabled.
						{/if}
					</p>
				</div>
				<div class="tfa-status-action">
					{#if data.twoFactor.status === 'on'}
						<div class="tfa-on-actions">
							<form method="POST" action="?/regenerateRecovery" class="tfa-guard">
								<ReauthField {reauth} inline />
								{@render codeField()}
								<button type="submit" class="btn btn-secondary btn-sm" disabled={reauth.locked}>
									Recovery codes
								</button>
							</form>
							<form
								method="POST"
								action="?/disableTotp"
								class="tfa-guard"
								onsubmit={confirmSubmit({
									title: 'Turn off two-factor authentication?',
									body: 'Signing in will no longer ask for a code from your authenticator app.',
									confirmLabel: 'Turn off',
									danger: true
								})}
							>
								<ReauthField {reauth} inline acknowledge />
								{@render codeField()}
								<button type="submit" class="btn btn-ghost btn-sm danger" disabled={reauth.locked}>
									Turn off
								</button>
							</form>
						</div>
					{:else if data.twoFactor.status === 'pending'}
						<form method="POST" action="?/cancelTotp">
							<button type="submit" class="btn btn-ghost">Cancel</button>
						</form>
					{:else if data.twoFactor.available}
						<form method="POST" action="?/startTotp">
							<button type="submit" class="btn btn-primary">Set up</button>
						</form>
					{/if}
				</div>
			</div>

			{#if form?.scope === 'totp' && form.message}
				<p
					class="field-hint"
					role="alert"
					style="color:var(--danger-ink); margin-top:var(--space-2);"
				>
					{form.message}
				</p>
			{/if}

			{#if data.twoFactor.status === 'pending' && data.totpSetup}
				<div class="tfa-setup">
					<div class="tfa-step">
						<span class="tfa-step-n">1</span>
						<div class="tfa-step-main">
							<div class="tfa-step-title">Scan this with your authenticator app</div>
							<p class="tfa-step-sub">Or enter the key by hand if you cannot scan.</p>
							<div class="tfa-scan">
								<div class="qr">
									<img
										src={data.totpSetup.qr}
										alt="QR code for your authenticator app"
										style="width:100%;height:100%"
									/>
								</div>
								<div class="tfa-scan-alt">
									<div class="lbl">Setup key</div>
									<p class="hint">
										Account: <span class="mono">Codex ({data.email})</span>
									</p>
									<div class="copy-field">
										<input id="totp-secret" type="text" value={data.totpSetup.secret} readonly />
										<button type="button" onclick={() => copy(data.totpSetup?.secret ?? '')}>
											Copy
										</button>
									</div>
									<p class="hint" style="margin-top:9px;">
										Time-based, 6 digits, refreshes every 30s.
									</p>
								</div>
							</div>
						</div>
					</div>
					<div class="tfa-step">
						<span class="tfa-step-n">2</span>
						<div class="tfa-step-main">
							<div class="tfa-step-title">Enter the 6-digit code</div>
							<p class="tfa-step-sub">
								Type the current code shown in your app to confirm it's set up.
							</p>
							<form method="POST" action="?/confirmTotp" id="totp-confirm">
								<input type="hidden" name="code" value={otpCode} />
								<div class="otp-input" bind:this={otpBoxes} onpaste={onOtpPaste}>
									{#each otpDigits as digit, i (i)}
										{#if i === 3}<span class="otp-gap"></span>{/if}
										<input
											type="text"
											inputmode="numeric"
											maxlength="1"
											value={digit}
											aria-label={`Digit ${i + 1}`}
											oninput={(event) => onOtpInput(i, event)}
											onkeydown={(event) => onOtpKey(i, event)}
										/>
									{/each}
								</div>
								{#if reauth.needsPassword}
									<div style="margin-top:var(--space-3);">
										<ReauthField {reauth} id="totp-password" />
									</div>
								{/if}
							</form>
						</div>
					</div>
					<div class="settings-actions">
						<form method="POST" action="?/cancelTotp">
							<button type="submit" class="btn btn-ghost">Cancel</button>
						</form>
						<button
							type="submit"
							form="totp-confirm"
							class="btn btn-primary"
							disabled={reauth.locked}
						>
							Verify and turn on
						</button>
					</div>
				</div>
			{/if}

			{#if form?.scope === 'totp' && form.recoveryCodes}
				{@const codes = form.recoveryCodes}
				<div class="tfa-setup">
					<div class="tfa-step-title">Recovery codes</div>
					<p class="tfa-step-sub">
						Save these somewhere safe. Each one signs you in once if you lose your authenticator.
						They will not be shown in full again.
					</p>
					<div class="recovery-note">
						<svg
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="1.8"
							stroke-linecap="round"
							stroke-linejoin="round"
						>
							<path
								d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"
							/><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12" y2="17" />
						</svg>
						<span>Treat these like passwords. Anyone with one can get into your account.</span>
					</div>
					<div class="recovery-grid">
						{#each codes as code (code)}<code>{code}</code>{/each}
					</div>
					<div class="recovery-actions">
						<button
							type="button"
							class="btn btn-secondary btn-sm"
							onclick={() => copy(codes.join('\n'))}
						>
							Copy all
						</button>
						<button type="button" class="btn btn-ghost btn-sm" onclick={() => downloadCodes(codes)}>
							Download .txt
						</button>
					</div>
				</div>
			{/if}
		</div>
	</div>

	<div class="admin-block" id="security-passkeys">
		<div class="admin-block-head">
			<h2 class="admin-block-title">Passkeys</h2>
			<p class="admin-block-sub">
				Sign in with your device's screen lock or a security key instead of typing your password.
				You can add a passkey on each device you write from.
			</p>
		</div>
		<div class="admin-card">
			{#if !data.passkeysAvailable}
				<p class="tfa-sub">
					Passkeys need APP_SECRET set on the server. Ask whoever runs this site.
				</p>
			{:else}
				{#if data.passkeys.length > 0}
					<div class="attn-list">
						{#each data.passkeys as passkey (passkey.id)}
							<div class="user-row">
								<div class="user-row-identity">
									<p class="user-row-name">{passkey.name ?? 'Passkey'}</p>
									<p class="user-row-email">
										Added {formatDate(passkey.createdAt, page.data.timeZone)}{passkey.lastUsedAt
											? ` - last used ${formatDateTime(passkey.lastUsedAt, page.data.timeZone)}`
											: ''}
									</p>
								</div>
								<div class="user-row-actions">
									<form
										method="POST"
										action="?/removePasskey"
										class="tfa-guard"
										onsubmit={confirmSubmit({
											title: 'Remove this passkey?',
											body: 'Your other devices are signed out, and connected apps and personal access tokens stop working. You stay signed in here.',
											confirmLabel: 'Remove',
											danger: true
										})}
									>
										<input type="hidden" name="passkeyId" value={passkey.id} />
										<ReauthField {reauth} inline />
										<button type="submit" class="btn btn-ghost btn-sm" disabled={reauth.locked}>
											Remove
										</button>
									</form>
								</div>
							</div>
						{/each}
					</div>
				{/if}
				{#if form?.scope === 'passkeys' && form.message}
					<p class="field-hint" role="alert" style="color:var(--danger-ink);">{form.message}</p>
				{:else if form?.scope === 'passkeys' && 'removed' in form && form.removed}
					<p class="field-hint" role="status" style="color:var(--status-final-ink);">
						Passkey removed. Other devices were signed out, and connected apps and personal access
						tokens were revoked.
					</p>
				{/if}
				{#if passkeyError}
					<p class="field-hint" role="alert" style="color:var(--danger-ink);">{passkeyError}</p>
				{:else if passkeyAdded}
					<p class="field-hint" role="status" style="color:var(--status-final-ink);">
						Passkey added.
					</p>
				{/if}
				<div class="settings-actions start">
					<input
						class="input short"
						type="text"
						placeholder="Name this passkey, e.g. laptop"
						aria-label="Passkey name"
						bind:value={passkeyName}
					/>
					{#if reauth.needsPassword}
						<input
							class="input short"
							type="password"
							placeholder="Current password"
							autocomplete="current-password"
							aria-label="Current password"
							bind:value={passkeyPassword}
						/>
					{/if}
					{#if data.twoFactor.status === 'on'}
						<input
							class="input short"
							type="text"
							inputmode="numeric"
							autocomplete="one-time-code"
							placeholder="Authenticator code"
							aria-label="Authenticator code"
							bind:value={passkeyCode}
						/>
					{/if}
					<button
						type="button"
						class="btn btn-primary"
						disabled={passkeyBusy ||
							reauth.locked ||
							(reauth.needsPassword && !passkeyPassword) ||
							(data.twoFactor.status === 'on' && !passkeyCode)}
						onclick={addPasskey}
					>
						{passkeyBusy ? 'Waiting for your device...' : 'Add passkey'}
					</button>
				</div>
			{/if}
		</div>
	</div>

	{#if data.oidc.name !== null || data.oidc.identities.length > 0}
		<div class="admin-block" id="security-provider">
			<div class="admin-block-head">
				<h2 class="admin-block-title">Sign-in provider</h2>
				<p class="admin-block-sub">
					{#if data.oidc.name}
						{data.reauth.hasPassword
							? `Sign in with your ${data.oidc.name} account instead of typing your password.`
							: `Sign in with your ${data.oidc.name} account.`}
						Signing in with {data.oidc.name} does not ask for your authenticator code.
					{:else}
						This account is connected to a sign-in provider that this site no longer uses.
					{/if}
				</p>
			</div>
			<div class="admin-card">
				{#if data.oidc.identities.length > 0}
					<div class="attn-list">
						{#each data.oidc.identities as identity (identity.id)}
							<div class="user-row">
								<div class="user-row-identity">
									<p class="user-row-name">{identity.providerName}</p>
									<p class="user-row-email">
										{identity.email ? `${identity.email} - ` : ''}Connected {formatDate(
											identity.createdAt,
											page.data.timeZone
										)}{identity.lastUsedAt
											? ` - last used ${formatDateTime(identity.lastUsedAt, page.data.timeZone)}`
											: ''}
									</p>
								</div>
								<div class="user-row-actions">
									{#if reauth.stranded}
										<span class="field-hint">See the note at the top of this page.</span>
									{:else if identity.removal === 'ok'}
										<form
											method="POST"
											action="?/disconnectOidc"
											class="tfa-guard"
											onsubmit={confirmSubmit({
												title: `Disconnect ${identity.providerName}?`,
												body: 'Your other devices are signed out, and connected apps and personal access tokens stop working. You stay signed in here.',
												confirmLabel: 'Disconnect',
												danger: true
											})}
										>
											<input type="hidden" name="identityId" value={identity.id} />
											<ReauthField {reauth} inline />
											<button type="submit" class="btn btn-ghost btn-sm" disabled={reauth.locked}>
												Disconnect
											</button>
										</form>
									{:else if identity.removal === 'needs_password'}
										<span class="field-hint">Set a password above to disconnect this.</span>
									{:else}
										<span class="field-hint">
											Set a password or add a passkey to disconnect this.
										</span>
									{/if}
								</div>
							</div>
						{/each}
					</div>
				{/if}
				{#if oidcContinueTo}
					<p class="field-hint" role="status">
						Taking you to {data.oidc.name}. If nothing happens,
						<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- the provider's own address, outside this site -->
						<a href={oidcContinueTo} rel="noreferrer">continue</a>.
					</p>
				{:else}
					<FormStatus
						block
						error={form?.scope === 'oidc' && 'message' in form && form.message
							? form.message
							: data.oidc.notice && !data.oidc.notice.ok
								? data.oidc.notice.text
								: null}
						success={form?.scope === 'oidc' && 'disconnected' in form && form.disconnected
							? 'Disconnected. Other devices were signed out, and connected apps and personal access tokens were revoked.'
							: data.oidc.notice?.ok
								? data.oidc.notice.text
								: null}
					/>
				{/if}
				{#if data.oidc.canConnect}
					<form
						method="POST"
						action="?/connectOidc"
						use:enhance={connectOidc}
						class="settings-actions start"
					>
						{#if reauth.needsPassword}
							<input
								class="input short"
								type="password"
								name="password"
								placeholder="Current password"
								autocomplete="current-password"
								aria-label="Current password"
								required
							/>
						{/if}
						{#if data.oidc.needsCode}
							<input
								class="input short"
								type="text"
								name="code"
								inputmode="numeric"
								autocomplete="one-time-code"
								placeholder="Authenticator code"
								aria-label="Authenticator code"
								required
							/>
						{/if}
						<button
							type="submit"
							class="btn btn-primary"
							disabled={oidcConnecting || reauth.locked}
						>
							Connect {data.oidc.name}
						</button>
					</form>
				{/if}
			</div>
		</div>
	{/if}

	<div class="admin-block" id="security-sessions">
		<div class="admin-block-head">
			<h2 class="admin-block-title">Sessions</h2>
		</div>
		<div class="admin-card tight">
			<div class="attn-list">
				{#each data.sessions as session (session.id)}
					<div class="user-row">
						<div
							class="user-row-avatar"
							style="background:var(--bg-inset);color:var(--text-muted);"
						>
							<svg
								width="18"
								height="18"
								viewBox="0 0 20 20"
								fill="none"
								stroke="currentColor"
								stroke-width="1.5"
								stroke-linecap="round"
								stroke-linejoin="round"
							>
								<rect x="3" y="4" width="14" height="10" rx="1" /><line
									x1="6"
									y1="17"
									x2="14"
									y2="17"
								/><line x1="10" y1="14" x2="10" y2="17" />
							</svg>
						</div>
						<div class="user-row-identity">
							<p class="user-row-name">{session.userAgent ?? 'Unknown device'}</p>
							<p class="user-row-email">
								Last active {formatDateTime(session.lastSeenAt, page.data.timeZone)}
							</p>
						</div>
						<div class="user-row-actions">
							{#if session.current}
								<span class="pill pill-accent">Current</span>
							{:else}
								<form method="POST" action="?/revokeSession">
									<input type="hidden" name="sessionId" value={session.id} />
									<button type="submit" class="btn btn-ghost btn-sm">Revoke</button>
								</form>
							{/if}
						</div>
					</div>
				{/each}
			</div>
		</div>
		{#if data.sessions.length > 1}
			<div class="settings-actions">
				{#if form?.scope === 'sessions' && form.message}
					<span class="field-hint" role="alert" style="color:var(--danger-ink);">
						{form.message}
					</span>
				{:else if form?.scope === 'sessions' && form.saved}
					<span class="field-hint" role="status" style="color:var(--status-final-ink);">Done.</span>
				{/if}
				<form method="POST" action="?/revokeOthers" class="tfa-guard">
					<ReauthField {reauth} inline />
					<button type="submit" class="btn btn-danger" disabled={reauth.locked}>
						Sign out all other sessions
					</button>
				</form>
			</div>
		{/if}
	</div>

	<div class="admin-block" id="security-link-app">
		<div class="admin-block-head">
			<h2 class="admin-block-title">Link the desktop app</h2>
			<p class="admin-block-sub">
				Write in this account from the Codex app on your computer. Make a key here, and paste it in
				the app under "On a Codex server". <a href={resolve('/docs/[topic]', { topic: 'desktop' })}>
					More about the desktop app
				</a>
			</p>
		</div>
		<div class="admin-card">
			{#if appKey}
				<div class="field" role="status">
					<label for="app-key">Your key</label>
					<div class="copy-field">
						<input id="app-key" type="text" value={appKey} readonly />
						<button type="button" onclick={() => copy(appKey)}>Copy</button>
					</div>
					<span class="field-hint">
						It works once, in the next 15 minutes. Do not give it to anyone: it signs in as you.
					</span>
				</div>
			{/if}
			<form method="POST" action="?/linkApp" use:enhance>
				<ReauthField {reauth} id="link-app-password" />
				<div class="settings-actions">
					<FormStatus
						error={form?.scope === 'link-app' && 'message' in form ? form.message : null}
					/>
					<button type="submit" class="btn btn-secondary" disabled={reauth.locked}>
						{appKey ? 'Make a new key' : 'Make a key'}
					</button>
				</div>
			</form>
		</div>
	</div>
{/if}

<div class="admin-block" id="security-data">
	<div class="admin-block-head">
		<h2 class="admin-block-title">Your data</h2>
		<p class="admin-block-sub">
			Download everything you have written - every universe, story, scene, and worldbuilding entry,
			with relationships, story notes, review feedback, and your images - as a folder of markdown
			files.
		</p>
	</div>
	<div class="admin-card">
		<ExportPanel
			scope="account"
			formats={[{ format: 'zip', label: 'everything (.zip)' }]}
			exports={data.exports}
			assetsConfigured={data.assetsConfigured}
		/>
	</div>
</div>

{#if !data.local}
	<div class="admin-block" id="security-move">
		<div class="admin-block-head">
			<h2 class="admin-block-title">Move to the desktop app</h2>
			<p class="admin-block-sub">
				A library file holds all your writing, worldbuilding, notes, History, and images. In the
				Codex desktop app, choose "Open a library file" to go on writing there, without this site.
				Published pages, how you sign in, and the keys of your connections are not in it. Nothing
				here is changed or deleted. <a href={resolve('/docs/[topic]', { topic: 'desktop' })}>
					More about the desktop app
				</a>
			</p>
		</div>
		<div class="admin-card">
			<ExportPanel
				scope="library"
				formats={[{ format: 'zip', label: 'a library file' }]}
				exports={data.libraryFiles}
				assetsConfigured={data.assetsConfigured}
			/>
		</div>
	</div>
{/if}

{#if !data.local}
	<div class="admin-block" id="security-delete">
		<div class="settings-group danger-group">
			<header class="settings-group-header">
				<h2 class="settings-group-title">Delete account</h2>
				<p class="settings-group-subtitle">
					This deletes your account and everything you have written. Your public pages come down
					straight away, and after {data.graceDays} days everything is removed for good. We email you
					a link to cancel if you change your mind. Download your work above first if you want a copy.
				</p>
			</header>
			<form
				method="POST"
				action="?/deleteAccount"
				onsubmit={deleteAccountSubmit({
					title: 'Delete your account?',
					body: `Your public pages come down straight away, and you are signed out. After ${data.graceDays} days everything you have written is removed for good.`,
					confirmLabel: 'Delete my account',
					danger: true
				})}
			>
				<input type="hidden" name="agreed-session" />
				<ReauthField
					{reauth}
					id="delete-password"
					label="Confirm your password to continue"
					acknowledge
				/>
				<div class="settings-actions">
					{#if form?.scope === 'delete' && form.message}
						<span class="field-hint" role="alert" style="color:var(--danger-ink);">
							{form.message}
						</span>
					{/if}
					<button type="submit" class="btn btn-danger" disabled={reauth.locked}>
						Delete my account
					</button>
				</div>
			</form>
		</div>
	</div>
{/if}
