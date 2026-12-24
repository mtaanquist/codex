import { describe, it, expect, vi, beforeEach } from 'vitest';

type Callback = (opts: Record<string, unknown>) => Promise<void>;
let registered: ((input: unknown) => Promise<Callback>) | undefined;

vi.mock('$app/forms', () => ({
	enhance: (_form: unknown, submit: (input: unknown) => Promise<Callback>) => {
		registered = submit;
		return { destroy() {} };
	}
}));

const { enhance } = await import('./enhance');
const { activity } = await import('./activity.svelte');

async function submitWith(
	submit?: Parameters<typeof enhance>[1],
	result: object = { type: 'success' }
) {
	enhance({} as HTMLFormElement, submit);
	const update = vi.fn(async () => {});
	const callback = await registered!({});
	await callback({ result, update });
	return update;
}

describe('enhance', () => {
	beforeEach(() => {
		registered = undefined;
	});

	it('keeps a plain form on the current page', async () => {
		const update = await submitWith();
		expect(update).toHaveBeenCalledWith({ navigate: false });
	});

	it('keeps a callback form on the page and passes its options through', async () => {
		const update = await submitWith(() => async ({ update }) => {
			await update({ reset: false });
		});
		expect(update).toHaveBeenCalledWith({ navigate: false, reset: false });
	});

	it('lets a form opt back into navigating', async () => {
		const update = await submitWith(() => async ({ update }) => {
			await update({ navigate: true });
		});
		expect(update).toHaveBeenCalledWith({ navigate: true });
	});

	it('keeps the page and says so when the request failed', async () => {
		const failed = { type: 'error', error: { status: 500, message: 'Internal Error' } };
		expect(await submitWith(undefined, failed)).not.toHaveBeenCalled();
		expect(activity.items.at(-1)).toMatchObject({ state: 'failed' });

		const refused = { type: 'error', error: { status: 404, message: 'No such story' } };
		expect(
			await submitWith(
				() =>
					async ({ update }) =>
						update(),
				refused
			)
		).not.toHaveBeenCalled();
		expect(activity.items.at(-1)).toMatchObject({ detail: 'No such story' });
	});

	it('runs the default when the submit function returns nothing', async () => {
		const update = await submitWith(() => {});
		expect(update).toHaveBeenCalledWith({ navigate: false });
	});
});
