import { describe, it, expect } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
	classifyAddress,
	decideEgress,
	advisedHttpRequest,
	egressAdvice,
	endpointIsPrivate,
	egressHttpRequest,
	MAX_REPLY_BYTES,
	EgressDeniedError,
	EgressTimeoutError,
	type AddressClass,
	type EgressPolicy
} from './egress';
import { EndpointReplyError } from './providers/types';

describe('classifyAddress', () => {
	const cases: [string, AddressClass][] = [
		['127.0.0.1', 'loopback'],
		['0.0.0.0', 'loopback'],
		['10.1.2.3', 'private'],
		['172.16.5.4', 'private'],
		['172.31.255.255', 'private'],
		['172.32.0.1', 'public'],
		['192.168.0.1', 'private'],
		['100.64.0.1', 'private'],
		['192.0.0.8', 'private'],
		['192.0.1.1', 'public'],
		['198.17.255.255', 'public'],
		['198.18.0.1', 'private'],
		['198.19.255.255', 'private'],
		['198.20.0.1', 'public'],
		['192.0.2.1', 'invalid'],
		['198.51.100.7', 'invalid'],
		['203.0.113.9', 'invalid'],
		['169.254.10.20', 'link-local'],
		['224.0.0.1', 'invalid'],
		['8.8.8.8', 'public'],
		['1.1.1.1', 'public'],
		['::1', 'loopback'],
		['::', 'loopback'],
		['fe80::1', 'link-local'],
		['fc00::1', 'unique-local'],
		['fd12:3456:789a::1', 'unique-local'],
		['ff02::1', 'invalid'],
		['2606:4700:4700::1111', 'public'],
		['::ffff:127.0.0.1', 'loopback'],
		['::ffff:8.8.8.8', 'public'],
		// NAT64 well-known prefix (64:ff9b::/96) carries the v4 target.
		['64:ff9b::a9fe:a9fe', 'link-local'],
		['64:ff9b::10.0.0.1', 'private'],
		['64:ff9b::7f00:1', 'loopback'],
		['64:ff9b::808:808', 'public'],
		// Local-use NAT64 (64:ff9b:1::/48): the v4 position varies, so blocked.
		['64:ff9b:1::a9fe:a9fe', 'private'],
		['64:ff9b:1:ffff::808:808', 'private'],
		// 6to4 (2002::/16) carries the v4 in bytes 2-5.
		['2002:a9fe:a9fe::1', 'link-local'],
		['2002:c0a8:101::', 'private'],
		['2002:808:808::1', 'public'],
		// IPv4-compatible (::a.b.c.d, deprecated) and IPv4-translated (::ffff:0:a.b.c.d).
		['::169.254.169.254', 'link-local'],
		['::10.1.2.3', 'private'],
		['::8.8.8.8', 'public'],
		['::ffff:0:a9fe:a9fe', 'link-local'],
		// Other reserved ranges are not unicast targets.
		['2001::a9fe:a9fe', 'invalid'], // Teredo 2001::/32
		['2001:db8::1', 'invalid'], // documentation
		['100::1', 'invalid'], // discard-only 100::/64
		['not-an-ip', 'invalid'],
		['999.1.1.1', 'invalid']
	];
	for (const [ip, expected] of cases) {
		it(`${ip} -> ${expected}`, () => {
			expect(classifyAddress(ip)).toBe(expected);
		});
	}
});

describe('decideEgress', () => {
	const block: EgressPolicy = { policy: 'block-private', allowlist: [] };

	it('block-private allows a public address', () => {
		expect(decideEgress('api.example.com', ['8.8.8.8'], block).allowed).toBe(true);
	});

	it('block-private refuses when any resolved address is private (rebinding)', () => {
		expect(decideEgress('rebind.example.com', ['8.8.8.8', '10.0.0.5'], block).allowed).toBe(false);
	});

	it('block-private refuses a host that resolved to nothing', () => {
		expect(decideEgress('nowhere.example.com', [], block).allowed).toBe(false);
	});

	it('open allows anything, even loopback', () => {
		const open: EgressPolicy = { policy: 'open', allowlist: [] };
		expect(decideEgress('localhost', ['127.0.0.1'], open).allowed).toBe(true);
	});

	it('allowlist gates on host membership, not the address', () => {
		const policy: EgressPolicy = { policy: 'allowlist', allowlist: ['ollama.internal'] };
		expect(decideEgress('ollama.internal', ['10.0.0.9'], policy).allowed).toBe(true);
		expect(decideEgress('evil.example.com', ['8.8.8.8'], policy).allowed).toBe(false);
	});
});

describe('egressHttpRequest', () => {
	it('refuses a loopback IP-literal endpoint before connecting', async () => {
		const http = egressHttpRequest({ policy: 'block-private', allowlist: [] });
		await expect(
			http('http://127.0.0.1:9/v1/chat/completions', { method: 'POST', headers: {}, body: '{}' })
		).rejects.toBeInstanceOf(EgressDeniedError);
	});

	it('refuses a NAT64 literal that embeds the metadata address', async () => {
		const http = egressHttpRequest({ policy: 'block-private', allowlist: [] });
		await expect(
			http('http://[64:ff9b::a9fe:a9fe]/v1/models', { method: 'GET', headers: {} })
		).rejects.toBeInstanceOf(EgressDeniedError);
	});

	it('refuses a non-http scheme under any policy', async () => {
		const http = egressHttpRequest({ policy: 'open', allowlist: [] });
		await expect(http('file:///etc/passwd', { method: 'GET', headers: {} })).rejects.toBeInstanceOf(
			EgressDeniedError
		);
	});

	it('refuses localhost by name under block-private (rebinding guard at lookup)', async () => {
		const http = egressHttpRequest({ policy: 'block-private', allowlist: [] });
		await expect(
			http('http://localhost:9/v1/chat/completions', { method: 'POST', headers: {}, body: '{}' })
		).rejects.toBeInstanceOf(EgressDeniedError);
	});

	it('refuses a host that is not on the allowlist', async () => {
		const http = egressHttpRequest({ policy: 'allowlist', allowlist: ['ollama.internal'] });
		await expect(
			http('http://example.com/v1/chat/completions', { method: 'POST', headers: {}, body: '{}' })
		).rejects.toBeInstanceOf(EgressDeniedError);
	});

	it('drops an endpoint that accepts the connection and never answers', async () => {
		const server = createServer(() => {});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const { port } = server.address() as AddressInfo;
		try {
			const http = egressHttpRequest({ policy: 'open', allowlist: [] }, 100);
			await expect(
				http(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: {} })
			).rejects.toBeInstanceOf(EgressTimeoutError);
		} finally {
			server.closeAllConnections();
			server.close();
		}
	});

	it('stops reading a reply past the size limit, buffered or streamed', async () => {
		const piece = Buffer.alloc(1024 * 1024, 'a');
		let closed = 0;
		const server = createServer((_req, res) => {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.on('close', () => (closed += 1));
			const send = () => {
				while (!res.destroyed && res.write(piece));
				if (!res.destroyed) res.once('drain', send);
			};
			send();
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const { port } = server.address() as AddressInfo;
		try {
			const http = egressHttpRequest({ policy: 'open', allowlist: [] });
			const get = () => http(`http://127.0.0.1:${port}/`, { method: 'GET', headers: {} });
			await expect((await get()).text()).rejects.toBeInstanceOf(EndpointReplyError);
			let read = 0;
			await expect(
				(async () => {
					for await (const chunk of (await get()).body) read += chunk.length;
				})()
			).rejects.toBeInstanceOf(EndpointReplyError);
			expect(read).toBeLessThanOrEqual(MAX_REPLY_BYTES);
			await expect.poll(() => closed).toBe(2);

			// Audio may run longer, but an answer read as text never does.
			const audio = egressHttpRequest({ policy: 'open', allowlist: [] }, 5000, Infinity);
			const url = `http://127.0.0.1:${port}/`;
			await expect(
				(await audio(url, { method: 'GET', headers: {} })).text()
			).rejects.toBeInstanceOf(EndpointReplyError);
			read = 0;
			for await (const chunk of (await audio(url, { method: 'GET', headers: {} })).body) {
				read += chunk.length;
				if (read > MAX_REPLY_BYTES) break;
			}
			expect(read).toBeGreaterThan(MAX_REPLY_BYTES);
		} finally {
			server.closeAllConnections();
			server.close();
		}
	});

	it('drops a response body that stalls part way', async () => {
		const server = createServer((_req, res) => {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.write('data: {}\n\n');
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const { port } = server.address() as AddressInfo;
		try {
			const http = egressHttpRequest({ policy: 'open', allowlist: [] }, 100);
			const response = await http(`http://127.0.0.1:${port}/`, { method: 'GET', headers: {} });
			await expect(response.text()).rejects.toBeInstanceOf(EgressTimeoutError);
		} finally {
			server.closeAllConnections();
			server.close();
		}
	});
});

describe('egressAdvice', () => {
	const denied = new EgressDeniedError(
		'Blocked egress to a loopback address (127.0.0.1).',
		'private'
	);
	const notListed = new EgressDeniedError('Host ::1 is not on the allowed list.', 'not-listed');

	it('names the host and the admin setting to change under each policy', () => {
		expect(
			egressAdvice(denied, { policy: 'block-private', allowlist: [] }, 'http://kokoro.lan:8880/v1')
		).toBe(
			'Codex is not allowed to connect to kokoro.lan, because it is on a private or local network. Ask your site admin to allow it in the admin panel, under AI: either choose "Only allow the hosts listed below" and list kokoro.lan together with every other service writers use, since nothing else can be reached then, or choose "Allow any address" if only people the admin trusts use this Codex.'
		);
		expect(
			egressAdvice(notListed, { policy: 'allowlist', allowlist: ['x'] }, 'http://[::1]:8880')
		).toBe(
			'Codex is not allowed to connect to ::1. Ask your site admin to add ::1 to Allowed hosts in the admin panel, under AI.'
		);
	});

	it("keeps the guard's message for an address that is not a URL", () => {
		expect(egressAdvice(denied, { policy: 'block-private', allowlist: [] }, 'not a url')).toBe(
			denied.message
		);
	});
});

describe('advice only for a refusal the admin can allow', () => {
	const block: EgressPolicy = { policy: 'block-private', allowlist: [] };

	it("keeps the guard's message for a host that does not resolve", async () => {
		const http = advisedHttpRequest(egressHttpRequest(block), block);
		const err = await http('http://nowhere.invalid/v1', { method: 'GET', headers: {} }).catch(
			(e: unknown) => e
		);
		// A name the resolver cannot find fails in the lookup itself; one that
		// resolves to nothing is refused by the policy. Neither is a private host.
		expect((err as Error).message).not.toMatch(/private or local network/);
		const denied = new EgressDeniedError('Could not resolve nowhere.invalid.', 'unresolved');
		expect(egressAdvice(denied, block, 'http://nowhere.invalid/v1')).toBe(denied.message);
	});

	it("keeps the guard's message for a scheme other than http or https", async () => {
		const listed: EgressPolicy = { policy: 'allowlist', allowlist: ['api.example.com'] };
		for (const policy of [listed, block]) {
			const http = advisedHttpRequest(egressHttpRequest(policy), policy);
			const err = await http('ftp://api.example.com/v1', { method: 'GET', headers: {} }).catch(
				(e: unknown) => e
			);
			expect(err).toBeInstanceOf(EgressDeniedError);
			expect((err as EgressDeniedError).reason).toBe('scheme');
			expect((err as Error).message).toBe('Only http and https endpoints are allowed.');
		}
	});

	it('names the reason in each policy decision', () => {
		expect(decideEgress('nowhere.example.com', [], block)).toMatchObject({ denial: 'unresolved' });
		expect(decideEgress('lan', ['10.0.0.5'], block)).toMatchObject({ denial: 'private' });
		expect(decideEgress('mc', ['224.0.0.1'], block)).toMatchObject({ denial: 'invalid' });
		expect(
			decideEgress('evil.example.com', ['8.8.8.8'], { policy: 'allowlist', allowlist: ['x'] })
		).toMatchObject({ denial: 'not-listed' });
	});
});

describe('advisedHttpRequest', () => {
	const policy: EgressPolicy = { policy: 'allowlist', allowlist: ['api.example.com'] };

	it('rewords a refusal with the advice for the refused host', async () => {
		const http = advisedHttpRequest(egressHttpRequest(policy), policy);
		const err = await http('http://models.lan:8080/v1/models', {
			method: 'GET',
			headers: {}
		}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(EgressDeniedError);
		expect((err as Error).message).toBe(
			'Codex is not allowed to connect to models.lan. Ask your site admin to add models.lan to Allowed hosts in the admin panel, under AI.'
		);
	});

	it('passes any other failure through unchanged', async () => {
		const failure = new Error('socket hang up');
		const http = advisedHttpRequest(() => Promise.reject(failure), policy);
		await expect(http('https://api.example.com/v1', { method: 'GET', headers: {} })).rejects.toBe(
			failure
		);
	});
});

describe('endpointIsPrivate', () => {
	it('tells a server on a private or local network from a public one', async () => {
		expect(await endpointIsPrivate('http://127.0.0.1:8880/v1')).toBe(true);
		expect(await endpointIsPrivate('http://192.168.1.20/v1')).toBe(true);
		expect(await endpointIsPrivate('http://localhost:8880')).toBe(true);
		expect(await endpointIsPrivate('https://8.8.8.8/v1')).toBe(false);
		expect(await endpointIsPrivate('not a url')).toBe(false);
	});
});
