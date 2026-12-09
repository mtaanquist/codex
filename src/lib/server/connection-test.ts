import {
	s3SecretCarriesOver,
	SMTP_DEFAULT_FROM,
	smtpPasswordCarriesOver,
	type SaveS3Input,
	type SmtpConfig
} from './settings.ts';

// What an admin "Test connection" or "Send test email" press tries: the values
// in the form, saved or not. A blank secret falls back to the current one only
// while the fields it was saved with are unchanged, so a stored secret is never
// sent to, or signed for, a host or account the admin has just typed in. Save
// keeps a stored secret by the same rule (settings.ts).

export type S3TestConnection = {
	endpoint: string | undefined;
	region: string;
	bucket: string;
	prefix: string;
	accessKeyId: string;
	secretAccessKey: string;
};

export function s3TestConnection(
	input: SaveS3Input,
	current: { endpoint?: string; accessKeyId: string; secretAccessKey: string } | null,
	defaultPrefix: string
): { ok: true; connection: S3TestConnection } | { ok: false; reason: string } {
	const bucket = input.bucket.trim();
	const accessKeyId = input.accessKeyId.trim();
	const endpoint = input.endpoint.trim();
	if (!bucket) return { ok: false, reason: 'Enter the bucket name.' };
	if (!accessKeyId) return { ok: false, reason: 'Enter the access key id.' };
	const reuse = current !== null && s3SecretCarriesOver(current, input);
	const secretAccessKey = input.secretAccessKey || (reuse ? current.secretAccessKey : '');
	if (!secretAccessKey) return { ok: false, reason: 'Enter the secret access key.' };
	return {
		ok: true,
		connection: {
			endpoint: endpoint || undefined,
			region: input.region.trim() || 'auto',
			bucket,
			prefix: (input.prefix.trim() || defaultPrefix).replace(/\/+$/, ''),
			accessKeyId,
			secretAccessKey
		}
	};
}

export type SmtpInput = Omit<SmtpConfig, 'password'> & { password: string };

export function smtpTestConfig(
	input: SmtpInput,
	current: SmtpConfig | null
): { ok: true; config: SmtpConfig } | { ok: false; reason: string } {
	const host = input.host.trim();
	const user = input.user.trim();
	if (!host) return { ok: false, reason: 'Enter the SMTP host.' };
	if (!Number.isFinite(input.port) || input.port <= 0) {
		return { ok: false, reason: 'Enter a valid port.' };
	}
	const reuse = current !== null && smtpPasswordCarriesOver(current, input);
	if (user && !input.password && !reuse) return { ok: false, reason: 'Enter the password.' };
	const password = input.password || (reuse ? current.password : '');
	return {
		ok: true,
		config: {
			host,
			port: input.port,
			secure: input.secure,
			user,
			password,
			from: input.from.trim() || SMTP_DEFAULT_FROM
		}
	};
}
