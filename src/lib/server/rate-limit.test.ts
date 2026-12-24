import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, it, expect, beforeEach } from 'vitest';
import {
	addressKey,
	importLimit,
	rateLimit,
	refundSlidingRateLimit,
	resetRateLimits,
	slidingRateLimitKeys,
	slidingRateLimit,
	syncLimit,
	uploadLimit,
	writeLimit
} from './rate-limit';

beforeEach(() => resetRateLimits());

describe('addressKey', () => {
	it('is one key for a whole IPv6 /64, however the address is written', () => {
		const key = addressKey('2001:db8:1:2::1');
		expect(addressKey('2001:0DB8:1:2:ffff:abcd:12:34')).toBe(key);
		expect(addressKey('2001:db8:1:3::1')).not.toBe(key);
		expect(addressKey('2001:db8::1')).toBe(addressKey('2001:db8:0:0:5::'));
		expect(addressKey('fe80::1%eth0')).toBe(addressKey('fe80::2'));
	});

	it('keeps IPv4 addresses apart, also in their IPv6 form', () => {
		expect(addressKey('203.0.113.1')).toBe('203.0.113.1');
		expect(addressKey('::ffff:203.0.113.1')).not.toBe(addressKey('::ffff:203.0.113.2'));
		expect(addressKey('64:ff9b::203.0.113.1')).not.toBe(addressKey('64:ff9b::203.0.113.2'));
	});
});

describe('rateLimit', () => {
	it('allows up to the limit, then blocks within the window', () => {
		const key = 'login:a@example.com';
		expect(rateLimit(key, 3, 1000, 0).allowed).toBe(true);
		expect(rateLimit(key, 3, 1000, 0).allowed).toBe(true);
		const third = rateLimit(key, 3, 1000, 0);
		expect(third.allowed).toBe(true);
		expect(third.remaining).toBe(0);

		const blocked = rateLimit(key, 3, 1000, 100);
		expect(blocked.allowed).toBe(false);
		expect(blocked.retryAfterSeconds).toBe(1); // 900ms left, rounded up
	});

	it('resets once the window has elapsed', () => {
		const key = 'reset:b@example.com';
		rateLimit(key, 1, 1000, 0);
		expect(rateLimit(key, 1, 1000, 500).allowed).toBe(false);
		expect(rateLimit(key, 1, 1000, 1000).allowed).toBe(true);
	});

	it('tracks keys independently', () => {
		expect(rateLimit('a', 1, 1000, 0).allowed).toBe(true);
		expect(rateLimit('a', 1, 1000, 0).allowed).toBe(false);
		expect(rateLimit('b', 1, 1000, 0).allowed).toBe(true);
	});
});

describe('the memory a limit holds', () => {
	it('does not grow with the length of its keys', () => {
		setFlagsFromString('--expose-gc');
		const gc = runInNewContext('gc') as () => void;
		gc();
		const before = process.memoryUsage().heapUsed;
		for (let i = 0; i < 100; i++) {
			// Built at run time, so every key is a string of its own.
			rateLimit(`login:${Buffer.alloc(500_000, 'x').toString('latin1')}${i}`, 1, 1000, 0);
		}
		gc();
		expect(process.memoryUsage().heapUsed - before).toBeLessThan(10_000_000);
	});
});

describe('slidingRateLimit', () => {
	it('forgets a key whose only call was refunded', () => {
		slidingRateLimit('calls:solo', 2, 1000, 0);
		refundSlidingRateLimit('calls:solo', 0);
		expect(slidingRateLimitKeys()).toBe(0);
		expect(slidingRateLimit('calls:solo', 1, 1000, 10).allowed).toBe(true);
	});

	it('gives back a refunded call, and only that one', () => {
		const key = 'calls:refund';
		expect(slidingRateLimit(key, 2, 1000, 0).allowed).toBe(true);
		expect(slidingRateLimit(key, 2, 1000, 100).allowed).toBe(true);
		expect(slidingRateLimit(key, 2, 1000, 200).allowed).toBe(false);
		refundSlidingRateLimit(key, 100);
		// A stamp that was never let through changes nothing.
		refundSlidingRateLimit(key, 200);
		refundSlidingRateLimit('calls:other', 0);
		expect(slidingRateLimit(key, 2, 1000, 300).allowed).toBe(true);
		expect(slidingRateLimit(key, 2, 1000, 400).allowed).toBe(false);
		// The call at 0 still counts until it is a window old.
		expect(slidingRateLimit(key, 2, 1000, 999).allowed).toBe(false);
		expect(slidingRateLimit(key, 2, 1000, 1000).allowed).toBe(true);
	});

	it('allows up to the limit, then blocks until the oldest call is a window old', () => {
		const key = 'calls:a';
		expect(slidingRateLimit(key, 2, 1000, 0).allowed).toBe(true);
		const second = slidingRateLimit(key, 2, 1000, 400);
		expect(second).toMatchObject({ allowed: true, remaining: 0 });
		const blocked = slidingRateLimit(key, 2, 1000, 500);
		expect(blocked).toMatchObject({ allowed: false, retryAfterSeconds: 1 });
		expect(slidingRateLimit(key, 2, 1000, 999).allowed).toBe(false);
		expect(slidingRateLimit(key, 2, 1000, 1000).allowed).toBe(true);
		// The call at 400 still counts.
		expect(slidingRateLimit(key, 2, 1000, 1100).allowed).toBe(false);
		expect(slidingRateLimit(key, 2, 1000, 1400).allowed).toBe(true);
	});

	it('never lets more than the limit through in any stretch of the window, unlike a fixed one', () => {
		// The whole limit at the end of one minute and again at the start of the
		// next: a fixed window allows both bursts.
		const burst = (limiter: typeof rateLimit, at: number) =>
			Array.from({ length: 10 }, () => limiter('edge', 10, 1000, at)).filter(
				(result) => result.allowed
			).length;
		expect(burst(rateLimit, 0)).toBe(10);
		expect(burst(rateLimit, 990) + burst(rateLimit, 1010)).toBe(10);
		resetRateLimits();
		expect(burst(slidingRateLimit, 990)).toBe(10);
		expect(burst(slidingRateLimit, 1010)).toBe(0);
		expect(burst(slidingRateLimit, 1990)).toBe(10);
	});

	it('does not count a refused call, tracks keys apart, and is cleared with the rest', () => {
		expect(slidingRateLimit('a', 1, 1000, 0).allowed).toBe(true);
		for (let at = 100; at < 1000; at += 100) {
			expect(slidingRateLimit('a', 1, 1000, at).allowed).toBe(false);
		}
		expect(slidingRateLimit('a', 1, 1000, 1000).allowed).toBe(true);
		expect(slidingRateLimit('b', 1, 1000, 1000).allowed).toBe(true);
		resetRateLimits();
		expect(slidingRateLimit('a', 1, 1000, 1001).allowed).toBe(true);
	});

	it('does not hold a key shut when the clock is set back', () => {
		const HOUR = 3600 * 1000;
		const at = 10 * HOUR;
		expect(slidingRateLimit('back', 2, 60_000, at).allowed).toBe(true);
		expect(slidingRateLimit('back', 2, 60_000, at + 10).allowed).toBe(true);
		expect(slidingRateLimit('back', 2, 60_000, at + 20).allowed).toBe(false);
		// The clock steps back an hour: the calls stamped "later" are no guide.
		const stepped = slidingRateLimit('back', 2, 60_000, at - HOUR);
		expect(stepped.allowed).toBe(true);
		// And the limit holds from there as before.
		expect(slidingRateLimit('back', 2, 60_000, at - HOUR + 10).allowed).toBe(true);
		const refused = slidingRateLimit('back', 2, 60_000, at - HOUR + 20);
		expect(refused.allowed).toBe(false);
		expect(refused.retryAfterSeconds).toBeLessThanOrEqual(60);
	});
});

describe('write and upload budgets', () => {
	it('keeps the write and upload budgets in separate buckets per user', () => {
		// A user's uploads do not draw down their (much larger) write budget.
		expect(writeLimit('u1', 0).allowed).toBe(true);
		expect(uploadLimit('u1', 0).allowed).toBe(true);
		expect(writeLimit('u1', 0).remaining).toBeGreaterThan(uploadLimit('u1', 0).remaining);
	});

	it('limits one user without affecting another', () => {
		// Spend u1's upload budget; u2 is untouched.
		let last = uploadLimit('u1', 0);
		for (let i = 0; i < 200 && last.allowed; i++) last = uploadLimit('u1', 0);
		expect(last.allowed).toBe(false);
		expect(uploadLimit('u2', 0).allowed).toBe(true);
	});
});

describe('import budget', () => {
	it('refuses a user past the hourly import budget, and lets them in an hour later', () => {
		let last = importLimit('u1', 0);
		let allowed = 0;
		for (let i = 0; i < 200 && last.allowed; i++, last = importLimit('u1', 0)) allowed++;
		expect(allowed).toBe(60);
		expect(last.retryAfterSeconds).toBe(3600);
		expect(importLimit('u2', 0).allowed).toBe(true);
		expect(importLimit('u1', 3600 * 1000).allowed).toBe(true);
	});
});

describe('sync budget', () => {
	it('refuses a user past the per-minute changes budget, and lets them in a minute later', () => {
		let last = syncLimit('u1', 0);
		let allowed = 0;
		for (let i = 0; i < 300 && last.allowed; i++, last = syncLimit('u1', 0)) allowed++;
		expect(allowed).toBe(120);
		expect(last.retryAfterSeconds).toBe(60);
		expect(syncLimit('u2', 0).allowed).toBe(true);
		expect(syncLimit('u1', 60 * 1000).allowed).toBe(true);
	});
});
