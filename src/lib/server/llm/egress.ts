import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import type { Database } from '../auth.ts';
import { appSettings } from '../db/schema.ts';
import { sql } from 'drizzle-orm';
import { isLocalLibrary } from '../local-library.ts';
import { readSetting } from '../settings.ts';
import {
	EndpointReplyError,
	type HttpRequest,
	type HttpRequestInit,
	type HttpResponse
} from './providers/types.ts';

// The SSRF guard. Because the writer's key is held server-side, the app server
// (not the browser) makes the outbound completion call to whatever endpoint the
// writer configured. On a shared hosted instance that is a request-forgery
// vector into internal infrastructure, so every outbound call passes through
// here, after DNS resolution, with rebinding protection: validation runs in the
// connect-time lookup, so a name that re-resolves to a private address between
// check and connect is still refused.

export type EgressPolicyName = 'block-private' | 'allowlist' | 'open';

export type EgressPolicy = {
	policy: EgressPolicyName;
	allowlist: string[];
};

const EGRESS_KEY = 'llm-egress';

// Safe-for-hosted by default: refuse private, loopback, link-local, and
// unique-local addresses.
const DEFAULT_POLICY: EgressPolicy = { policy: 'block-private', allowlist: [] };

// Why the guard refused: a host missing from the allowlist, an address on a
// private or local network, a name that did not resolve, a scheme other than
// http or https, or an address that is not a unicast target or a URL at all.
export type EgressDenial = 'not-listed' | 'private' | 'unresolved' | 'scheme' | 'invalid';

export class EgressDeniedError extends Error {
	readonly reason: EgressDenial;

	constructor(message: string, reason: EgressDenial) {
		super(message);
		this.reason = reason;
		this.name = 'EgressDeniedError';
	}
}

// A refusal in words a writer can act on: the host, and what to ask the site
// admin to change in the admin AI panel. Only a host off the allowlist or on a
// private network is something the admin can allow; any other refusal, and a
// URL that is not one, keeps the guard's own message.
export function egressAdvice(
	err: EgressDeniedError,
	policy: EgressPolicy,
	endpoint: string
): string {
	let host: string;
	try {
		host = normaliseHost(new URL(endpoint).hostname);
	} catch {
		return err.message;
	}
	if (!host) return err.message;
	if (policy.policy === 'allowlist' && err.reason === 'not-listed') {
		return `Codex is not allowed to connect to ${host}. Ask your site admin to add ${host} to Allowed hosts in the admin panel, under AI.`;
	}
	if (policy.policy === 'block-private' && err.reason === 'private') {
		return `Codex is not allowed to connect to ${host}, because it is on a private or local network. Ask your site admin to allow it in the admin panel, under AI: either choose "Only allow the hosts listed below" and list ${host} together with every other service writers use, since nothing else can be reached then, or choose "Allow any address" if only people the admin trusts use this Codex.`;
	}
	return err.message;
}

// A transport whose refusals carry egressAdvice for the URL that was refused,
// so the Assistant and the voices tell the writer the same thing.
export function advisedHttpRequest(http: HttpRequest, policy: EgressPolicy): HttpRequest {
	return async (url, init) => {
		try {
			return await http(url, init);
		} catch (err) {
			if (err instanceof EgressDeniedError) {
				throw new EgressDeniedError(egressAdvice(err, policy, url), err.reason);
			}
			throw err;
		}
	};
}

// Whether an endpoint's host is on a private or local network (any resolved
// address not public). False when it cannot be resolved or is not a URL.
export async function endpointIsPrivate(endpoint: string): Promise<boolean> {
	let host: string;
	try {
		host = normaliseHost(new URL(endpoint).hostname);
	} catch {
		return false;
	}
	if (isIP(host)) return classifyAddress(host) !== 'public';
	return new Promise((resolve) => {
		dnsLookup(host, { all: true }, (err, addrs) => {
			if (err || !Array.isArray(addrs) || addrs.length === 0) return resolve(false);
			resolve(addrs.some((a) => classifyAddress(a.address) !== 'public'));
		});
	});
}

// How long the save-time check waits for a host lookup.
const LOOKUP_LIMIT_MS = 3000;

// Why the guard would refuse a base URL now, in words a writer can act on
// (see egressAdvice), or null. Checked when a connection is saved, so a
// refusal shows there rather than on its first request. A name that does not
// resolve is left to the guard at request time, which checks every request
// again anyway.
export async function endpointRefusal(db: Database, endpoint: string): Promise<string | null> {
	const policy = await egressPolicy(db);
	let host: string;
	try {
		host = normaliseHost(new URL(endpoint).hostname);
	} catch {
		return null;
	}
	if (policy.policy === 'open' || !host) return null;
	const addresses =
		policy.policy === 'allowlist' || isIP(host)
			? [host]
			: await new Promise<string[]>((resolve) => {
					// A slow lookup counts as none: the request-time guard decides then.
					const timer = setTimeout(() => resolve([]), LOOKUP_LIMIT_MS);
					dnsLookup(host, { all: true }, (err, addrs) => {
						clearTimeout(timer);
						resolve(err || !Array.isArray(addrs) ? [] : addrs.map((a) => a.address));
					});
				});
	const decision = decideEgress(host, addresses, policy);
	if (decision.allowed || decision.denial === 'unresolved') return null;
	return egressAdvice(new EgressDeniedError(decision.reason, decision.denial), policy, endpoint);
}

export type AddressClass =
	'public' | 'loopback' | 'private' | 'link-local' | 'unique-local' | 'invalid';

function classifyV4(ip: string): AddressClass {
	const octets = ip.split('.').map((d) => Number(d));
	if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
		return 'invalid';
	}
	const [a, b, c] = octets;
	if (a === 0) return 'loopback'; // 0.0.0.0/8 "this host"
	if (a === 127) return 'loopback'; // 127.0.0.0/8
	if (a === 10) return 'private'; // 10.0.0.0/8
	if (a === 172 && b >= 16 && b <= 31) return 'private'; // 172.16.0.0/12
	if (a === 192 && b === 168) return 'private'; // 192.168.0.0/16
	if (a === 100 && b >= 64 && b <= 127) return 'private'; // 100.64.0.0/10 (CGNAT)
	if (a === 192 && b === 0 && c === 0) return 'private'; // 192.0.0.0/24 protocol assignments
	if (a === 198 && (b === 18 || b === 19)) return 'private'; // 198.18.0.0/15 benchmarking
	// 192.0.2.0/24, 198.51.100.0/24 and 203.0.113.0/24 documentation
	if (a === 192 && b === 0 && c === 2) return 'invalid';
	if (a === 198 && b === 51 && c === 100) return 'invalid';
	if (a === 203 && b === 0 && c === 113) return 'invalid';
	if (a === 169 && b === 254) return 'link-local'; // 169.254.0.0/16
	if (a >= 224) return 'invalid'; // multicast/reserved/broadcast - not a unicast target
	return 'public';
}

// Expand an IPv6 string (already validated by isIP) to its 16 bytes, resolving
// '::' compression and any embedded IPv4 tail.
function expandV6(ip: string): number[] | null {
	let s = ip;
	const zone = s.indexOf('%');
	if (zone !== -1) s = s.slice(0, zone);
	// An embedded dotted-quad tail (::ffff:127.0.0.1) becomes two hextets.
	const lastColon = s.lastIndexOf(':');
	const tail = s.slice(lastColon + 1);
	if (tail.includes('.')) {
		const v4 = tail.split('.').map((d) => Number(d));
		if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
		const hex = `${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
		s = s.slice(0, lastColon + 1) + hex;
	}
	const halves = s.split('::');
	if (halves.length > 2) return null;
	const head = halves[0] ? halves[0].split(':') : [];
	const rear = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
	const missing = 8 - (head.length + rear.length);
	if (halves.length === 1 && head.length !== 8) return null;
	if (halves.length === 2 && missing < 0) return null;
	const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...rear];
	if (groups.length !== 8) return null;
	const bytes: number[] = [];
	for (const g of groups) {
		const v = parseInt(g || '0', 16);
		if (Number.isNaN(v) || v < 0 || v > 0xffff) return null;
		bytes.push((v >> 8) & 0xff, v & 0xff);
	}
	return bytes;
}

const v4At = (b: number[], i: number) => classifyV4(`${b[i]}.${b[i + 1]}.${b[i + 2]}.${b[i + 3]}`);
const zeros = (b: number[], from: number, to: number) => b.slice(from, to).every((x) => x === 0);

function classifyV6(ip: string): AddressClass {
	const b = expandV6(ip);
	if (!b) return 'invalid';
	if (b.every((x) => x === 0)) return 'loopback'; // :: unspecified
	if (zeros(b, 0, 15) && b[15] === 1) return 'loopback'; // ::1
	// Forms that carry an IPv4 address are classified by that address, so
	// ::ffff:127.0.0.1 or 64:ff9b::a9fe:a9fe cannot reach a private v4 target.
	if (zeros(b, 0, 10) && b[10] === 0xff && b[11] === 0xff) return v4At(b, 12); // ::ffff:0:0/96 mapped
	if (zeros(b, 0, 8) && b[8] === 0xff && b[9] === 0xff && zeros(b, 10, 12)) return v4At(b, 12); // ::ffff:0:0:0/96 translated
	if (zeros(b, 0, 12)) return v4At(b, 12); // ::a.b.c.d compatible (deprecated)
	if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
		if (zeros(b, 4, 12)) return v4At(b, 12); // 64:ff9b::/96 NAT64
		// 64:ff9b:1::/48 local-use NAT64: the embedded v4 can sit at several
		// offsets depending on the operator's prefix length, so refuse it outright.
		if (b[4] === 0x00 && b[5] === 0x01) return 'private';
	}
	if (b[0] === 0x20 && b[1] === 0x02) return v4At(b, 2); // 2002::/16 6to4
	if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return 'invalid'; // 2001::/32 Teredo
	if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return 'invalid'; // 2001:db8::/32 documentation
	if (b[0] === 0x01 && b[1] === 0x00 && zeros(b, 2, 8)) return 'invalid'; // 100::/64 discard
	if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return 'link-local'; // fe80::/10
	if ((b[0] & 0xfe) === 0xfc) return 'unique-local'; // fc00::/7
	if (b[0] === 0xff) return 'invalid'; // multicast - not a unicast target
	return 'public';
}

export function classifyAddress(ip: string): AddressClass {
	const kind = isIP(ip);
	if (kind === 4) return classifyV4(ip);
	if (kind === 6) return classifyV6(ip);
	return 'invalid';
}

export type EgressDecision =
	{ allowed: true } | { allowed: false; reason: string; denial: EgressDenial };

// The policy decision for a host and its resolved addresses. The request path
// re-runs this at connect time (via the lookup) to defeat rebinding; exposing
// it pure makes the decisions testable without a network.
export function decideEgress(
	host: string,
	addresses: string[],
	policy: EgressPolicy
): EgressDecision {
	if (policy.policy === 'open') return { allowed: true };
	if (policy.policy === 'allowlist') {
		return policy.allowlist.includes(normaliseHost(host))
			? { allowed: true }
			: {
					allowed: false,
					reason: `Host ${host} is not on the allowed list.`,
					denial: 'not-listed'
				};
	}
	// block-private: every resolved address must be public.
	if (addresses.length === 0) {
		return { allowed: false, reason: `Could not resolve ${host}.`, denial: 'unresolved' };
	}
	for (const address of addresses) {
		const cls = classifyAddress(address);
		if (cls !== 'public') {
			return {
				allowed: false,
				reason: `Blocked egress to a ${cls} address (${address}).`,
				denial: cls === 'invalid' ? 'invalid' : 'private'
			};
		}
	}
	return { allowed: true };
}

function normaliseHost(host: string): string {
	return host.replace(/^\[|\]$/g, '').toLowerCase();
}

export async function egressPolicy(db: Database): Promise<EgressPolicy> {
	// The private network is the writer's own there, and so is a model on it.
	if (isLocalLibrary()) return { policy: 'open', allowlist: [] };
	const stored = await readSetting<Partial<EgressPolicy>>(db, EGRESS_KEY);
	if (!stored) return DEFAULT_POLICY;
	const policy: EgressPolicyName =
		stored.policy === 'allowlist' || stored.policy === 'open' ? stored.policy : 'block-private';
	const allowlist = Array.isArray(stored.allowlist)
		? stored.allowlist.filter((h): h is string => typeof h === 'string')
		: [];
	return { policy, allowlist };
}

export type SaveEgressResult = { ok: true } | { ok: false; reason: string };

export async function saveEgressPolicy(
	db: Database,
	input: EgressPolicy
): Promise<SaveEgressResult> {
	if (input.policy !== 'block-private' && input.policy !== 'allowlist' && input.policy !== 'open') {
		return { ok: false, reason: 'Unknown egress policy.' };
	}
	const allowlist = Array.from(
		new Set(input.allowlist.map((h) => normaliseHost(h.trim())).filter((h) => h.length > 0))
	);
	if (input.policy === 'allowlist' && allowlist.length === 0) {
		return { ok: false, reason: 'Add at least one allowed host, or choose another policy.' };
	}
	await db
		.insert(appSettings)
		.values({ key: EGRESS_KEY, value: { policy: input.policy, allowlist } })
		.onConflictDoUpdate({
			target: appSettings.key,
			set: { value: { policy: input.policy, allowlist }, updatedAt: sql`clock_timestamp()` }
		});
	return { ok: true };
}

// A DNS lookup that validates every resolved address against the policy before
// the socket connects. Node calls this for hostnames; IP-literal hosts skip the
// lookup entirely, so doRequest checks those up front.
function guardedLookup(host: string, policy: EgressPolicy) {
	return (
		hostname: string,
		options: LookupOptions,
		callback: (
			err: NodeJS.ErrnoException | null,
			address: string | LookupAddress[],
			family?: number
		) => void
	): void => {
		dnsLookup(
			hostname,
			{ family: options?.family, hints: options?.hints, all: true },
			(err, addrs) => {
				if (err) return callback(err, '', 0);
				const list = addrs as LookupAddress[];
				const decision = decideEgress(
					host,
					list.map((a) => a.address),
					policy
				);
				if (!decision.allowed)
					return callback(new EgressDeniedError(decision.reason, decision.denial), '', 0);
				if (options?.all) return callback(null, list);
				callback(null, list[0].address, list[0].family);
			}
		);
	};
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream)
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	return Buffer.concat(chunks).toString('utf8');
}

// The most a reply may hold, as for saved audio: everything that reads one keeps
// it in memory, and only silence ends a reply that never stops.
export const MAX_REPLY_BYTES = 32 * 1024 * 1024;

async function* limited(body: AsyncIterable<Uint8Array>, maxBytes: number) {
	let size = 0;
	for await (const chunk of body) {
		size += chunk.length;
		if (size > maxBytes) throw new EndpointReplyError('The endpoint sent too long a reply.');
		yield chunk;
	}
}

// How long an endpoint may go silent, while connecting, before the first byte,
// or between chunks, before the request is dropped. Generous, because a local
// model can think for minutes before it answers a long prompt.
const EGRESS_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

export class EgressTimeoutError extends Error {
	constructor() {
		super('The model endpoint stopped responding.');
		this.name = 'EgressTimeoutError';
	}
}

function doRequest(
	url: string,
	init: HttpRequestInit,
	policy: EgressPolicy,
	idleTimeoutMs: number,
	maxBytes: number
): Promise<HttpResponse> {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return Promise.reject(new EgressDeniedError('The endpoint URL is not valid.', 'invalid'));
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		return Promise.reject(
			new EgressDeniedError('Only http and https endpoints are allowed.', 'scheme')
		);
	}
	const host = normaliseHost(parsed.hostname);

	if (policy.policy === 'allowlist' && !policy.allowlist.includes(host)) {
		return Promise.reject(
			new EgressDeniedError(`Host ${parsed.hostname} is not on the allowed list.`, 'not-listed')
		);
	}
	// An IP-literal host bypasses the lookup, so validate it directly here.
	if (policy.policy === 'block-private' && isIP(host)) {
		const decision = decideEgress(host, [host], policy);
		if (!decision.allowed) {
			return Promise.reject(new EgressDeniedError(decision.reason, decision.denial));
		}
	}
	const useLookup =
		policy.policy === 'block-private' && !isIP(host) ? guardedLookup(host, policy) : undefined;
	const send = parsed.protocol === 'https:' ? httpsRequest : httpRequest;

	return new Promise<HttpResponse>((resolve, reject) => {
		let response: IncomingMessage | null = null;
		const req = send(
			url,
			{
				method: init.method,
				headers: init.headers,
				signal: init.signal,
				...(useLookup ? { lookup: useLookup } : {})
			},
			(res: IncomingMessage) => {
				response = res;
				const headers: Record<string, string> = {};
				for (const [k, v] of Object.entries(res.headers)) {
					if (typeof v === 'string') headers[k] = v;
					else if (Array.isArray(v)) headers[k] = v.join(', ');
				}
				const raw = res as unknown as AsyncIterable<Uint8Array>;
				resolve({
					status: res.statusCode ?? 0,
					headers,
					body: limited(raw, maxBytes),
					text: () => collect(limited(raw, MAX_REPLY_BYTES))
				});
			}
		);
		req.on('error', reject);
		// Once the response has started, the error has to go to the body being
		// read, or the reader only sees a bare "aborted".
		req.setTimeout(idleTimeoutMs, () => (response ?? req).destroy(new EgressTimeoutError()));
		if (init.body) req.write(init.body);
		req.end();
	});
}

// The egress-guarded transport the gateway hands to a provider. Bound to one
// resolved policy; every call it makes is validated.
export function egressHttpRequest(
	policy: EgressPolicy,
	idleTimeoutMs: number = EGRESS_IDLE_TIMEOUT_MS,
	// The most a body read piece by piece may hold; one read as text always
	// stops at MAX_REPLY_BYTES.
	maxBytes: number = MAX_REPLY_BYTES
): HttpRequest {
	return (url, init) => doRequest(url, init, policy, idleTimeoutMs, maxBytes);
}
