import { describe, it, expect } from 'vitest';
import { anthropicProvider } from './anthropic';
import {
	billedUsage,
	EndpointReplyError,
	WriterStopError,
	type Connection,
	type HttpRequest,
	type HttpResponse,
	type StreamEvent
} from './types';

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

const conn: Connection = { endpoint: 'https://api.anthropic.com', apiKey: 'sk-ant-x' };

async function drain(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
	const out: StreamEvent[] = [];
	for await (const event of stream) out.push(event);
	return out;
}

describe('anthropicProvider web search', () => {
	async function bodyFor(req: Parameters<typeof anthropicProvider.respond>[0]) {
		let sent: Record<string, unknown> = {};
		const http: HttpRequest = async (_url, init) => {
			sent = JSON.parse(init.body ?? '{}');
			return jsonResponse(200, { content: [{ type: 'text', text: 'ok' }] });
		};
		await anthropicProvider.respond(req, conn, http);
		return sent;
	}

	it('attaches the server tool only when the turn asks for it', async () => {
		const withSearch = await bodyFor({
			model: 'claude-opus-5',
			messages: [],
			maxTokens: 16,
			webSearch: true
		});
		expect(withSearch.tools).toEqual([
			{ type: 'web_search_20260209', name: 'web_search', max_uses: 5 }
		]);
		expect(withSearch.tool_choice).toEqual({ type: 'auto' });

		const without = await bodyFor({ model: 'claude-opus-5', messages: [], maxTokens: 16 });
		expect(without).not.toHaveProperty('tools');
		expect(without).not.toHaveProperty('tool_choice');
	});

	it('falls back to the original tool on a model without the filtering one', async () => {
		const body = await bodyFor({
			model: 'claude-3-5-haiku-20241022',
			messages: [],
			maxTokens: 16,
			webSearch: true
		});
		expect(body.tools).toEqual([{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }]);
	});

	it("sits alongside Codex's own tools, and a concluding round forbids both", async () => {
		const body = await bodyFor({
			model: 'claude-opus-5',
			messages: [],
			maxTokens: 16,
			webSearch: true,
			toolChoice: 'none',
			tools: [{ name: 'get_scene', description: 'Read a scene', parameters: { type: 'object' } }]
		});
		expect(body.tools).toEqual([
			{ name: 'get_scene', description: 'Read a scene', input_schema: { type: 'object' } },
			{ type: 'web_search_20260209', name: 'web_search', max_uses: 5 }
		]);
		expect(body.tool_choice).toEqual({ type: 'none' });
	});

	it('ignores the OpenAI-compatible extra parameters entirely', async () => {
		const body = await bodyFor({
			model: 'claude-opus-5',
			messages: [],
			maxTokens: 16,
			extraParams: { top_p: 0.9, chat_template_kwargs: { enable_thinking: false } }
		});
		expect(body).not.toHaveProperty('top_p');
		expect(body).not.toHaveProperty('chat_template_kwargs');
	});

	it('reads the answer past the search blocks the server adds', async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				content: [
					{
						type: 'server_tool_use',
						id: 'srv1',
						name: 'web_search',
						input: { query: 'Waterdeep' }
					},
					{
						type: 'web_search_tool_result',
						tool_use_id: 'srv1',
						content: [{ type: 'web_search_result', title: 'Waterdeep', url: 'http://x' }]
					},
					{ type: 'text', text: 'Canon puts it on the Sword Coast.' }
				]
			});
		const result = await anthropicProvider.respond(
			{ model: 'claude-opus-5', messages: [], maxTokens: 16, webSearch: true },
			conn,
			http
		);
		// The search is the provider's business: only the prose comes back, and
		// nothing here is mistaken for a tool call Codex has to run.
		expect(result.content).toBe('Canon puts it on the Sword Coast.');
		expect(result.toolCalls).toEqual([]);
	});
});

describe('anthropicProvider.respond', () => {
	it('normalises stop_reason onto the neutral finish reason', async () => {
		const seen: (string | undefined)[] = [];
		for (const reason of [
			'end_turn',
			'max_tokens',
			'tool_use',
			'refusal',
			'pause_turn',
			'model_context_window_exceeded',
			undefined
		]) {
			const http: HttpRequest = async () =>
				jsonResponse(200, {
					content: [{ type: 'text', text: 'x' }],
					...(reason ? { stop_reason: reason } : {})
				});
			const result = await anthropicProvider.respond(
				{ model: 'claude-x', messages: [], maxTokens: 16 },
				conn,
				http
			);
			seen.push(result.finishReason);
		}
		expect(seen).toEqual(['stop', 'length', 'toolCalls', 'refusal', 'paused', 'length', undefined]);
	});

	it('ignores a tuned temperature', async () => {
		let sentBody: Record<string, unknown> = {};
		const http: HttpRequest = async (_url, init) => {
			sentBody = JSON.parse(init.body ?? '{}');
			return jsonResponse(200, { content: [{ type: 'text', text: 'ok' }] });
		};
		await anthropicProvider.respond(
			{ model: 'claude-x', messages: [], maxTokens: 16, tuning: { temperature: 0.1 } },
			conn,
			http
		);
		expect(sentBody).not.toHaveProperty('temperature');
	});

	it('sends the Anthropic headers and hoists system messages', async () => {
		let calledUrl = '';
		let headers: Record<string, string> = {};
		let sentBody: Record<string, unknown> = {};
		const http: HttpRequest = async (url, init) => {
			calledUrl = url;
			headers = init.headers;
			sentBody = JSON.parse(init.body ?? '{}');
			return jsonResponse(200, { content: [{ type: 'text', text: 'ok' }] });
		};
		const result = await anthropicProvider.respond(
			{
				model: 'claude-x',
				maxTokens: 16,
				messages: [
					{ role: 'system', content: 'persona' },
					{ role: 'system', content: 'context' },
					{ role: 'user', content: 'hi' }
				]
			},
			conn,
			http
		);
		expect(calledUrl).toBe('https://api.anthropic.com/v1/messages');
		expect(headers['x-api-key']).toBe('sk-ant-x');
		expect(headers['anthropic-version']).toBe('2023-06-01');
		expect(headers['authorization']).toBeUndefined();
		// The system prompt and the last user block carry cache markers, so the
		// stable prefix (tools + system + earlier turns) is cached across the
		// turns of a chat and the rounds of a tool loop.
		expect(sentBody.system).toEqual([
			{ type: 'text', text: 'persona\n\ncontext', cache_control: { type: 'ephemeral' } }
		]);
		expect(sentBody.max_tokens).toBe(16);
		expect(sentBody.messages).toEqual([
			{
				role: 'user',
				content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }]
			}
		]);
		expect(result.content).toBe('ok');
	});

	it('maps tuning to adaptive thinking and output_config, omitted when unset', async () => {
		let sentBody: Record<string, unknown> = {};
		const http: HttpRequest = async (url, init) => {
			sentBody = JSON.parse(init.body ?? '{}');
			return jsonResponse(200, { content: [{ type: 'text', text: 'ok' }] });
		};
		const base = {
			model: 'claude-x',
			maxTokens: 16,
			messages: [{ role: 'user' as const, content: 'hi' }]
		};
		await anthropicProvider.respond(
			{ ...base, tuning: { thinking: true, effort: 'xhigh' } },
			conn,
			http
		);
		expect(sentBody.thinking).toEqual({ type: 'adaptive' });
		expect(sentBody.output_config).toEqual({ effort: 'xhigh' });

		// Thinking off means no thinking field at all, never an explicit
		// "disabled" (rejected by models where thinking is always on).
		await anthropicProvider.respond({ ...base, tuning: { effort: 'low' } }, conn, http);
		expect(sentBody.thinking).toBeUndefined();
		expect(sentBody.output_config).toEqual({ effort: 'low' });

		await anthropicProvider.respond(base, conn, http);
		expect(sentBody.thinking).toBeUndefined();
		expect(sentBody.output_config).toBeUndefined();
	});

	it('captures thinking blocks on tool turns and echoes them back verbatim', async () => {
		const blocks = [
			{ type: 'thinking', thinking: 'hmm', signature: 'sig' },
			{ type: 'text', text: 'checking' },
			{ type: 'tool_use', id: 'call-1', name: 'get_scene', input: { id: 's1' } }
		];
		let sentBody: Record<string, unknown> = {};
		const http: HttpRequest = async (url, init) => {
			sentBody = JSON.parse(init.body ?? '{}');
			return jsonResponse(200, { content: blocks });
		};
		const response = await anthropicProvider.respond(
			{
				model: 'claude-x',
				maxTokens: 16,
				messages: [{ role: 'user', content: 'review' }],
				tuning: { thinking: true }
			},
			conn,
			http
		);
		expect(response.toolCalls).toHaveLength(1);
		expect(response.raw).toEqual(blocks);

		// The next turn of the loop replays the captured blocks unchanged.
		await anthropicProvider.respond(
			{
				model: 'claude-x',
				maxTokens: 16,
				messages: [
					{ role: 'user', content: 'review' },
					{
						role: 'assistant',
						content: 'checking',
						toolCalls: response.toolCalls,
						raw: response.raw
					},
					{ role: 'tool', content: 'the scene text', toolCallId: 'call-1' }
				]
			},
			conn,
			http
		);
		const messages = sentBody.messages as { role: string; content: unknown }[];
		expect(messages[1]).toEqual({ role: 'assistant', content: blocks });
	});

	it('does not capture raw blocks for a plain text response', async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, { content: [{ type: 'text', text: 'just text' }] });
		const response = await anthropicProvider.respond(
			{ model: 'claude-x', maxTokens: 16, messages: [{ role: 'user', content: 'hi' }] },
			conn,
			http
		);
		expect(response.raw).toBeUndefined();
	});

	it('maps tool specs and parses tool_use blocks from the response', async () => {
		let sentBody: Record<string, unknown> = {};
		const http: HttpRequest = async (_url, init) => {
			sentBody = JSON.parse(init.body ?? '{}');
			return jsonResponse(200, {
				content: [
					{ type: 'text', text: 'Looking...' },
					{ type: 'tool_use', id: 'c1', name: 'get_scene', input: { sceneId: 's1' } }
				]
			});
		};
		const result = await anthropicProvider.respond(
			{
				model: 'claude-x',
				maxTokens: 16,
				messages: [{ role: 'user', content: 'hi' }],
				tools: [{ name: 'get_scene', description: 'd', parameters: { type: 'object' } }]
			},
			conn,
			http
		);
		expect(sentBody.tools).toEqual([
			{ name: 'get_scene', description: 'd', input_schema: { type: 'object' } }
		]);
		expect(sentBody.tool_choice).toEqual({ type: 'auto' });
		expect(result.content).toBe('Looking...');
		expect(result.toolCalls).toEqual([
			{ id: 'c1', name: 'get_scene', arguments: '{"sceneId":"s1"}' }
		]);
	});

	it('keeps the tools and sends tool_choice none on a concluding round', async () => {
		let sentBody: Record<string, unknown> = {};
		const http: HttpRequest = async (_url, init) => {
			sentBody = JSON.parse(init.body ?? '{}');
			return jsonResponse(200, { content: [{ type: 'text', text: 'done' }] });
		};
		await anthropicProvider.respond(
			{
				model: 'claude-x',
				maxTokens: 16,
				messages: [{ role: 'user', content: 'hi' }],
				tools: [{ name: 'get_scene', description: 'd', parameters: { type: 'object' } }],
				toolChoice: 'none'
			},
			conn,
			http
		);
		expect(sentBody.tools).toEqual([
			{ name: 'get_scene', description: 'd', input_schema: { type: 'object' } }
		]);
		expect(sentBody.tool_choice).toEqual({ type: 'none' });
	});

	it('omits the cached share when nothing was read from cache', async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				content: [{ type: 'text', text: 'ok' }],
				usage: { input_tokens: 100, output_tokens: 20 }
			});
		const result = await anthropicProvider.respond(
			{ model: 'claude-x', maxTokens: 16, messages: [] },
			conn,
			http
		);
		expect(result.usage).toEqual({ promptTokens: 100, completionTokens: 20 });
	});

	it('round-trips tool turns, merging adjacent tool results into one user turn', async () => {
		let sentBody: Record<string, unknown> = {};
		const http: HttpRequest = async (_url, init) => {
			sentBody = JSON.parse(init.body ?? '{}');
			return jsonResponse(200, { content: [{ type: 'text', text: 'done' }] });
		};
		await anthropicProvider.respond(
			{
				model: 'claude-x',
				maxTokens: 16,
				messages: [
					{ role: 'user', content: 'hi' },
					{
						role: 'assistant',
						content: 'calling',
						toolCalls: [
							{ id: 'c1', name: 'get_scene', arguments: '{"sceneId":"s1"}' },
							{ id: 'c2', name: 'list_scenes', arguments: 'not json' }
						]
					},
					{ role: 'tool', content: 'r1', toolCallId: 'c1' },
					{ role: 'tool', content: 'r2', toolCallId: 'c2' }
				]
			},
			conn,
			http
		);
		expect(sentBody.messages).toEqual([
			{ role: 'user', content: 'hi' },
			{
				role: 'assistant',
				content: [
					{ type: 'text', text: 'calling' },
					{ type: 'tool_use', id: 'c1', name: 'get_scene', input: { sceneId: 's1' } },
					{ type: 'tool_use', id: 'c2', name: 'list_scenes', input: {} }
				]
			},
			{
				role: 'user',
				content: [
					{ type: 'tool_result', tool_use_id: 'c1', content: 'r1' },
					{
						type: 'tool_result',
						tool_use_id: 'c2',
						content: 'r2',
						cache_control: { type: 'ephemeral' }
					}
				]
			}
		]);
	});

	it('puts tool-result images inside the tool_result block, after its text', async () => {
		let sentBody: Record<string, unknown> = {};
		const http: HttpRequest = async (_url, init) => {
			sentBody = JSON.parse(init.body ?? '{}');
			return jsonResponse(200, { content: [{ type: 'text', text: 'done' }] });
		};
		await anthropicProvider.respond(
			{
				model: 'claude-x',
				maxTokens: 16,
				messages: [
					{ role: 'user', content: 'hi' },
					{
						role: 'assistant',
						content: '',
						toolCalls: [{ id: 'c1', name: 'get_entity_image', arguments: '{}' }]
					},
					{
						role: 'tool',
						content: 'the image',
						toolCallId: 'c1',
						images: [{ mediaType: 'image/webp', data: 'BBBB' }]
					}
				]
			},
			conn,
			http
		);
		const messages = sentBody.messages as { content: unknown }[];
		expect(messages[2].content).toEqual([
			{
				type: 'tool_result',
				tool_use_id: 'c1',
				content: [
					{ type: 'text', text: 'the image' },
					{ type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'BBBB' } }
				],
				cache_control: { type: 'ephemeral' }
			}
		]);
	});

	it('carries the reported token usage through', async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				content: [{ type: 'text', text: 'ok' }],
				usage: { input_tokens: 12, output_tokens: 3 }
			});
		const result = await anthropicProvider.respond(
			{ model: 'claude-x', messages: [], maxTokens: 16 },
			conn,
			http
		);
		expect(result.usage).toEqual({ promptTokens: 12, completionTokens: 3 });
	});

	it('counts cached tokens into the prompt total', async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				content: [{ type: 'text', text: 'ok' }],
				usage: {
					input_tokens: 12,
					cache_creation_input_tokens: 100,
					cache_read_input_tokens: 888,
					output_tokens: 3
				}
			});
		const result = await anthropicProvider.respond(
			{ model: 'claude-x', messages: [], maxTokens: 16 },
			conn,
			http
		);
		expect(result.usage).toEqual({
			promptTokens: 1000,
			completionTokens: 3,
			cachedPromptTokens: 888,
			cacheWriteTokens: 100
		});
	});

	it('throws on a non-2xx status', async () => {
		const http: HttpRequest = async () => jsonResponse(401, { error: 'bad key' });
		await expect(
			anthropicProvider.respond({ model: 'claude-x', messages: [], maxTokens: 16 }, conn, http)
		).rejects.toThrow(/401/);
	});

	it('accepts a base already ending in /v1', async () => {
		let calledUrl = '';
		const http: HttpRequest = async (url) => {
			calledUrl = url;
			return jsonResponse(200, { content: [] });
		};
		await anthropicProvider.respond(
			{ model: 'claude-x', messages: [], maxTokens: 1 },
			{ endpoint: 'https://api.anthropic.com/v1', apiKey: '' },
			http
		);
		expect(calledUrl).toBe('https://api.anthropic.com/v1/messages');
	});
});

describe('anthropicProvider.respond over a stream', () => {
	const req = { model: 'claude-x', messages: [], maxTokens: 16 };
	const frame = (obj: unknown) => `event: x\ndata: ${JSON.stringify(obj)}\n\n`;
	const start = (usage: Record<string, unknown> = { input_tokens: 9, output_tokens: 1 }) =>
		frame({ type: 'message_start', message: { usage } });
	const end = (stop_reason: string, usage: Record<string, unknown> = { output_tokens: 5 }) => [
		frame({ type: 'message_delta', delta: { stop_reason }, usage }),
		frame({ type: 'message_stop' })
	];

	it('asks for a stream so a long reply keeps the connection busy', async () => {
		let sent: Record<string, unknown> = {};
		const http: HttpRequest = async (_url, init) => {
			sent = JSON.parse(init.body ?? '{}');
			return sseResponse([start(), ...end('end_turn')]);
		};
		await anthropicProvider.respond(req, conn, http);
		expect(sent.stream).toBe(true);
	});

	it('assembles text deltas, usage and the stop reason', async () => {
		const frames = [
			start({ input_tokens: 9, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 }),
			frame({ type: 'ping' }),
			frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
			frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } }),
			frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } }),
			frame({ type: 'content_block_stop', index: 0 }),
			...end('end_turn', { output_tokens: 7 })
		];
		// Split mid-frame to check lines are reassembled across chunks.
		const joined = frames.join('');
		const http: HttpRequest = async () =>
			sseResponse([joined.slice(0, 50), joined.slice(50, 51), joined.slice(51)]);
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result).toEqual({
			content: 'Hello',
			toolCalls: [],
			usage: {
				promptTokens: 129,
				completionTokens: 7,
				cachedPromptTokens: 100,
				cacheWriteTokens: 20
			},
			finishReason: 'stop'
		});
	});

	it('reports the one-hour share of the cache writes', async () => {
		const frames = [
			start({
				input_tokens: 9,
				cache_creation_input_tokens: 50,
				cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 40 }
			}),
			...end('end_turn', { output_tokens: 7 })
		];
		const result = await anthropicProvider.respond(req, conn, async () => sseResponse(frames));
		expect(result.usage).toEqual({
			promptTokens: 59,
			completionTokens: 7,
			cacheWriteTokens: 50,
			cacheWrite1hTokens: 40
		});
	});

	it('asks for the one-hour cache on both markers when the account chose it', async () => {
		let sent: {
			system?: { cache_control?: unknown }[];
			messages?: { content: { cache_control?: unknown }[] }[];
		} = {};
		const http: HttpRequest = async (_url, init) => {
			sent = JSON.parse(init.body ?? '{}');
			return sseResponse([start(), ...end('end_turn')]);
		};
		await anthropicProvider.respond(
			{
				...req,
				cacheTtl: '1h',
				messages: [
					{ role: 'system', content: 'persona' },
					{ role: 'user', content: 'hi' }
				]
			},
			conn,
			http
		);
		const marker = { type: 'ephemeral', ttl: '1h' };
		expect(sent.system?.[0].cache_control).toEqual(marker);
		expect(sent.messages?.at(-1)?.content.at(-1)?.cache_control).toEqual(marker);
	});

	it('keeps thinking with its signature ahead of a tool call with split input JSON', async () => {
		const frames = [
			start(),
			frame({
				type: 'content_block_start',
				index: 0,
				content_block: { type: 'thinking', thinking: '' }
			}),
			frame({
				type: 'content_block_delta',
				index: 0,
				delta: { type: 'thinking_delta', thinking: 'Look up ' }
			}),
			frame({
				type: 'content_block_delta',
				index: 0,
				delta: { type: 'thinking_delta', thinking: 'Mira.' }
			}),
			frame({
				type: 'content_block_delta',
				index: 0,
				delta: { type: 'signature_delta', signature: 'sig-abc' }
			}),
			frame({ type: 'content_block_stop', index: 0 }),
			frame({
				type: 'content_block_start',
				index: 1,
				content_block: { type: 'tool_use', id: 'tu1', name: 'find_entity', input: {} }
			}),
			frame({
				type: 'content_block_delta',
				index: 1,
				delta: { type: 'input_json_delta', partial_json: '{"na' }
			}),
			frame({
				type: 'content_block_delta',
				index: 1,
				delta: { type: 'input_json_delta', partial_json: 'me":"Mira"}' }
			}),
			frame({ type: 'content_block_stop', index: 1 }),
			frame({
				type: 'content_block_start',
				index: 2,
				content_block: { type: 'tool_use', id: 'tu2', name: 'list_scenes', input: {} }
			}),
			frame({ type: 'content_block_stop', index: 2 }),
			...end('tool_use')
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.finishReason).toBe('toolCalls');
		expect(result.toolCalls).toEqual([
			{ id: 'tu1', name: 'find_entity', arguments: '{"name":"Mira"}' },
			{ id: 'tu2', name: 'list_scenes', arguments: '{}' }
		]);
		expect(result.raw).toEqual([
			{ type: 'thinking', thinking: 'Look up Mira.', signature: 'sig-abc' },
			{ type: 'tool_use', id: 'tu1', name: 'find_entity', input: { name: 'Mira' } },
			{ type: 'tool_use', id: 'tu2', name: 'list_scenes', input: {} }
		]);
	});

	it('reports a reply cut off at the cap as length', async () => {
		const frames = [
			start(),
			frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
			frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Half' } }),
			frame({ type: 'content_block_stop', index: 0 }),
			...end('max_tokens', { output_tokens: 16 })
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.content).toBe('Half');
		expect(result.finishReason).toBe('length');
		expect(result.usage).toEqual({ promptTokens: 9, completionTokens: 16 });
	});

	it('still reports length when the cap lands inside tool arguments', async () => {
		const frames = [
			start(),
			frame({
				type: 'content_block_start',
				index: 0,
				content_block: { type: 'tool_use', id: 'tu1', name: 'find_entity', input: {} }
			}),
			frame({
				type: 'content_block_delta',
				index: 0,
				delta: { type: 'input_json_delta', partial_json: '{"name":"Mi' }
			}),
			frame({ type: 'content_block_stop', index: 0 }),
			...end('max_tokens', { output_tokens: 16 })
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.finishReason).toBe('length');
		expect(result.toolCalls).toEqual([{ id: 'tu1', name: 'find_entity', arguments: '{}' }]);
	});

	it('reads a last frame that has no trailing newline', async () => {
		const frames = [
			start(),
			frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
			frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } }),
			frame({ type: 'content_block_stop', index: 0 }),
			frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
			'data: {"type":"message_stop"}'
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.content).toBe('Hi');
		expect(result.finishReason).toBe('stop');
	});

	const errorMidStream = (error: unknown) => [
		start(),
		frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
		frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } }),
		frame({ type: 'error', error })
	];

	it('reports an overload or server fault mid-stream as the status a buffered call gets', async () => {
		for (const [type, status] of [
			['overloaded_error', 529],
			['api_error', 500]
		] as const) {
			const http: HttpRequest = async () =>
				sseResponse(errorMidStream({ type, message: 'Overloaded' }));
			const failure = anthropicProvider.respond(req, conn, http);
			await expect(failure).rejects.toThrow(`Endpoint returned ${status}: Overloaded`);
			await expect(failure).rejects.not.toBeInstanceOf(EndpointReplyError);
		}
	});

	it('throws a reply error on any other error event mid-stream', async () => {
		for (const error of [
			{ type: 'invalid_request_error', message: 'Bad' },
			{ type: 'constructor', message: 'Bad' },
			{ message: 'Bad' }
		]) {
			const http: HttpRequest = async () => sseResponse(errorMidStream(error));
			const failure = anthropicProvider.respond(req, conn, http);
			await expect(failure).rejects.toThrow(/Bad/);
			await expect(failure).rejects.toBeInstanceOf(EndpointReplyError);
		}
	});

	it('throws when the stream ends before any stop reason', async () => {
		const http: HttpRequest = async () =>
			sseResponse([
				start(),
				frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
				frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } })
			]);
		await expect(anthropicProvider.respond(req, conn, http)).rejects.toThrow(/before the reply/);
	});

	it('returns the reply when the stream ends after its stop reason without message_stop', async () => {
		// Some Anthropic-compatible endpoints close the body after message_delta;
		// the streaming chat path accepts that too.
		const http: HttpRequest = async () =>
			sseResponse([
				start(),
				frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
				frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } }),
				frame({ type: 'content_block_stop', index: 0 }),
				frame({
					type: 'message_delta',
					delta: { stop_reason: 'end_turn' },
					usage: { output_tokens: 2 }
				})
			]);
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result).toEqual({
			content: 'Hi',
			toolCalls: [],
			usage: { promptTokens: 9, completionTokens: 2 },
			finishReason: 'stop'
		});
	});

	it('merges cache usage from message_start with the totals on message_delta', async () => {
		// message_delta repeats the usage fields as running totals, with null for
		// any it does not report: a null must not wipe what message_start said, and
		// a reported value replaces it.
		const frames = [
			start({ input_tokens: 9, cache_creation_input_tokens: 40, cache_read_input_tokens: 100 }),
			frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
			frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }),
			frame({ type: 'content_block_stop', index: 0 }),
			...end('end_turn', {
				input_tokens: 9,
				cache_creation_input_tokens: null,
				cache_read_input_tokens: 150,
				output_tokens: 12
			})
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.usage).toEqual({
			promptTokens: 199,
			completionTokens: 12,
			cachedPromptTokens: 150,
			cacheWriteTokens: 40
		});
	});

	it('keeps the input count from message_start when message_delta reports it as 0', async () => {
		// Some compatible endpoints send 0 for the input side on message_delta.
		const frames = [
			start({ input_tokens: 9, cache_read_input_tokens: 100 }),
			frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
			frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }),
			frame({ type: 'content_block_stop', index: 0 }),
			...end('end_turn', { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 12 })
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.usage).toEqual({
			promptTokens: 109,
			completionTokens: 12,
			cachedPromptTokens: 100
		});
	});

	it('attaches what a failed stream was billed so far to the error it throws', async () => {
		const opening = [
			start({ input_tokens: 9, output_tokens: 1 }),
			frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
			frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Ha' } }),
			frame({ type: 'message_delta', delta: {}, usage: { output_tokens: 4 } })
		];
		const cases = [
			[...opening, frame({ type: 'error', error: { type: 'overloaded_error', message: 'x' } })],
			[
				...opening,
				frame({ type: 'error', error: { type: 'invalid_request_error', message: 'x' } })
			],
			opening
		];
		for (const frames of cases) {
			const http: HttpRequest = async () => sseResponse(frames);
			const err = await anthropicProvider.respond(req, conn, http).catch((e: unknown) => e);
			expect(err).toBeInstanceOf(Error);
			expect(billedUsage(err)).toEqual({ promptTokens: 9, completionTokens: 4 });
		}
	});

	it('carries the cache shares on what a failed stream was billed', async () => {
		const http: HttpRequest = async () =>
			sseResponse([
				start({
					input_tokens: 9,
					output_tokens: 1,
					cache_read_input_tokens: 100,
					cache_creation_input_tokens: 60,
					cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 40 }
				}),
				frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
				frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Ha' } }),
				frame({ type: 'error', error: { type: 'overloaded_error', message: 'x' } })
			]);
		const err = await anthropicProvider.respond(req, conn, http).catch((e: unknown) => e);
		expect(billedUsage(err)).toEqual({
			promptTokens: 169,
			completionTokens: 1,
			cachedPromptTokens: 100,
			cacheWriteTokens: 60,
			cacheWrite1hTokens: 40,
			estimated: true
		});
	});

	it('estimates the output of a failed stream that never reached message_delta', async () => {
		// The real API sends message_delta once, at the end, so a stream that
		// fails partway has only message_start's output count (about 1). The
		// text and tool input streamed so far stand in for it.
		const text = 'x'.repeat(40);
		const toolJson = '{"name":"Mira"}';
		const http: HttpRequest = async () =>
			sseResponse([
				start({ input_tokens: 9, output_tokens: 1 }),
				frame({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
				frame({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } }),
				frame({ type: 'content_block_stop', index: 1 }),
				frame({
					type: 'content_block_start',
					index: 2,
					content_block: { type: 'tool_use', id: 't1', name: 'find', input: {} }
				}),
				frame({
					type: 'content_block_delta',
					index: 2,
					delta: { type: 'input_json_delta', partial_json: toolJson }
				}),
				frame({ type: 'error', error: { type: 'overloaded_error', message: 'x' } })
			]);
		const err = await anthropicProvider.respond(req, conn, http).catch((e: unknown) => e);
		expect(billedUsage(err)).toEqual({
			promptTokens: 9,
			completionTokens: Math.ceil((text.length + toolJson.length) / 4),
			estimated: true
		});
	});

	it('bills a failed stream the output cap once thinking had started', async () => {
		// Current models stream thinking with its text omitted (a signature
		// only), yet bill every thinking token, so the streamed length says
		// nothing. The request's output cap is the most the attempt can cost.
		const http: HttpRequest = async () =>
			sseResponse([
				start({ input_tokens: 9, output_tokens: 1 }),
				frame({
					type: 'content_block_start',
					index: 0,
					content_block: { type: 'thinking', thinking: '' }
				}),
				frame({
					type: 'content_block_delta',
					index: 0,
					delta: { type: 'signature_delta', signature: 'sig' }
				}),
				frame({ type: 'error', error: { type: 'overloaded_error', message: 'x' } })
			]);
		const err = await anthropicProvider.respond(req, conn, http).catch((e: unknown) => e);
		expect(billedUsage(err)).toEqual({
			promptTokens: 9,
			completionTokens: req.maxTokens,
			estimated: true
		});
	});

	it('adds web search results to the input of a failed stream', async () => {
		// Search results are billed as input, but only message_delta's running
		// totals report them; a stream that fails first estimates them.
		const result = {
			type: 'web_search_tool_result',
			tool_use_id: 's1',
			content: [
				{
					type: 'web_search_result',
					url: 'http://x',
					title: 'T',
					encrypted_content: 'e'.repeat(400)
				}
			]
		};
		const http: HttpRequest = async () =>
			sseResponse([
				start({ input_tokens: 9, output_tokens: 1 }),
				frame({ type: 'content_block_start', index: 0, content_block: result }),
				frame({ type: 'content_block_stop', index: 0 }),
				frame({ type: 'error', error: { type: 'overloaded_error', message: 'x' } })
			]);
		const err = await anthropicProvider.respond(req, conn, http).catch((e: unknown) => e);
		expect(billedUsage(err)).toEqual({
			promptTokens: 9 + Math.ceil(JSON.stringify(result).length / 4),
			completionTokens: 1,
			estimated: true
		});
	});

	// Whether the live API repeats the input totals on message_delta after a web
	// search has not been checked against a real call. Both shapes are covered:
	// a finished stream whose message_delta leaves the input out still counts
	// the search results it streamed, as an estimate.
	const searchResult = {
		type: 'web_search_tool_result',
		tool_use_id: 's1',
		content: [
			{ type: 'web_search_result', url: 'http://x', title: 'T', encrypted_content: 'e'.repeat(400) }
		]
	};
	const searchTurn = (deltaUsage: Record<string, unknown>) => [
		start({ input_tokens: 9, output_tokens: 1 }),
		frame({
			type: 'content_block_start',
			index: 0,
			content_block: { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} }
		}),
		frame({ type: 'content_block_stop', index: 0 }),
		frame({ type: 'content_block_start', index: 1, content_block: searchResult }),
		frame({ type: 'content_block_stop', index: 1 }),
		frame({ type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } }),
		frame({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'ok' } }),
		frame({ type: 'content_block_stop', index: 2 }),
		...end('end_turn', deltaUsage)
	];

	it('takes the search results from message_delta when it reports the input', async () => {
		const http: HttpRequest = async () =>
			sseResponse(
				searchTurn({
					input_tokens: 2500,
					output_tokens: 5,
					server_tool_use: { web_search_requests: 1 }
				})
			);
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.usage).toEqual({
			promptTokens: 2500,
			completionTokens: 5,
			webSearchRequests: 1
		});
	});

	it('estimates the search results when message_delta leaves the input out', async () => {
		const http: HttpRequest = async () =>
			sseResponse(searchTurn({ output_tokens: 5, server_tool_use: { web_search_requests: 1 } }));
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.usage).toEqual({
			promptTokens: 9 + Math.ceil(JSON.stringify(searchResult).length / 4),
			completionTokens: 5,
			webSearchRequests: 1,
			estimated: true
		});
	});

	it('estimates the search results of a stream that failed after a message_delta with no input', async () => {
		const frames = searchTurn({ output_tokens: 5 });
		// Drop message_stop and end on an error instead.
		frames.splice(
			-1,
			1,
			frame({ type: 'error', error: { type: 'overloaded_error', message: 'x' } })
		);
		const http: HttpRequest = async () => sseResponse(frames);
		const err = await anthropicProvider.respond(req, conn, http).catch((e: unknown) => e);
		expect(billedUsage(err)).toEqual({
			promptTokens: 9 + Math.ceil(JSON.stringify(searchResult).length / 4),
			completionTokens: 5,
			// No usage report counted the search, so the call seen is billed.
			webSearchRequests: 1,
			estimated: true
		});
	});

	it('bills the searches of a stream that dropped before message_delta', async () => {
		// Everything up to the text block, then an error instead of message_delta.
		const frames = searchTurn({ output_tokens: 5 }).slice(0, 5);
		frames.push(frame({ type: 'error', error: { type: 'overloaded_error', message: 'x' } }));
		const http: HttpRequest = async () => sseResponse(frames);
		const err = await anthropicProvider.respond(req, conn, http).catch((e: unknown) => e);
		expect(billedUsage(err)).toMatchObject({ webSearchRequests: 1, estimated: true });
	});

	it('takes a reported count of 0 over the calls seen', async () => {
		const http: HttpRequest = async () =>
			sseResponse(
				searchTurn({
					input_tokens: 2500,
					output_tokens: 5,
					server_tool_use: { web_search_requests: 0 }
				})
			);
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.usage).toEqual({ promptTokens: 2500, completionTokens: 5 });
	});

	it('does not bill a search whose result came back as an error', async () => {
		const failed = {
			type: 'web_search_tool_result',
			tool_use_id: 's1',
			content: { type: 'web_search_tool_result_error', error_code: 'too_many_requests' }
		};
		const frames = searchTurn({ output_tokens: 5 }).slice(0, 3);
		frames.push(
			frame({ type: 'content_block_start', index: 1, content_block: failed }),
			frame({ type: 'error', error: { type: 'overloaded_error', message: 'x' } })
		);
		const http: HttpRequest = async () => sseResponse(frames);
		const err = await anthropicProvider.respond(req, conn, http).catch((e: unknown) => e);
		expect(billedUsage(err)).not.toHaveProperty('webSearchRequests');
	});

	it('bills the searches seen when a finished stream reports none', async () => {
		const http: HttpRequest = async () =>
			sseResponse(searchTurn({ input_tokens: 2500, output_tokens: 5 }));
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.usage).toEqual({
			promptTokens: 2500,
			completionTokens: 5,
			webSearchRequests: 1,
			estimated: true
		});
	});

	it('estimates a failed stream whose thinking streamed text from the characters', async () => {
		const thinking = 'y'.repeat(20);
		const http: HttpRequest = async () =>
			sseResponse([
				start({ input_tokens: 9, output_tokens: 1 }),
				frame({
					type: 'content_block_start',
					index: 0,
					content_block: { type: 'thinking', thinking: '' }
				}),
				frame({
					type: 'content_block_delta',
					index: 0,
					delta: { type: 'thinking_delta', thinking }
				}),
				frame({ type: 'error', error: { type: 'overloaded_error', message: 'x' } })
			]);
		const err = await anthropicProvider.respond(req, conn, http).catch((e: unknown) => e);
		expect(billedUsage(err)).toEqual({
			promptTokens: 9,
			completionTokens: thinking.length / 4,
			estimated: true
		});
	});

	it('estimates a finished thinking reply with no output count from the characters', async () => {
		// Only a failed attempt can have unseen thinking still billed; a
		// finished reply is never booked at the output cap.
		const text = 'x'.repeat(8);
		const http: HttpRequest = async () =>
			sseResponse([
				start({ input_tokens: 9, output_tokens: 1 }),
				frame({
					type: 'content_block_start',
					index: 0,
					content_block: { type: 'thinking', thinking: '' }
				}),
				frame({ type: 'content_block_stop', index: 0 }),
				frame({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
				frame({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } }),
				frame({ type: 'content_block_stop', index: 1 }),
				...end('end_turn', {})
			]);
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.usage).toEqual({
			promptTokens: 9,
			completionTokens: text.length / 4,
			estimated: true
		});
	});

	it('retries the timeout and rate limit errors a stream can send', async () => {
		for (const [type, status] of [
			['timeout_error', 504],
			['rate_limit_error', 429]
		] as const) {
			const http: HttpRequest = async () =>
				sseResponse([start(), frame({ type: 'error', error: { type, message: 'x' } })]);
			const err = await anthropicProvider.respond(req, conn, http).catch((e: unknown) => e);
			expect((err as Error).message).toContain(`Endpoint returned ${status}`);
		}
	});

	it('takes an output count sent as a string', async () => {
		const http: HttpRequest = async () =>
			sseResponse([
				start({ input_tokens: 9, output_tokens: 1 }),
				frame({
					type: 'content_block_start',
					index: 0,
					content_block: { type: 'thinking', thinking: '' }
				}),
				frame({ type: 'content_block_stop', index: 0 }),
				...end('end_turn', { output_tokens: '7' })
			]);
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.usage).toEqual({ promptTokens: 9, completionTokens: 7 });
	});

	it('estimates the output of a finished stream whose message_delta reports none', async () => {
		// Some compatible endpoints end with a stop reason and no output count,
		// leaving message_start's placeholder.
		const text = 'x'.repeat(40);
		const http: HttpRequest = async () =>
			sseResponse([
				start({ input_tokens: 9, output_tokens: 1 }),
				frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
				frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
				frame({ type: 'content_block_stop', index: 0 }),
				...end('end_turn', {})
			]);
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.usage).toEqual({
			promptTokens: 9,
			completionTokens: text.length / 4,
			estimated: true
		});
	});

	it('attaches no usage to a failure before message_start', async () => {
		const http: HttpRequest = async () =>
			sseResponse([frame({ type: 'error', error: { type: 'overloaded_error', message: 'x' } })]);
		const err = await anthropicProvider.respond(req, conn, http).catch((e: unknown) => e);
		expect(billedUsage(err)).toBeUndefined();
	});

	it('assembles web search blocks and citations, kept verbatim for a thinking tool turn', async () => {
		const citation = {
			type: 'web_search_result_location',
			url: 'http://x',
			title: 'Waterdeep',
			encrypted_index: 'enc',
			cited_text: 'on the Sword Coast'
		};
		const frames = [
			start(),
			frame({
				type: 'content_block_start',
				index: 0,
				content_block: { type: 'thinking', thinking: '' }
			}),
			frame({
				type: 'content_block_delta',
				index: 0,
				delta: { type: 'thinking_delta', thinking: 'Search it.' }
			}),
			frame({
				type: 'content_block_delta',
				index: 0,
				delta: { type: 'signature_delta', signature: 'sig' }
			}),
			frame({ type: 'content_block_stop', index: 0 }),
			frame({
				type: 'content_block_start',
				index: 1,
				content_block: { type: 'server_tool_use', id: 'srv1', name: 'web_search', input: {} }
			}),
			frame({
				type: 'content_block_delta',
				index: 1,
				delta: { type: 'input_json_delta', partial_json: '{"query":"Waterdeep"}' }
			}),
			frame({ type: 'content_block_stop', index: 1 }),
			frame({
				type: 'content_block_start',
				index: 2,
				content_block: {
					type: 'web_search_tool_result',
					tool_use_id: 'srv1',
					content: [{ type: 'web_search_result', title: 'Waterdeep', url: 'http://x' }]
				}
			}),
			frame({ type: 'content_block_stop', index: 2 }),
			frame({
				type: 'content_block_start',
				index: 3,
				content_block: { type: 'text', text: '', citations: [] }
			}),
			frame({
				type: 'content_block_delta',
				index: 3,
				delta: { type: 'citations_delta', citation }
			}),
			frame({
				type: 'content_block_delta',
				index: 3,
				delta: { type: 'text_delta', text: 'It is on the Sword Coast.' }
			}),
			frame({ type: 'content_block_stop', index: 3 }),
			frame({
				type: 'content_block_start',
				index: 4,
				content_block: { type: 'tool_use', id: 'tu1', name: 'find_entity', input: {} }
			}),
			frame({
				type: 'content_block_delta',
				index: 4,
				delta: { type: 'input_json_delta', partial_json: '{"name":"Waterdeep"}' }
			}),
			frame({ type: 'content_block_stop', index: 4 }),
			...end('tool_use')
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const result = await anthropicProvider.respond(
			{ ...req, webSearch: true, tuning: { thinking: true } },
			conn,
			http
		);
		// Only Codex's own tool is a call to run; the search stays the provider's.
		expect(result.content).toBe('It is on the Sword Coast.');
		expect(result.toolCalls).toEqual([
			{ id: 'tu1', name: 'find_entity', arguments: '{"name":"Waterdeep"}' }
		]);
		expect(result.raw).toEqual([
			{ type: 'thinking', thinking: 'Search it.', signature: 'sig' },
			{ type: 'server_tool_use', id: 'srv1', name: 'web_search', input: { query: 'Waterdeep' } },
			{
				type: 'web_search_tool_result',
				tool_use_id: 'srv1',
				content: [{ type: 'web_search_result', title: 'Waterdeep', url: 'http://x' }]
			},
			{ type: 'text', text: 'It is on the Sword Coast.', citations: [citation] },
			{ type: 'tool_use', id: 'tu1', name: 'find_entity', input: { name: 'Waterdeep' } }
		]);
	});

	it('keeps a redacted thinking block intact ahead of a tool call', async () => {
		const frames = [
			start(),
			frame({
				type: 'content_block_start',
				index: 0,
				content_block: { type: 'redacted_thinking', data: 'opaque-blob' }
			}),
			frame({ type: 'content_block_stop', index: 0 }),
			frame({
				type: 'content_block_start',
				index: 1,
				content_block: { type: 'tool_use', id: 'tu1', name: 'list_scenes', input: {} }
			}),
			frame({ type: 'content_block_stop', index: 1 }),
			...end('tool_use')
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.toolCalls).toEqual([{ id: 'tu1', name: 'list_scenes', arguments: '{}' }]);
		expect(result.raw).toEqual([
			{ type: 'redacted_thinking', data: 'opaque-blob' },
			{ type: 'tool_use', id: 'tu1', name: 'list_scenes', input: {} }
		]);
	});

	it('reads a JSON reply that arrives without a content type', async () => {
		const text = JSON.stringify({
			content: [{ type: 'text', text: 'plain' }],
			stop_reason: 'end_turn'
		});
		const http: HttpRequest = async () => ({
			status: 200,
			headers: {},
			body: encode([text]),
			text: async () => text
		});
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.content).toBe('plain');
		expect(result.finishReason).toBe('stop');
	});

	it('fails clearly on a 2xx that is neither a stream nor JSON', async () => {
		// A captive portal or a misrouted proxy answering with a web page.
		const html = '<html><body>Sign in to the network</body></html>';
		const http: HttpRequest = async () => ({
			status: 200,
			headers: { 'content-type': 'text/html; charset=utf-8' },
			body: encode([html]),
			text: async () => html
		});
		const failure = anthropicProvider.respond(req, conn, http);
		await expect(failure).rejects.toBeInstanceOf(EndpointReplyError);
		await expect(failure).rejects.toThrow(/text\/html.*Sign in to the network/);
	});
});

describe('anthropicProvider.chatStream', () => {
	it('parses text deltas, usage, and the message_stop terminator', async () => {
		const frames = [
			'event: message_start\n',
			'data: {"type":"message_start","message":{"usage":{"input_tokens":9}}}\n',
			'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}\n',
			'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"x"}}\n',
			'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}\n',
			'data: {"type":"message_delta","delta":{},"usage":{"output_tokens":2}}\n',
			'data: {"type":"message_stop"}\n'
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const events = await drain(
			anthropicProvider.chatStream({ model: 'claude-x', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(events).toEqual([
			{ type: 'token', text: 'Hel' },
			{ type: 'token', text: 'lo' },
			{ type: 'usage', usage: { promptTokens: 9, completionTokens: 2 } },
			{ type: 'done' }
		]);
	});

	it('takes the running input totals from message_delta, like the buffered path (#1274)', async () => {
		// Web search results are billed as input and only show in message_delta's
		// running totals. A null or a 0 there must not wipe message_start's count.
		const data = (obj: unknown) => `data: ${JSON.stringify(obj)}\n`;
		const frames = [
			data({
				type: 'message_start',
				message: {
					usage: {
						input_tokens: 9,
						cache_creation_input_tokens: 40,
						cache_read_input_tokens: 100,
						cache_creation: { ephemeral_1h_input_tokens: 40 }
					}
				}
			}),
			data({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } }),
			data({
				type: 'message_delta',
				delta: { stop_reason: 'end_turn' },
				usage: {
					input_tokens: 2500,
					cache_creation_input_tokens: null,
					cache_read_input_tokens: 0,
					output_tokens: 12,
					server_tool_use: { web_search_requests: 1 }
				}
			}),
			data({ type: 'message_stop' })
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const events = await drain(
			anthropicProvider.chatStream({ model: 'claude-x', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(events).toEqual([
			{ type: 'token', text: 'ok' },
			{
				type: 'usage',
				usage: {
					promptTokens: 2640,
					completionTokens: 12,
					cachedPromptTokens: 100,
					cacheWriteTokens: 40,
					cacheWrite1hTokens: 40,
					webSearchRequests: 1
				}
			},
			{ type: 'done', finishReason: 'stop' }
		]);
	});

	it('estimates the search results when message_delta leaves the input out', async () => {
		const data = (obj: unknown) => `data: ${JSON.stringify(obj)}\n`;
		const result = {
			type: 'web_search_tool_result',
			tool_use_id: 's1',
			content: [{ type: 'web_search_result', url: 'http://x', encrypted_content: 'e'.repeat(400) }]
		};
		const frames = [
			data({ type: 'message_start', message: { usage: { input_tokens: 9 } } }),
			data({ type: 'content_block_start', index: 0, content_block: result }),
			data({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } }),
			data({
				type: 'message_delta',
				delta: { stop_reason: 'end_turn' },
				usage: { output_tokens: 12, server_tool_use: { web_search_requests: 1 } }
			}),
			data({ type: 'message_stop' })
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const events = await drain(
			anthropicProvider.chatStream({ model: 'claude-x', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(events).toContainEqual({
			type: 'usage',
			usage: {
				promptTokens: 9 + Math.ceil(JSON.stringify(result).length / 4),
				completionTokens: 12,
				webSearchRequests: 1,
				estimated: true
			}
		});
	});

	it('bills the searches of a stream that dropped before message_delta', async () => {
		const data = (obj: unknown) => `data: ${JSON.stringify(obj)}\n`;
		const frames = [
			data({ type: 'message_start', message: { usage: { input_tokens: 9 } } }),
			data({
				type: 'content_block_start',
				index: 0,
				content_block: { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} }
			}),
			data({
				type: 'content_block_start',
				index: 1,
				content_block: { type: 'server_tool_use', id: 's2', name: 'web_search', input: {} }
			}),
			data({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } })
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const events = await drain(
			anthropicProvider.chatStream({ model: 'claude-x', messages: [], maxTokens: 16 }, conn, http)
		);
		const usage = events.find((event) => event.type === 'usage');
		expect(usage).toMatchObject({ usage: { webSearchRequests: 2, estimated: true } });
	});

	it('does not bill a streamed search whose result came back as an error before the drop', async () => {
		const data = (obj: unknown) => `data: ${JSON.stringify(obj)}\n`;
		const frames = [
			data({ type: 'message_start', message: { usage: { input_tokens: 9 } } }),
			data({
				type: 'content_block_start',
				index: 0,
				content_block: { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} }
			}),
			data({
				type: 'content_block_start',
				index: 1,
				content_block: {
					type: 'web_search_tool_result',
					tool_use_id: 's1',
					content: { type: 'web_search_tool_result_error', error_code: 'too_many_requests' }
				}
			}),
			data({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } })
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const events = await drain(
			anthropicProvider.chatStream({ model: 'claude-x', messages: [], maxTokens: 16 }, conn, http)
		);
		const usage = events.find((event) => event.type === 'usage');
		expect(usage).toMatchObject({ usage: { promptTokens: expect.any(Number), estimated: true } });
		expect(usage).not.toHaveProperty('usage.webSearchRequests');
	});

	it('carries a max_tokens stop reason on the done frame as length', async () => {
		const frames = [
			'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}\n',
			'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n',
			'data: {"type":"message_stop"}\n'
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const events = await drain(
			anthropicProvider.chatStream({ model: 'claude-x', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(events).toEqual([
			{ type: 'token', text: 'Hi' },
			{ type: 'done', finishReason: 'length' }
		]);
	});

	it('ends a stream cut off before its stop reason with an error', async () => {
		const frames = [
			'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}\n'
		];
		const http: HttpRequest = async () => sseResponse(frames);
		const events = await drain(
			anthropicProvider.chatStream({ model: 'claude-x', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(events).toEqual([
			{ type: 'token', text: 'Hi' },
			{ type: 'error', message: 'The connection closed before the reply finished.' }
		]);
	});

	it('surfaces a streamed error frame as an error event', async () => {
		const frames = ['data: {"type":"error","error":{"message":"overloaded"}}\n'];
		const http: HttpRequest = async () => sseResponse(frames);
		const events = await drain(
			anthropicProvider.chatStream({ model: 'claude-x', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(events).toEqual([{ type: 'error', message: 'overloaded' }]);
	});

	it('emits a single error event on a non-2xx status', async () => {
		const http: HttpRequest = async () => jsonResponse(529, { error: 'overloaded' });
		const events = await drain(
			anthropicProvider.chatStream({ model: 'claude-x', messages: [], maxTokens: 16 }, conn, http)
		);
		expect(events).toHaveLength(1);
		expect(events[0].type).toBe('error');
	});
});

describe('anthropicProvider.listModels', () => {
	it('lists model ids, de-duplicated and sorted', async () => {
		let calledUrl = '';
		const http: HttpRequest = async (url) => {
			calledUrl = url;
			return jsonResponse(200, {
				data: [{ id: 'claude-b' }, { id: 'claude-a' }, { id: 'claude-b' }]
			});
		};
		const models = await anthropicProvider.listModels(conn, http);
		expect(calledUrl).toBe('https://api.anthropic.com/v1/models?limit=1000');
		expect(models).toEqual([{ id: 'claude-a' }, { id: 'claude-b' }]);
	});

	it("reads each model's context window from max_input_tokens", async () => {
		const http: HttpRequest = async () =>
			jsonResponse(200, {
				data: [
					{ id: 'claude-sonnet-5-5', max_input_tokens: 1000000 },
					{ id: 'claude-old', max_input_tokens: null }
				]
			});
		expect(await anthropicProvider.listModels(conn, http)).toEqual([
			{ id: 'claude-old' },
			{ id: 'claude-sonnet-5-5', contextLength: 1000000 }
		]);
	});

	it('throws on a non-2xx status', async () => {
		const http: HttpRequest = async () => jsonResponse(401, { error: 'unauthorized' });
		await expect(anthropicProvider.listModels(conn, http)).rejects.toThrow();
	});
});

describe('anthropicProvider review follow-ups', () => {
	const req = { model: 'claude-x', messages: [], maxTokens: 16 };
	const frame = (obj: unknown) => `event: x\ndata: ${JSON.stringify(obj)}\n\n`;
	const start = frame({
		type: 'message_start',
		message: { usage: { input_tokens: 9, output_tokens: 1 } }
	});
	const thinkingOpen = [
		frame({
			type: 'content_block_start',
			index: 0,
			content_block: { type: 'thinking', thinking: '' }
		}),
		frame({
			type: 'content_block_delta',
			index: 0,
			delta: { type: 'signature_delta', signature: 's' }
		})
	];
	const end = (stop_reason: string, usage: Record<string, unknown> = { output_tokens: 5 }) => [
		frame({ type: 'message_delta', delta: { stop_reason }, usage }),
		frame({ type: 'message_stop' })
	];
	const toolCall = (json: string) => [
		frame({
			type: 'content_block_start',
			index: 1,
			content_block: { type: 'tool_use', id: 'tu1', name: 'get_scene', input: {} }
		}),
		frame({
			type: 'content_block_delta',
			index: 1,
			delta: { type: 'input_json_delta', partial_json: json }
		}),
		frame({ type: 'content_block_stop', index: 1 })
	];

	function abortingBody(frames: string[], abort?: () => void): AsyncIterable<Uint8Array> {
		const encoder = new TextEncoder();
		return {
			async *[Symbol.asyncIterator]() {
				for (const part of frames) yield encoder.encode(part);
				abort?.();
				throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
			}
		};
	}

	// The body of a request whose signal is aborted partway, with the reason given.
	function abortedPartway(controller: AbortController, reason?: unknown): HttpRequest {
		return async () => ({
			...sseResponse([]),
			body: abortingBody([start, ...thinkingOpen], () => controller.abort(reason))
		});
	}

	it('does not bill a thinking stream the writer stopped at the output cap (#1127)', async () => {
		const controller = new AbortController();
		const err = await anthropicProvider
			.respond(req, conn, abortedPartway(controller, new WriterStopError()), controller.signal)
			.catch((e: unknown) => e);
		expect((err as Error).name).toBe('AbortError');
		expect(billedUsage(err)).toEqual({ promptTokens: 9, completionTokens: 1, estimated: true });
	});

	it('bills at the output cap when a job expired or the worker shut down', async () => {
		// pg-boss aborts job.signal for both, and a retry carries the job's spend.
		const controller = new AbortController();
		const err = await anthropicProvider
			.respond(req, conn, abortedPartway(controller), controller.signal)
			.catch((e: unknown) => e);
		expect(billedUsage(err)?.completionTokens).toBe(16);

		const claimLost = new AbortController();
		const lost = await anthropicProvider
			.respond(req, conn, abortedPartway(claimLost, new Error('claim lost')), claimLost.signal)
			.catch((e: unknown) => e);
		expect(billedUsage(lost)?.completionTokens).toBe(16);
	});

	it('bills at the output cap for an abort with no signal behind it', async () => {
		const http: HttpRequest = async () => ({
			...sseResponse([]),
			body: abortingBody([start, ...thinkingOpen])
		});
		const err = await anthropicProvider.respond(req, conn, http).catch((e: unknown) => e);
		expect(billedUsage(err)?.completionTokens).toBe(16);
	});

	it('reads the web search count from the usage report (#1104)', async () => {
		const http: HttpRequest = async () =>
			sseResponse([
				start,
				...end('end_turn', { output_tokens: 5, server_tool_use: { web_search_requests: 2 } })
			]);
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.usage).toEqual({ promptTokens: 9, completionTokens: 5, webSearchRequests: 2 });

		const json: HttpRequest = async () =>
			jsonResponse(200, {
				content: [],
				usage: { input_tokens: 3, output_tokens: 4, server_tool_use: { web_search_requests: 1 } }
			});
		expect((await anthropicProvider.respond(req, conn, json)).usage).toEqual({
			promptTokens: 3,
			completionTokens: 4,
			webSearchRequests: 1
		});
	});

	it('joins an event split over several data lines (#1074)', async () => {
		const text = JSON.stringify({
			type: 'content_block_delta',
			index: 0,
			delta: { type: 'text_delta', text: 'Hello' }
		});
		const cut = text.indexOf('"delta"');
		const split = `event: content_block_delta\ndata: ${text.slice(0, cut)}\ndata: ${text.slice(cut)}\n\n`;
		const http: HttpRequest = async () =>
			sseResponse([
				start,
				frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
				split,
				frame({ type: 'content_block_stop', index: 0 }),
				...end('end_turn')
			]);
		expect((await anthropicProvider.respond(req, conn, http)).content).toBe('Hello');

		const streamed: HttpRequest = async () => sseResponse([start, split, ...end('end_turn')]);
		const events = await drain(anthropicProvider.chatStream(req, conn, streamed));
		expect(events[0]).toEqual({ type: 'token', text: 'Hello' });
	});

	it('joins an event split over hundreds of lines, with or without its blank line', async () => {
		const delta = {
			type: 'content_block_delta',
			index: 0,
			delta: { type: 'text_delta', text: 'Hello' },
			extra: Array.from({ length: 300 }, (_, i) => ({ i }))
		};
		const split = JSON.stringify(delta, null, 1)
			.split('\n')
			.map((line) => `data: ${line}\n`)
			.join('');
		for (const frames of [
			[start, `${split}\n`, ...end('end_turn')],
			[start, split]
		]) {
			const http: HttpRequest = async () => sseResponse(frames);
			const events = await drain(anthropicProvider.chatStream(req, conn, http));
			expect(events[0]).toEqual({ type: 'token', text: 'Hello' });
		}
	});

	it('reads a stream sent without an event-stream content type (#1085)', async () => {
		for (const type of ['', 'text/plain; charset=utf-8', 'application/octet-stream']) {
			const frames = [
				start,
				frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
				frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } }),
				frame({ type: 'content_block_stop', index: 0 }),
				...end('end_turn')
			];
			const http: HttpRequest = async () => ({
				...sseResponse(frames),
				headers: (type ? { 'content-type': type } : {}) as Record<string, string>
			});
			const result = await anthropicProvider.respond(req, conn, http);
			expect(result).toMatchObject({ content: 'Hi', finishReason: 'stop' });
		}
	});

	it('passes broken tool input through as a malformed call, not empty arguments (#1094)', async () => {
		const http: HttpRequest = async () =>
			sseResponse([start, ...toolCall('{"sceneId": oops}'), ...end('tool_use')]);
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result.toolCalls).toEqual([
			{ id: 'tu1', name: 'get_scene', arguments: '{"sceneId": oops}' }
		]);
	});

	it('keeps a paused turn whole so it can be resumed (#1083)', async () => {
		const blocks = [
			{ type: 'text', text: 'Checking.' },
			{ type: 'server_tool_use', id: 'st1', name: 'web_search', input: { query: 'q' } }
		];
		const http: HttpRequest = async () =>
			jsonResponse(200, { content: blocks, stop_reason: 'pause_turn' });
		const result = await anthropicProvider.respond(req, conn, http);
		expect(result).toMatchObject({ content: 'Checking.', finishReason: 'paused', raw: blocks });
	});

	it('emits the billed usage, estimated, for a chat stream the writer stopped', async () => {
		const http: HttpRequest = async () => ({
			...sseResponse([]),
			body: abortingBody([
				start,
				frame({
					type: 'content_block_delta',
					index: 0,
					delta: { type: 'thinking_delta', thinking: 'abcd' }
				}),
				frame({
					type: 'content_block_delta',
					index: 1,
					delta: { type: 'text_delta', text: 'efgh' }
				})
			])
		});
		const events: StreamEvent[] = [];
		const err = await (async () => {
			for await (const event of anthropicProvider.chatStream(req, conn, http)) events.push(event);
		})().catch((e: unknown) => e);
		expect((err as Error).name).toBe('AbortError');
		// The thinking it streamed counts too: it is billed as output.
		expect(events).toEqual([
			{ type: 'token', text: 'efgh' },
			{ type: 'usage', usage: { promptTokens: 9, completionTokens: 2, estimated: true } }
		]);
	});

	it('emits the billed usage, estimated, ahead of a streamed error (#1102)', async () => {
		const http: HttpRequest = async () =>
			sseResponse([
				start,
				frame({
					type: 'content_block_delta',
					index: 0,
					delta: { type: 'text_delta', text: 'abcdefgh' }
				}),
				frame({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } })
			]);
		const events = await drain(anthropicProvider.chatStream(req, conn, http));
		expect(events).toEqual([
			{ type: 'token', text: 'abcdefgh' },
			{ type: 'usage', usage: { promptTokens: 9, completionTokens: 2, estimated: true } },
			{ type: 'error', message: 'busy' }
		]);
	});
});
