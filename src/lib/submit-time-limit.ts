import type { ActionResult, SubmitFunction } from '$app/forms';

// A time limit for an enhanced form's request. Kit's fetch has none, so a
// stalled request can take the browser minutes to give up on, and kit does
// not call back for a request that is aborted. A submit function sets a limit
// with limitTime; when it passes, the request is aborted and the form's
// outermost result handler is called with TIMED_OUT, so a submit function
// that wraps another (savingKey, AssistantPreferences) settles too. An answer
// that comes after that is ignored.
const limits = new WeakMap<AbortController, number>();

export function limitTime(controller: AbortController, ms: number) {
	limits.set(controller, ms);
}

export const TIMED_OUT = {
	type: 'error',
	error: { message: 'The request timed out.', status: 408 }
} as const satisfies ActionResult;

export function timeLimited<
	Success extends Record<string, unknown> | undefined,
	Failure extends Record<string, unknown> | undefined
>(submit: SubmitFunction<Success, Failure>): SubmitFunction<Success, Failure> {
	type Callback = Exclude<Awaited<ReturnType<SubmitFunction<Success, Failure>>>, void>;
	return async (input) => {
		const callback = await submit(input);
		const ms = limits.get(input.controller);
		if (ms === undefined || !callback) return callback;
		let done = false;
		const finish: Callback = async (opts) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			await callback(opts);
		};
		const timer = setTimeout(() => {
			input.controller.abort();
			void finish({
				action: input.action,
				formData: input.formData,
				formElement: input.formElement,
				result: TIMED_OUT,
				update: async () => {}
			});
		}, ms);
		return finish;
	};
}
