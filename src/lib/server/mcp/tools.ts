import { isUuid } from '../../slug.ts';
import type { McpPermission } from '../../mcp-access.ts';
import type { Database } from '../auth.ts';
import { logEvent } from '../log.ts';
import { refundSlidingRateLimit, slidingRateLimit } from '../rate-limit.ts';
import { dispatchToolCall, ownsUniverse } from '../llm/tools/dispatch.ts';
import { TOOLS, type ToolDef } from '../llm/tools/registry.ts';
import type { EmbedDeps } from '../llm/embeddings/embed.ts';
import type { ImagePart } from '../llm/providers/types.ts';
import type { AssetObjectStore } from '../assets.ts';
import { PASSAGE_SEARCH_TOOL, PASSAGES_BUSY } from '../llm/tools/passages.ts';
import {
	MAX_NOTES_WAITING_PER_SCENE,
	PASSAGE_CALLS_PER_MINUTE,
	PASSAGE_EMBED_TIMEOUT_MS,
	PASSAGE_CALLS_PER_MINUTE_PER_USER,
	READ_CALLS_PER_MINUTE,
	READ_CALLS_PER_MINUTE_PER_USER,
	SCENE_BODY_MAX_CHARS,
	STAGING_CALLS_PER_MINUTE,
	STAGING_CALLS_PER_MINUTE_PER_USER,
	TOOL_RESULT_MAX_CHARS
} from './constants.ts';
import { GateBusyError, passageGate, readGate, stagingGate } from './call-gate.ts';
import {
	CARD_TOOLS,
	CARD_TURNED_OFF,
	callCardTool,
	cardTool,
	PASS_CARD_URI,
	type CardTool
} from './pass-card.ts';
import { credentialLive, grantPermits, type BearerIdentity } from './oauth.ts';
import { mcpInstanceEnabled } from './settings.ts';

// The shared toolbox as an outside app sees it. The catalogue and the handlers
// are the Assistant's own (llm/tools); this module only decides which of them
// a connection is offered, turns the universe from something the open page
// supplies into an argument, and checks that universe against the connected
// writer on every call. There is no turn here to check it once for.

export type McpTool = {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	readOnly: boolean;
	// For the guided pass card's tools: the card they show, and who may call
	// them (see pass-card.ts).
	ui?: { resourceUri: string; visibility: CardTool['visibility'] };
};

// What a tool needs the connection to have been allowed.
const PERMISSION_FOR: Record<ToolDef['kind'], McpPermission> = { read: 'read', write: 'suggest' };

// The one tool that works without a universe: it is how the others' universe
// ids are found.
const NO_UNIVERSE = new Set(['list_universes']);

const UNIVERSE_ARGUMENT = {
	type: 'string',
	description: 'The id of the universe to work in, from list_universes.'
};

// The same answer whether the universe is missing, in the trash or another
// writer's, so the answer says nothing about what exists.
export const NO_UNIVERSE_RESULT = 'No universe with that id.';

// Arguments a tool takes on this surface only. In the app the open page (or
// the run that called the tool) fixes the thread, the suggestion, the pattern
// note and the edit being followed up. An app has no page, so it names them;
// the dispatcher checks each against the connected writer and the app's own
// notes (reachableStory, appEditLink).
type ExtraArgument = { name: string; description: string; required: boolean };
const EXTRA_ARGUMENTS: Record<string, ExtraArgument[]> = {
	reply_in_thread: [
		{
			name: 'threadId',
			description:
				'The id of the review thread to reply in: a note of yours, or the threadId of one of your edits from get_review_note. You can reply once the writer has written there, and then wait for them again.',
			required: true
		}
	],
	update_suggestion: [
		{
			name: 'suggestionId',
			description:
				"The id of your own pending suggestion to revise. Revise only after the writer has answered in its discussion (the edit's threadId in get_review_note).",
			required: true
		}
	],
	suggest_edit: [
		{
			name: 'patternNoteId',
			description:
				'Optional: the id of a note of yours to add this edit to, so the writer meets it when working through that note: a pattern note, or a note whose discussion asked for this edit (for an edit asked for in the discussion of one of your pattern-note edits, that pattern note).',
			required: false
		},
		{
			name: 'followsSuggestionId',
			description:
				'Optional: the id of an accepted edit in a pattern note of yours, when this edit fixes something that change left awkward. The edit must then sit in the changed paragraph or the one before or after it, and each accepted edit takes one follow-up.',
			required: false
		}
	]
};

// The tools a connection is offered: every read tool, and the staging tools
// when the writer allowed suggestions. The tools that need the search index
// come only when one of the writer's universes has one that can answer
// (passageSearchReady); the tool still checks the universe it is called on.
export type OfferOptions = { passageSearch?: boolean };
function offered(
	tool: ToolDef,
	permissions: readonly McpPermission[],
	opts: OfferOptions = {}
): boolean {
	if (tool.needsIndex && !opts.passageSearch) return false;
	return permissions.includes(PERMISSION_FOR[tool.kind]);
}

function inputSchema(tool: ToolDef): Record<string, unknown> {
	if (NO_UNIVERSE.has(tool.name)) return tool.parameters;
	const parameters = tool.parameters as { properties?: object; required?: string[] };
	const extras = EXTRA_ARGUMENTS[tool.name] ?? [];
	return {
		...tool.parameters,
		properties: {
			universeId: UNIVERSE_ARGUMENT,
			...parameters.properties,
			...Object.fromEntries(
				extras.map((extra) => [extra.name, { type: 'string', description: extra.description }])
			)
		},
		required: [
			'universeId',
			...extras.filter((extra) => extra.required).map((extra) => extra.name),
			...(parameters.required ?? [])
		]
	};
}

// The card only opens the app's own notes, so it needs the suggest permission
// as well as apply.
function cardAllowed(permissions: readonly McpPermission[]): boolean {
	return permissions.includes('apply') && permissions.includes('suggest');
}

export function mcpTools(
	permissions: readonly McpPermission[],
	opts: OfferOptions = {}
): McpTool[] {
	const shared = TOOLS.filter((tool) => offered(tool, permissions, opts)).map((tool) => ({
		name: tool.name,
		description: tool.description,
		inputSchema: inputSchema(tool),
		readOnly: tool.kind === 'read'
	}));
	if (!cardAllowed(permissions)) return shared;
	return [
		...shared,
		...CARD_TOOLS.map((tool) => ({
			name: tool.name,
			description: tool.description,
			inputSchema: tool.inputSchema,
			readOnly: tool.kind === 'read',
			ui: { resourceUri: PASS_CARD_URI, visibility: tool.visibility }
		}))
	];
}

export type McpToolResult = {
	text: string;
	isError: boolean;
	// What the guided pass card reads (see pass-card.ts).
	structured?: Record<string, unknown>;
	meta?: Record<string, unknown>;
	// An image to send after the text (get_entity_image).
	image?: ImagePart;
};

// The MCP content of a result: its text, then the image when it carries one.
export function mcpContent(result: McpToolResult) {
	return [
		{ type: 'text' as const, text: result.text },
		...(result.image
			? [{ type: 'image' as const, data: result.image.data, mimeType: result.image.mediaType }]
			: [])
	];
}

// A result that would not fit is cut with a note, so the client does not cut
// it silently somewhere else.
function capped(text: string): string {
	if (text.length <= TOOL_RESULT_MAX_CHARS) return text;
	return `${text.slice(0, TOOL_RESULT_MAX_CHARS)}\n...(truncated: showing the first ${TOOL_RESULT_MAX_CHARS} of ${text.length} characters)`;
}

// Runs one tool call for the writer the credential resolved to. Nothing in
// the arguments can name another writer: the user id comes from the identity
// alone, and a universe id is only used once it is known to be theirs.
export async function callMcpTool(
	db: Database,
	identity: BearerIdentity,
	name: string,
	args: Record<string, unknown>,
	// Where this Codex is reached, for links in results.
	origin: string,
	// Test seams for the embeddings request search_passages sends, and for
	// where get_entity_image reads images.
	deps: { embeddings?: EmbedDeps; embedTimeoutMs?: number; assetStore?: AssetObjectStore } = {}
): Promise<McpToolResult> {
	const log = (outcome: string) =>
		logEvent('info', 'mcp.tool', {
			userId: identity.userId,
			grantId: identity.grantId,
			client: identity.client.host,
			tool: name,
			outcome
		});
	const refuse = (outcome: string, text: string): McpToolResult => {
		log(outcome);
		return { text, isError: true };
	};

	const shared = TOOLS.find((entry) => entry.name === name);
	const card = shared ? undefined : cardTool(name);
	const tool = shared ?? card;
	if (
		!tool ||
		// Passage search answers for itself, per universe, when there is no
		// index there (see searchPassages).
		(shared && !offered(shared, identity.permissions, { passageSearch: true })) ||
		(card && !cardAllowed(identity.permissions))
	) {
		return refuse('unknown_tool', `Unknown tool: ${name}.`);
	}
	// What the grant must still hold when a call that waited its turn runs:
	// connecting the app again changes the grant's permissions in place.
	const needed: McpPermission[] = shared ? [PERMISSION_FOR[shared.kind]] : ['apply', 'suggest'];

	// Staging has its own, tighter budget, so a burst of reads cannot be spent
	// on notes and a burst of notes does not stop the app reading. The card's
	// accepts have the staging limits on a budget of their own, so a writer
	// working through a note is not held up by the app staging notes.
	const windowMs = 60 * 1000;
	const staging = tool.kind === 'write';
	// Passage search sends each query to the writer's paid embeddings model,
	// so it has a budget of its own too.
	const passages = name === PASSAGE_SEARCH_TOOL;
	const budget = card && staging ? 'card' : passages ? 'passages' : tool.kind;
	const perGrant = staging
		? STAGING_CALLS_PER_MINUTE
		: passages
			? PASSAGE_CALLS_PER_MINUTE
			: READ_CALLS_PER_MINUTE;
	const perUser = staging
		? STAGING_CALLS_PER_MINUTE_PER_USER
		: passages
			? PASSAGE_CALLS_PER_MINUTE_PER_USER
			: READ_CALLS_PER_MINUTE_PER_USER;
	const now = performance.now();
	const budgets = [
		[`mcp:${budget}:grant:${identity.grantId}`, perGrant],
		[`mcp:${budget}:user:${identity.userId}`, perUser]
	] as const;
	const limits = budgets.map(([key, limit]) => slidingRateLimit(key, limit, windowMs, now));
	// A call turned away before it did anything (by the other budget, or a
	// full queue) does not count against either.
	const refund = () =>
		budgets.forEach(([key], index) => {
			if (limits[index].allowed) refundSlidingRateLimit(key, now);
		});
	const blocked = limits.find((limit) => !limit.allowed);
	if (blocked) {
		refund();
		return refuse(
			'rate_limited',
			`Too many calls. Wait ${blocked.retryAfterSeconds} seconds and try again.`
		);
	}

	// What the app is told when a call fails, whatever failed. The log names
	// the tool and the database's error code and nothing else: a database
	// error's message is the statement and the values bound to it, which are
	// the writer's prose.
	const failed = (code: string | undefined): McpToolResult => {
		logEvent('error', 'mcp.tool_failed', { tool: name, grantId: identity.grantId, code });
		return { text: 'The tool failed. Try again.', isError: true };
	};

	// waited: the call waited for its place, during which the app may have
	// been disconnected or access for outside apps turned off. The endpoint
	// checked both before the call queued; they are checked again here, as
	// stillAllowed does for a staging call.
	// The universe run() checked, for building the pass again after an accept.
	let checkedUniverse = '';
	// A card call the grant no longer allows (the writer connected the app
	// again without accepting in the app) is told so, so the card can say so.
	// It is the writer's own grant, so this says nothing about any universe.
	const connectionLive = async () =>
		(await mcpInstanceEnabled(db)) && (await credentialLive(db, identity));
	const notAllowed = async (): Promise<McpToolResult> =>
		card && (await connectionLive()) && !(await grantPermits(db, identity.grantId, needed))
			? refuse('turned_off', CARD_TURNED_OFF)
			: refuse('no_universe', NO_UNIVERSE_RESULT);
	const run = async (waited = false): Promise<McpToolResult> => {
		// A passage search holds no reading place until it reads, so it makes
		// these checks in each of its reads instead (see readSlot below).
		if (
			waited &&
			!passages &&
			!((await connectionLive()) && (await grantPermits(db, identity.grantId, needed)))
		) {
			return notAllowed();
		}
		const { universeId: universeArgument, ...rest } = args;
		let universeId = '';
		if (!NO_UNIVERSE.has(name)) {
			if (
				typeof universeArgument !== 'string' ||
				!isUuid(universeArgument) ||
				(!passages && !(await ownsUniverse(db, identity.userId, universeArgument)))
			) {
				return refuse('no_universe', NO_UNIVERSE_RESULT);
			}
			universeId = universeArgument;
			checkedUniverse = universeId;
		}

		if (card) {
			const result = await callCardTool(card.name, {
				db,
				identity,
				universeId,
				args: rest,
				origin,
				stillAllowed: async (tx) =>
					(await mcpInstanceEnabled(tx)) &&
					(await credentialLive(tx, identity)) &&
					(await grantPermits(tx, identity.grantId, needed)) &&
					(await ownsUniverse(tx, identity.userId, universeId))
			});
			if (result.refused) return notAllowed();
			if (result.busy) {
				refund();
				return refuse('busy', result.text);
			}
			log(result.isError ? 'refused' : staging ? 'accepted' : 'ok');
			return { ...result, text: capped(result.text) };
		}

		const outcome = await dispatchToolCall(
			{
				db,
				userId: identity.userId,
				universeId,
				allowedTools: [name],
				embedDeps: deps.embeddings,
				assetStore: deps.assetStore,
				external: {
					sceneBodyCap: SCENE_BODY_MAX_CHARS,
					client: {
						id: identity.client.id,
						name: identity.client.clientName,
						host: identity.client.host
					},
					maxNotesPerScene: MAX_NOTES_WAITING_PER_SCENE,
					origin,
					embedTimeoutMs: deps.embedTimeoutMs ?? PASSAGE_EMBED_TIMEOUT_MS,
					// A passage search's database work takes a reading place, so
					// outside apps keep to their share of the pool. The usage row of
					// a paid request waits for one as long as it takes.
					readSlot: (work, paid) => readGate.run(identity.userId, () => work(), { patient: paid }),
					// A staging call may wait its turn, and a passage search waits on
					// the endpoint; the app may be disconnected, the universe trashed
					// or access for outside apps turned off meanwhile.
					stillAllowed: async (tx) =>
						(await mcpInstanceEnabled(tx)) &&
						(await credentialLive(tx, identity)) &&
						(await grantPermits(tx, identity.grantId, needed)) &&
						(universeId === '' || (await ownsUniverse(tx, identity.userId, universeId)))
				}
			},
			{ id: 'mcp', name, arguments: JSON.stringify(rest) }
		);
		// The same answer as for a universe that was never the writer's.
		if (outcome.refused) return refuse('no_universe', NO_UNIVERSE_RESULT);
		if (outcome.busy) {
			// A search that paid for its query keeps its place in the budgets.
			if (!outcome.paid) refund();
			return refuse('busy', passages ? PASSAGES_BUSY : outcome.result);
		}
		if (outcome.failed) return failed(outcome.errorCode);
		log(outcome.staged ? 'staged' : 'ok');
		return {
			text: capped(outcome.result),
			isError: false,
			...(outcome.image ? { image: outcome.image } : {})
		};
	};

	try {
		// Reading calls take a place before they touch the database; staging
		// calls take theirs in the dispatcher, around the transaction. The card's
		// accept is not dispatched, so it takes its place here.
		if (card && staging) {
			const accepted = await stagingGate.run(identity.userId, run);
			if (accepted.isError) return accepted;
			// The pass as it now stands, built after the accept has given its
			// place back, as a read.
			// The accept is stored by now, so nothing here may report it as
			// failed: without the pass, the card asks for it again.
			try {
				const pass = await readGate.run(identity.userId, async (waited) => {
					// The universe may have gone to the trash meanwhile, too.
					if (
						waited &&
						!(
							(await connectionLive()) &&
							(await grantPermits(db, identity.grantId, needed)) &&
							(await ownsUniverse(db, identity.userId, checkedUniverse))
						)
					)
						return null;
					return callCardTool('open_guided_pass', {
						db,
						identity,
						universeId: checkedUniverse,
						args: { noteId: args.noteId },
						origin,
						stillAllowed: async () => true
					});
				});
				return pass && !pass.isError ? { ...pass, text: accepted.text } : accepted;
			} catch {
				return accepted;
			}
		}
		if (staging) return await run();
		return await (passages ? passageGate : readGate).run(identity.userId, run);
	} catch (err) {
		if (err instanceof GateBusyError) {
			refund();
			return refuse('busy', 'Too many calls at once. Try again.');
		}
		// The dispatcher catches what its handlers throw; this is for anything
		// outside it, so no error's own text ever reaches the app.
		const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
		return failed(typeof code === 'string' ? code : undefined);
	}
}
