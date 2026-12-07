import { startFakeProvider } from '../tests/integration/fake-oidc-provider.ts';

// The fake OpenID Connect provider the end-to-end suite signs in through,
// started by playwright.config.ts as a second web server: `node
// e2e/oidc-provider.ts <port>`. Its browser sign-in form takes any subject and
// email, so a spec chooses who it signs in as at the provider.

export const OIDC_E2E_CLIENT_ID = 'codex-e2e';
export const OIDC_E2E_CLIENT_SECRET = 'codex-e2e-secret';
export const OIDC_E2E_NAME = 'Test ID';

if (import.meta.filename === process.argv[1]) {
	const port = Number(process.argv[2]);
	if (!Number.isInteger(port) || port <= 0) throw new Error('usage: oidc-provider.ts <port>');
	const provider = await startFakeProvider({
		clientId: OIDC_E2E_CLIENT_ID,
		clientSecret: OIDC_E2E_CLIENT_SECRET,
		port
	});
	console.log(`fake OIDC provider at ${provider.issuer}`);
	const stop = () => void provider.close().then(() => process.exit(0));
	process.on('SIGTERM', stop);
	process.on('SIGINT', stop);
}
