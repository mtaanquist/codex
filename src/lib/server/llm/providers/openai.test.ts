import { describe, it, expect } from 'vitest';
import { openaiProvider } from './openai';
import { endpointAnswered } from '../gateway';
import { isTransientFailure } from '../retry';
import { billedUsage } from './types';
import type { Connection, HttpRequest, HttpResponse, StreamEvent } from './types';

function encode(parts: string[]): AsyncIterable<Uint8Array> {
	const encoder = new TextEncoder();
	return {
		async *[Symbol.asyncIterator]() {
			for (const part of parts) yield encoder.encode(part);
		}
	};
}

function sseResponse(frames: string[]): HttpResponse {
	return {
		status: 200,
		headers: { 'content-type': 'text/event-stream' },
		body: encode(frames),
		text: async () => frames.join('')
	};
}

function jsonResponse(status: number, obj: unknown): HttpResponse {
	const text = JSON.stringify(obj);
	return {
		status,
		headers: { 'content-type': 'application/json' },
		body: encode([text]),
		text: async () => text
	};
}

const conn: Connection = { endpoint: 'http://local/v1', apiKey: '' };

async function drain(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
	const out: StreamEvent[] = [];
	for await (const event of stream) out.push(event);
	return out;
}

describe('openaiProvider.chatStream', () => {
	it('parses streamed token deltas and the [DONE] terminator', async () => {
		const frames = [
			'data: {"choices":[{"delta":{"content":"Hello"}}]}\n',
			'data: {"choices":[{"delta":{"content":", world"}}]}\n',
			'data: [DONE]\n'
		];
		let calledUrl = '';
		const http: HttpRequest = async (url) => {
			calledUrl = url;
			return sseResponse(frames);
		};
		const events = await drain(
			openaiProvider.chatStream({ model: 'm', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(calledUrl).toBe('http://local/v1/chat/completions');
		expect(events).toEqual([
			{ type: 'token', text: 'Hello' },
			{ type: 'token', text: ', world' },
			{ type: 'done' }
		]);
	});

	it('reassembles a frame split across chunk boundaries', async () => {
		const frames = ['data: {"choi', 'ces":[{"delta":{"content":"Hi"}}]}\n', 'data: [DONE]\n'];
		const http: HttpRequest = async () => sseResponse(frames);
		const events = await drain(
			openaiProvider.chatStream({ model: 'm', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(events).toEqual([{ type: 'token', text: 'Hi' }, { type: 'done' }]);
	});

	it('emits a single error event on a non-2xx status', async () => {
		const http: HttpRequest = async () => jsonResponse(401, { error: 'bad key' });
		const events = await drain(
			openaiProvider.chatStream({ model: 'm', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(events).toHaveLength(1);
		expect(events[0].type).toBe('error');
	});

	it('emits an error event when the request cannot be built', async () => {
		let called = false;
		const http: HttpRequest = async () => {
			called = true;
			return sseResponse([]);
		};
		// JSON.stringify throws on a BigInt.
		const req = { model: 'm', messages: [], maxTokens: 16, extraParams: { n: BigInt(1) } };
		const events = await drain(openaiProvider.chatStream(req, conn, http));
		expect(events).toHaveLength(1);
		expect(events[0].type).toBe('error');
		expect(called).toBe(false);
	});

	it('asks for streamed usage and surfaces it as a usage event', async () => {
		const frames = [
			'data: {"choices":[{"delta":{"content":"Hi"}}]}\n',
			'data: {"choices":[],"usage":{"prompt_tokens":9,"completion_tokens":2}}\n',
			'data: [DONE]\n'
		];
		let sentBody: Record<string, unknown> = {};
		const http: HttpRequest = async (_url, init) => {
			sentBody = JSON.parse(init.body ?? '{}');
			return sseResponse(frames);
		};
		const events = await drain(
			openaiProvider.chatStream({ model: 'm', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(sentBody.stream_options).toEqual({ include_usage: true });
		expect(events).toEqual([
			{ type: 'token', text: 'Hi' },
			{ type: 'usage', usage: { promptTokens: 9, completionTokens: 2 } },
			{ type: 'done' }
		]);
	});

	it('carries the reported finish reason on the done frame', async () => {
		const frames = [
			'data: {"choices":[{"delta":{"content":"Hi"}}]}\n',
			'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n',
			'data: [DONE]\n'
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const events = await drain(
			openaiProvider.chatStream({ model: 'm', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(events).toEqual([
			{ type: 'token', text: 'Hi' },
			{ type: 'done', finishReason: 'length' }
		]);
	});

	it('strips a think block that spans several chunks', async () => {
		const frames = [
			'data: {"choices":[{"delta":{"content":"<thi"}}]}\n',
			'data: {"choices":[{"delta":{"content":"nk>weighing it up"}}]}\n',
			'data: {"choices":[{"delta":{"content":" some more</thi"}}]}\n',
			'data: {"choices":[{"delta":{"content":"nk>The answer."}}]}\n',
			'data: [DONE]\n'
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const events = await drain(
			openaiProvider.chatStream({ model: 'm', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(events).toEqual([{ type: 'token', text: 'The answer.' }, { type: 'done' }]);
	});

	it('emits nothing from a think block the stream never closes', async () => {
		const frames = [
			'data: {"choices":[{"delta":{"content":"Before. <think>still musing"}}]}\n',
			'data: [DONE]\n'
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const events = await drain(
			openaiProvider.chatStream({ model: 'm', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(events).toEqual([{ type: 'token', text: 'Before. ' }, { type: 'done' }]);
	});

	it('ignores reasoning_content deltas', async () => {
		const frames = [
			'data: {"choices":[{"delta":{"reasoning_content":"the model deliberating"}}]}\n',
			'data: {"choices":[{"delta":{"content":"The answer."}}]}\n',
			'data: [DONE]\n'
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const events = await drain(
			openaiProvider.chatStream({ model: 'm', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(events).toEqual([{ type: 'token', text: 'The answer.' }, { type: 'done' }]);
	});

	it('reads deltas that arrive as content parts', async () => {
		const frames = [
			'data: {"choices":[{"delta":{"content":[{"type":"text","text":"Half a "}]}}]}\n',
			'data: {"choices":[{"delta":{"content":[{"type":"url_citation","url":"http://x"},{"type":"text","text":"sentence."}]}}]}\n',
			'data: [DONE]\n'
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const events = await drain(
			openaiProvider.chatStream({ model: 'm', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(events).toEqual([
			{ type: 'token', text: 'Half a ' },
			{ type: 'token', text: 'sentence.' },
			{ type: 'done' }
		]);
	});

	it('keeps the streaming fields whatever the extra parameters say', async () => {
		const bodies: Record<string, unknown>[] = [];
		const http: HttpRequest = async (_url, init) => {
			bodies.push(JSON.parse(init.body ?? '{}'));
			return sseResponse(['data: [DONE]\n']);
		};
		// The config layer strips these, so this is the belt to that braces: even
		// handed one, the adapter still asks for the stream it knows how to read.
		await drain(
			openaiProvider.chatStream(
				{
					model: 'm',
					messages: [],
					maxTokens: 16,
					extraParams: { stream: false, stream_options: null }
				},
				conn,
				http
			)
		);
		expect(bodies[0].stream).toBe(true);
		expect(bodies[0].stream_options).toEqual({ include_usage: true });
	});

	it('emits an error event when the transport throws', async () => {
		const http: HttpRequest = async () => {
			throw new Error('connection refused');
		};
		const events = await drain(
			openaiProvider.chatStream({ model: 'm', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(events).toEqual([{ type: 'error', message: 'connection refused' }]);
	});
});

describe('openaiProvider.respond', () => {
	it('returns the message content and no tool calls', async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, { choices: [{ message: { content: 'Done.' } }] });
		const result = await openaiProvider.respond(
			{ model: 'm', messages: [], maxTokens: 16 },
			conn,
			http
		);
		expect(result).toEqual({ content: 'Done.', toolCalls: [] });
	});

	it('parses tool calls from the response message', async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				choices: [
					{
						message: {
							content: '',
							tool_calls: [
								{
									id: 'c1',
									type: 'function',
									function: { name: 'get_scene', arguments: '{"sceneId":"s1"}' }
								}
							]
						}
					}
				]
			});
		const result = await openaiProvider.respond(
			{ model: 'm', messages: [], maxTokens: 16 },
			conn,
			http
		);
		expect(result.toolCalls).toEqual([
			{ id: 'c1', name: 'get_scene', arguments: '{"sceneId":"s1"}' }
		]);
	});

	it('sends the tools array and serialises tool-result turns', async () => {
		let sentBody: Record<string, unknown> = {};
		const http: HttpRequest = async (_url, init) => {
			sentBody = JSON.parse(init.body ?? '{}');
			return jsonResponse(200, { choices: [{ message: { content: 'ok' } }] });
		};
		await openaiProvider.respond(
			{
				model: 'm',
				maxTokens: 16,
				messages: [
					{ role: 'user', content: 'hi' },
					{ role: 'tool', content: 'result', toolCallId: 'c1' }
				],
				tools: [{ name: 'get_scene', description: 'd', parameters: { type: 'object' } }]
			},
			conn,
			http
		);
		expect((sentBody.tools as unknown[])?.length).toBe(1);
		expect(sentBody.tool_choice).toBe('auto');
		expect((sentBody.messages as { role: string }[])[1]).toMatchObject({
			role: 'tool',
			tool_call_id: 'c1',
			content: 'result'
		});
	});

	it('sends tool-result images as one user message after the run of tool turns', async () => {
		let sentBody: Record<string, unknown> = {};
		const http: HttpRequest = async (_url, init) => {
			sentBody = JSON.parse(init.body ?? '{}');
			return jsonResponse(200, { choices: [{ message: { content: 'ok' } }] });
		};
		await openaiProvider.respond(
			{
				model: 'm',
				maxTokens: 16,
				messages: [
					{ role: 'user', content: 'hi' },
					{
						role: 'assistant',
						content: '',
						toolCalls: [
							{ id: 'c1', name: 'get_entity_image', arguments: '{}' },
							{ id: 'c2', name: 'get_scene', arguments: '{}' }
						]
					},
					{
						role: 'tool',
						content: 'image one',
						toolCallId: 'c1',
						images: [{ mediaType: 'image/png', data: 'AAAA' }]
					},
					{ role: 'tool', content: 'scene', toolCallId: 'c2' }
				]
			},
			conn,
			http
		);
		const messages = sentBody.messages as Record<string, unknown>[];
		expect(messages.map((message) => message.role)).toEqual([
			'user',
			'assistant',
			'tool',
			'tool',
			'user'
		]);
		expect(messages[2]).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'image one' });
		expect(messages[4].content).toEqual([
			{ type: 'text', text: 'The images from the tool results above, in order.' },
			{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
		]);
	});

	it('sends no image message when no tool result carries one', async () => {
		let sentBody: Record<string, unknown> = {};
		const http: HttpRequest = async (_url, init) => {
			sentBody = JSON.parse(init.body ?? '{}');
			return jsonResponse(200, { choices: [{ message: { content: 'ok' } }] });
		};
		await openaiProvider.respond(
			{
				model: 'm',
				maxTokens: 16,
				messages: [
					{ role: 'user', content: 'hi' },
					{ role: 'tool', content: 'caption only', toolCallId: 'c1' }
				]
			},
			conn,
			http
		);
		expect((sentBody.messages as unknown[]).length).toBe(2);
	});

	it('keeps the tools and sends tool_choice none on a concluding round', async () => {
		let sentBody: Record<string, unknown> = {};
		const http: HttpRequest = async (_url, init) => {
			sentBody = JSON.parse(init.body ?? '{}');
			return jsonResponse(200, { choices: [{ message: { content: 'ok' } }] });
		};
		await openaiProvider.respond(
			{
				model: 'm',
				maxTokens: 16,
				messages: [{ role: 'user', content: 'hi' }],
				tools: [{ name: 'get_scene', description: 'd', parameters: { type: 'object' } }],
				toolChoice: 'none'
			},
			conn,
			http
		);
		expect((sentBody.tools as unknown[])?.length).toBe(1);
		expect(sentBody.tool_choice).toBe('none');
	});

	it('reports the cached share of the prompt when the endpoint details it', async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				choices: [{ message: { content: 'ok' } }],
				usage: {
					prompt_tokens: 1000,
					completion_tokens: 20,
					prompt_tokens_details: { cached_tokens: 800 }
				}
			});
		const result = await openaiProvider.respond(
			{ model: 'm', maxTokens: 16, messages: [] },
			conn,
			http
		);
		expect(result.usage).toEqual({
			promptTokens: 1000,
			completionTokens: 20,
			cachedPromptTokens: 800
		});
	});

	it("reads DeepSeek's cache hit count as the cached share", async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				choices: [{ message: { content: 'ok' } }],
				usage: {
					prompt_tokens: 1000,
					completion_tokens: 20,
					prompt_cache_hit_tokens: 600,
					prompt_cache_miss_tokens: 400
				}
			});
		const result = await openaiProvider.respond(
			{ model: 'm', maxTokens: 16, messages: [] },
			conn,
			http
		);
		expect(result.usage).toEqual({
			promptTokens: 1000,
			completionTokens: 20,
			cachedPromptTokens: 600
		});
	});

	it('omits the cached share when the endpoint reports none', async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				choices: [{ message: { content: 'ok' } }],
				usage: { prompt_tokens: 10, completion_tokens: 2 }
			});
		const result = await openaiProvider.respond(
			{ model: 'm', maxTokens: 16, messages: [] },
			conn,
			http
		);
		expect(result.usage).toEqual({ promptTokens: 10, completionTokens: 2 });
	});

	it('reports the finish reason, normalised', async () => {
		const seen: (string | undefined)[] = [];
		for (const reason of [
			'stop',
			'length',
			'insufficient_system_resource',
			'tool_calls',
			'content_filter',
			'odd',
			undefined
		]) {
			const http: HttpRequest = async () =>
				jsonResponse(200, {
					choices: [{ message: { content: 'x' }, ...(reason ? { finish_reason: reason } : {}) }]
				});
			const result = await openaiProvider.respond(
				{ model: 'm', messages: [], maxTokens: 16 },
				conn,
				http
			);
			seen.push(result.finishReason);
		}
		expect(seen).toEqual(['stop', 'length', 'length', 'toolCalls', 'refusal', 'other', undefined]);
	});

	it('fails a reply the endpoint marks as broken off', async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				choices: [{ message: { content: 'Half a sent' }, finish_reason: 'error' }],
				usage: { prompt_tokens: 10, completion_tokens: 2 }
			});
		const error = await openaiProvider
			.respond({ model: 'm', messages: [], maxTokens: 16 }, conn, http)
			.catch((e: unknown) => e);
		expect(String(error)).toContain('before the reply finished');
		expect(billedUsage(error)).toEqual({ promptTokens: 10, completionTokens: 2 });
	});

	it('fails a reply that carries an error with status 200, as the status it names', async () => {
		const failure = (error: unknown) =>
			openaiProvider
				.respond({ model: 'm', messages: [], maxTokens: 16 }, conn, async () =>
					jsonResponse(200, { error, usage: { prompt_tokens: 10, completion_tokens: 2 } })
				)
				.catch((e: unknown) => e);
		const upstream = await failure({ code: 502, message: 'Upstream dropped' });
		expect(String(upstream)).toContain('Endpoint returned 502: Upstream dropped');
		expect(isTransientFailure(upstream)).toBe(true);
		expect(billedUsage(upstream)).toEqual({ promptTokens: 10, completionTokens: 2 });
		expect(isTransientFailure(await failure({ code: 400, message: 'Bad request' }))).toBe(false);
		expect(isTransientFailure(await failure({ code: 'invalid_api_key', message: 'No' }))).toBe(
			false
		);
		// Too long is about this one request, so a run may go on to its next item.
		const tooLong = await failure({ code: 'context_length_exceeded', message: 'Too long' });
		expect(endpointAnswered(tooLong)).toBe(true);
		expect(isTransientFailure(tooLong)).toBe(false);
		const unnamed = await failure({ message: 'No code' });
		expect(String(unnamed)).toContain('No code');
		expect(isTransientFailure(unnamed)).toBe(true);
	});

	it('flags a truncated tool call so the caller can refuse to run it', async () => {
		// The arguments stopped mid-JSON when the reply hit the token cap.
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				choices: [
					{
						message: {
							content: '',
							tool_calls: [
								{
									id: 'c1',
									type: 'function',
									function: { name: 'suggest_edit', arguments: '{"sceneId":"s1","original":"the ' }
								}
							]
						},
						finish_reason: 'length'
					}
				]
			});
		const result = await openaiProvider.respond(
			{ model: 'm', messages: [], maxTokens: 16 },
			conn,
			http
		);
		expect(result.finishReason).toBe('length');
		expect(result.toolCalls).toHaveLength(1);
	});

	it('strips an inline think block from the content', async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				choices: [
					{ message: { content: '<think>The writer wants brevity.</think>The bell tolls.' } }
				]
			});
		const result = await openaiProvider.respond(
			{ model: 'm', messages: [], maxTokens: 16 },
			conn,
			http
		);
		expect(result.content).toBe('The bell tolls.');
	});

	it('ignores a separate reasoning_content field', async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				choices: [
					{ message: { content: 'The bell tolls.', reasoning_content: 'Deliberating at length.' } }
				]
			});
		const result = await openaiProvider.respond(
			{ model: 'm', messages: [], maxTokens: 16 },
			conn,
			http
		);
		expect(result.content).toBe('The bell tolls.');
	});

	it('sends the tuned temperature, and none when unset', async () => {
		const bodies: Record<string, unknown>[] = [];
		const http: HttpRequest = async (_url, init) => {
			bodies.push(JSON.parse(init.body ?? '{}'));
			return jsonResponse(200, { choices: [{ message: { content: 'ok' } }] });
		};
		await openaiProvider.respond(
			{ model: 'm', messages: [], maxTokens: 16, tuning: { temperature: 0 } },
			conn,
			http
		);
		await openaiProvider.respond({ model: 'm', messages: [], maxTokens: 16 }, conn, http);
		expect(bodies[0].temperature).toBe(0);
		expect(bodies[1]).not.toHaveProperty('temperature');
	});

	it('suppresses thinking only when the role turns it off', async () => {
		const bodies: Record<string, unknown>[] = [];
		const http: HttpRequest = async (_url, init) => {
			bodies.push(JSON.parse(init.body ?? '{}'));
			return jsonResponse(200, { choices: [{ message: { content: 'ok' } }] });
		};
		await openaiProvider.respond(
			{ model: 'm', messages: [], maxTokens: 16, tuning: { thinking: false } },
			conn,
			http
		);
		await openaiProvider.respond(
			{ model: 'm', messages: [], maxTokens: 16, tuning: { thinking: true } },
			conn,
			http
		);
		await openaiProvider.respond({ model: 'm', messages: [], maxTokens: 16 }, conn, http);
		expect(bodies[0].chat_template_kwargs).toEqual({ enable_thinking: false });
		expect(bodies[1]).not.toHaveProperty('chat_template_kwargs');
		expect(bodies[2]).not.toHaveProperty('chat_template_kwargs');
		// Anything but an explicit off leaves the request exactly as it was.
		expect(bodies[1]).toEqual(bodies[2]);
	});

	it('reads an answer returned as content parts, ignoring the parts that are not text', async () => {
		// What a server that ran its own web search sends back: the answer in
		// parts, with citations alongside.
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				choices: [
					{
						message: {
							content: [
								{ type: 'text', text: 'Waterdeep sits on the Sword Coast' },
								{ type: 'url_citation', url: 'https://example.com/canon' },
								{ type: 'text', text: ', north of the Trade Way.' }
							],
							annotations: [{ type: 'url_citation', url: 'https://example.com/canon' }]
						}
					}
				]
			});
		const result = await openaiProvider.respond(
			{ model: 'm', messages: [], maxTokens: 16 },
			conn,
			http
		);
		expect(result.content).toBe('Waterdeep sits on the Sword Coast, north of the Trade Way.');
	});

	it('merges the extra parameters into the request, and sends none when unset', async () => {
		const bodies: Record<string, unknown>[] = [];
		const http: HttpRequest = async (_url, init) => {
			bodies.push(JSON.parse(init.body ?? '{}'));
			return jsonResponse(200, { choices: [{ message: { content: 'ok' } }] });
		};
		await openaiProvider.respond(
			{
				model: 'm',
				messages: [],
				maxTokens: 16,
				extraParams: { top_p: 0.9, reasoning: { enabled: false } }
			},
			conn,
			http
		);
		await openaiProvider.respond({ model: 'm', messages: [], maxTokens: 16 }, conn, http);
		expect(bodies[0].top_p).toBe(0.9);
		expect(bodies[0].reasoning).toEqual({ enabled: false });
		expect(bodies[1]).not.toHaveProperty('top_p');
		// The request is otherwise the one it always was.
		expect(bodies[0].model).toBe('m');
		expect(bodies[0].max_tokens).toBe(16);
		expect(bodies[0].stream).toBe(false);
	});

	it('strips the fields the adapter owns, on the path with no streaming to protect', async () => {
		const bodies: Record<string, unknown>[] = [];
		const http: HttpRequest = async (_url, init) => {
			bodies.push(JSON.parse(init.body ?? '{}'));
			return jsonResponse(200, { choices: [{ message: { content: 'ok' } }] });
		};
		// The config refuses these on save and strips them on read, so this is the
		// second lock rather than the only one.
		await openaiProvider.respond(
			{
				model: 'm',
				messages: [{ role: 'user', content: 'hi' }],
				maxTokens: 16,
				extraParams: {
					model: 'somebody-elses-model',
					messages: [],
					max_tokens: 999_999,
					tool_choice: 'required',
					stream: true,
					stream_options: null,
					top_p: 0.9
				}
			},
			conn,
			http
		);
		expect(bodies[0].model).toBe('m');
		expect(bodies[0].max_tokens).toBe(16);
		expect(bodies[0].messages).toEqual([{ role: 'user', content: 'hi' }]);
		expect(bodies[0].stream).toBe(false);
		expect(bodies[0]).not.toHaveProperty('stream_options');
		expect(bodies[0]).not.toHaveProperty('tool_choice');
		// What is not reserved still goes out.
		expect(bodies[0].top_p).toBe(0.9);
	});

	it("lets an extra parameter replace Codex's own thinking suppression", async () => {
		const bodies: Record<string, unknown>[] = [];
		const http: HttpRequest = async (_url, init) => {
			bodies.push(JSON.parse(init.body ?? '{}'));
			return jsonResponse(200, { choices: [{ message: { content: 'ok' } }] });
		};
		await openaiProvider.respond(
			{
				model: 'm',
				messages: [],
				maxTokens: 16,
				tuning: { thinking: false },
				extraParams: { chat_template_kwargs: { thinking: false } }
			},
			conn,
			http
		);
		// A server that spells the switch its own way gets what the writer typed,
		// not the llama.cpp guess.
		expect(bodies[0].chat_template_kwargs).toEqual({ thinking: false });
	});

	it('throws on a non-2xx status', async () => {
		const http: HttpRequest = async () => jsonResponse(500, { error: 'boom' });
		await expect(
			openaiProvider.respond({ model: 'm', messages: [], maxTokens: 16 }, conn, http)
		).rejects.toThrow();
	});

	it('carries the reported token usage through', async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				choices: [{ message: { content: 'ok' } }],
				usage: { prompt_tokens: 12, completion_tokens: 3 }
			});
		const result = await openaiProvider.respond(
			{ model: 'm', messages: [], maxTokens: 16 },
			conn,
			http
		);
		expect(result.usage).toEqual({ promptTokens: 12, completionTokens: 3 });
	});

	it('normalises every endpoint variant to the completions path', async () => {
		const urls: string[] = [];
		const http: HttpRequest = async (url) => {
			urls.push(url);
			return jsonResponse(200, { choices: [{ message: { content: '' } }] });
		};
		for (const endpoint of [
			'http://h',
			'http://h/',
			'http://h/v1',
			'http://h/v1/chat/completions'
		]) {
			await openaiProvider.respond(
				{ model: 'm', messages: [], maxTokens: 1 },
				{ endpoint, apiKey: '' },
				http
			);
		}
		expect(urls).toEqual([
			'http://h/v1/chat/completions',
			'http://h/v1/chat/completions',
			'http://h/v1/chat/completions',
			'http://h/v1/chat/completions'
		]);
	});

	it("leaves Gemini's /openai compatibility base alone", async () => {
		const urls: string[] = [];
		const http: HttpRequest = async (url) => {
			urls.push(url);
			return jsonResponse(200, { choices: [{ message: { content: '' } }] });
		};
		for (const endpoint of ['http://h/v1beta/openai', 'http://h/v1beta/openai/']) {
			await openaiProvider.respond(
				{ model: 'm', messages: [], maxTokens: 1 },
				{ endpoint, apiKey: '' },
				http
			);
		}
		expect(urls).toEqual([
			'http://h/v1beta/openai/chat/completions',
			'http://h/v1beta/openai/chat/completions'
		]);
	});
});

describe('openaiProvider.listModels', () => {
	it('returns the model ids, de-duplicated and sorted', async () => {
		let calledUrl = '';
		const http: HttpRequest = async (url) => {
			calledUrl = url;
			return jsonResponse(200, {
				data: [{ id: 'llama3.1:8b' }, { id: 'gemma2' }, { id: 'llama3.1:8b' }]
			});
		};
		const models = await openaiProvider.listModels({ endpoint: 'http://h/v1', apiKey: '' }, http);
		expect(calledUrl).toBe('http://h/v1/models');
		expect(models).toEqual([{ id: 'gemma2' }, { id: 'llama3.1:8b' }]);
	});

	it('carries OpenRouter-style per-token pricing through when reported', async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				data: [
					{ id: 'paid', pricing: { prompt: '0.000003', completion: '0.000015' } },
					{ id: 'unpriced' },
					{ id: 'free', pricing: { prompt: '0', completion: '0' } }
				]
			});
		const models = await openaiProvider.listModels({ endpoint: 'http://h/v1', apiKey: '' }, http);
		expect(models).toEqual([
			{ id: 'free' },
			{ id: 'paid', pricing: { prompt: 0.000003, completion: 0.000015 } },
			{ id: 'unpriced' }
		]);
	});

	it('carries a reported cache read price through, ignoring a blank or bad one', async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				data: [
					{
						id: 'cached',
						pricing: { prompt: '0.000003', completion: '0.000015', input_cache_read: '0.0000003' }
					},
					{
						id: 'free-read',
						pricing: { prompt: '0.000003', completion: '0', input_cache_read: '0' }
					},
					{ id: 'blank', pricing: { prompt: '0.000003', completion: '0', input_cache_read: '' } },
					{ id: 'bad', pricing: { prompt: '0.000003', completion: '0', input_cache_read: '-1' } }
				]
			});
		const models = await openaiProvider.listModels({ endpoint: 'http://h/v1', apiKey: '' }, http);
		expect(models).toEqual([
			{ id: 'bad', pricing: { prompt: 0.000003, completion: 0 } },
			{ id: 'blank', pricing: { prompt: 0.000003, completion: 0 } },
			{
				id: 'cached',
				pricing: { prompt: 0.000003, completion: 0.000015, cacheRead: 0.0000003 }
			},
			{ id: 'free-read', pricing: { prompt: 0.000003, completion: 0, cacheRead: 0 } }
		]);
	});

	it('carries the reported context window through, ignoring a missing or zero one', async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				data: [
					{ id: 'big', context_length: 200000 },
					{ id: 'none' },
					{ id: 'zero', context_length: 0 },
					{ id: 'string-valued', context_length: '32768' }
				]
			});
		const models = await openaiProvider.listModels({ endpoint: 'http://h/v1', apiKey: '' }, http);
		expect(models).toEqual([
			{ id: 'big', contextLength: 200000 },
			{ id: 'none' },
			{ id: 'string-valued', contextLength: 32768 },
			{ id: 'zero' }
		]);
	});

	it('derives the models path from a full completions endpoint', async () => {
		let calledUrl = '';
		const http: HttpRequest = async (url) => {
			calledUrl = url;
			return jsonResponse(200, { data: [] });
		};
		await openaiProvider.listModels({ endpoint: 'http://h/v1/chat/completions', apiKey: '' }, http);
		expect(calledUrl).toBe('http://h/v1/models');
	});

	it('sends the key as a bearer token when set', async () => {
		let auth: string | undefined;
		const http: HttpRequest = async (_url, init) => {
			auth = init.headers['authorization'];
			return jsonResponse(200, { data: [{ id: 'm' }] });
		};
		await openaiProvider.listModels({ endpoint: 'http://h/v1', apiKey: 'sk-xyz' }, http);
		expect(auth).toBe('Bearer sk-xyz');
	});

	it('throws on a non-2xx status', async () => {
		const http: HttpRequest = async () => jsonResponse(401, { error: 'unauthorized' });
		await expect(
			openaiProvider.listModels({ endpoint: 'http://h/v1', apiKey: '' }, http)
		).rejects.toThrow();
	});
});
