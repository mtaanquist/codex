import { EgressDeniedError } from '../llm/egress.ts';
import type { HttpRequestInit, HttpResponse } from '../llm/providers/types.ts';
import { SpeechProviderError, type HttpRequest } from './types.ts';

// Transport helpers shared by the speech adapters.

function passesThrough(err: unknown): boolean {
	// A refused destination and a cancelled request are not the service's
	// fault; the caller handles them as it does for the Assistant.
	return (
		err instanceof EgressDeniedError ||
		err instanceof SpeechProviderError ||
		(err instanceof Error && err.name === 'AbortError')
	);
}

// After an abort Node reports the cut connection as a plain reset, which
// would read as the service failing. Report it as the abort it was, so a
// writer's stop is never taken for a fault worth retrying.
export function abortReason(signal: AbortSignal | undefined): unknown {
	if (!signal?.aborted) return undefined;
	if (signal.reason !== undefined) return signal.reason;
	const err = new Error('The request was cancelled.');
	err.name = 'AbortError';
	return err;
}

// Send through the given (egress-guarded) transport, turning a failure to
// connect into an 'unreachable' error.
export async function sendRequest(
	http: HttpRequest,
	url: string,
	init: HttpRequestInit
): Promise<HttpResponse> {
	try {
		return await http(url, init);
	} catch (err) {
		if (init.signal?.aborted) throw abortReason(init.signal);
		if (passesThrough(err)) throw err;
		throw new SpeechProviderError('unreachable', { cause: err });
	}
}

// Wrap a Node response body as a web stream. Reading pulls from the body, so a
// slow consumer applies backpressure upstream. A body that fails partway makes
// the stream error rather than end, so a cut-off file is never taken for a
// whole one; cancelling the stream closes the upstream response.
export function audioStream(
	body: AsyncIterable<Uint8Array>,
	signal?: AbortSignal
): ReadableStream<Uint8Array> {
	const iterator = body[Symbol.asyncIterator]();
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const { value, done } = await iterator.next();
				if (done) controller.close();
				else controller.enqueue(value instanceof Uint8Array ? value : new Uint8Array(value));
			} catch (err) {
				if (signal?.aborted) controller.error(abortReason(signal));
				else
					controller.error(
						passesThrough(err) ? err : new SpeechProviderError('interrupted', { cause: err })
					);
			}
		},
		async cancel() {
			await iterator.return?.();
		}
	});
}

// An error reply's body, at most maxBytes of it, for the message shown to the
// writer (cut to 300 characters later). A misbehaving server could send a
// large page with an error status, so the rest is never read: the connection
// is closed once enough has arrived.
const ERROR_BODY_MAX_BYTES = 8 * 1024;

export async function readErrorBody(
	res: Pick<HttpResponse, 'body'>,
	maxBytes = ERROR_BODY_MAX_BYTES
): Promise<string> {
	const iterator = res.body[Symbol.asyncIterator]();
	const decoder = new TextDecoder();
	let text = '';
	let size = 0;
	try {
		while (size < maxBytes) {
			const { value, done } = await iterator.next();
			if (done) return text + decoder.decode();
			const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
			const part = bytes.subarray(0, maxBytes - size);
			size += part.byteLength;
			text += decoder.decode(part, { stream: true });
		}
		// Cut at the limit: a character split there is left out, not shown
		// as a replacement mark.
		return text;
	} finally {
		await iterator.return?.();
	}
}

// A non-2xx reply as the adapter's error, from as much of the body as is
// read (the status alone classifies it when none can be).
export async function failIfNotOk(
	res: HttpResponse,
	toError: (status: number, text: string) => SpeechProviderError,
	signal?: AbortSignal
): Promise<void> {
	if (res.status >= 200 && res.status < 300) return;
	let text = '';
	try {
		text = await readErrorBody(res);
	} catch {
		if (signal?.aborted) throw abortReason(signal);
	}
	throw toError(res.status, text);
}

// An error body that is not the service's JSON: its text, cut short.
export function plainErrorBody(text: string): { message?: string } {
	const trimmed = text.trim();
	return trimmed ? { message: trimmed.slice(0, 300) } : {};
}

// A 2xx that is plainly not audio: a JSON error body or a proxy's web page.
export function looksLikeAudio(contentType: string | undefined): boolean {
	if (!contentType) return true;
	return !/json|html|^text\//i.test(contentType);
}
