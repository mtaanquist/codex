import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { configDefaults, defineConfig } from 'vitest/config';

// Files that assert how long something takes, or that time out under a
// loaded machine (pg_dump, a held lock). They run one at a time after the
// rest, so other files running alongside cannot slow them past their limits.
const serialFiles = [
	'tests/integration/backups.test.ts',
	'tests/integration/import-story.test.ts',
	'tests/integration/lock-order.test.ts',
	'tests/integration/marker-remap.test.ts',
	'tests/integration/markers.test.ts',
	'tests/integration/mcp-endpoint.test.ts',
	'tests/integration/oidc-link.test.ts',
	'src/lib/import-markdown.test.ts',
	'src/lib/server/import-ao3.test.ts',
	'src/lib/server/import-document.test.ts',
	'src/lib/server/import-odt.test.ts'
];

export default defineConfig({
	plugins: [
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true,
				// Svelte 5.62 calls these three deprecated; they work until Svelte 6.
				// shortcut: not migrated, move to attachments, class objects and
				// declaration tags before Svelte 6.
				warningFilter: ({ code }) =>
					!['action_deprecated', 'class_directive_deprecated', 'const_tag_deprecated'].includes(
						code
					)
			},
			adapter: adapter(),
			// The cross-site form check runs in hooks.server.ts instead, where the
			// OAuth token endpoint can be left out of it; '*' switches the built-in
			// one off. See src/lib/server/csrf.ts.
			csrf: { trustedOrigins: ['*'] },
			// Scripts only from this origin, plus the inline ones SvelteKit (and the
			// theme script in app.html) mark with a nonce. Styles are left open:
			// Svelte transitions insert inline style elements.
			csp: {
				mode: 'auto',
				directives: {
					'script-src': ['self'],
					'object-src': ['none'],
					'base-uri': ['self'],
					'frame-ancestors': ['none'],
					'frame-src': ['none'],
					'form-action': ['self']
				}
			}
		})
	],
	test: {
		// Unit tests live next to the code; integration tests (against a real
		// throwaway Postgres) live under tests/integration. End-to-end tests run
		// under Playwright (see playwright.config.ts) and are excluded here.
		// Test files run in parallel; each worker has its own test database (see
		// tests/integration/test-db.ts), so their truncates do not race. Capped so
		// a many-core machine stays inside Postgres's default 100 connections.
		environment: 'node',
		maxWorkers: 4,
		// For desktop/run-suite.js, whose database pauses for longer than the usual
		// ten seconds. Vitest does not hand --hookTimeout on to projects.
		hookTimeout: 60_000,
		projects: [
			{
				extends: true,
				test: {
					name: 'parallel',
					include: ['src/**/*.{test,spec}.ts', 'tests/integration/**/*.{test,spec}.ts'],
					exclude: [...configDefaults.exclude, ...serialFiles]
				}
			},
			{
				extends: true,
				test: {
					name: 'serial',
					include: serialFiles,
					fileParallelism: false,
					sequence: { groupOrder: 1 }
				}
			}
		]
	}
});
