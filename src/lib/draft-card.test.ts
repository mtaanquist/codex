import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./activity.svelte', () => ({ pollPause: vi.fn(async () => {}) }));
const { draftCost, readSurely } = await import('./draft-card');

afterEach(() => vi.unstubAllGlobals());

const answer = (body: unknown) =>
	new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

describe('draftCost', () => {
	it('gives the estimate of the latest count only, and only for the same form', async () => {
		const replies: ((response: Response) => void)[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(() => new Promise<Response>((resolve) => replies.push(resolve)))
		);
		const cost = draftCost<{ usd: number }>('/api/x');
		const older = cost.count({ brief: 'a' }, () => true);
		const newer = cost.count({ brief: 'b' }, () => true);
		replies[1](answer({ usd: 2 }));
		replies[0](answer({ usd: 1 }));
		expect(await older).toEqual({ estimate: null, error: '' });
		expect(await newer).toEqual({ estimate: { usd: 2 }, error: '' });

		const dropped = cost.count({ brief: 'c' }, () => true);
		cost.drop();
		replies[2](answer({ usd: 3 }));
		expect((await dropped).estimate).toBeNull();

		const changed = cost.count({ brief: 'd' }, () => false);
		replies[3](answer({ usd: 4 }));
		expect((await changed).estimate).toBeNull();
	});

	it('says why a count failed', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => Promise.reject(new Error('offline')))
		);
		expect(await draftCost('/api/x').count({}, () => true)).toEqual({
			estimate: null,
			error: 'Something went wrong reaching the Assistant.'
		});
	});
});

describe('readSurely', () => {
	it('tries again while unread, and gives null once the card is gone', async () => {
		const seen: boolean[] = [];
		const read = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(null);
		expect(
			await readSurely(
				read,
				() => true,
				(value) => seen.push(value)
			)
		).toBeNull();
		expect(read).toHaveBeenCalledTimes(2);
		expect(seen).toEqual([true, false]);

		let alive = true;
		const gone = vi.fn(async () => {
			alive = false;
			return { id: 'x' };
		});
		expect(
			await readSurely(
				gone,
				() => alive,
				() => {}
			)
		).toBeNull();
	});
});
