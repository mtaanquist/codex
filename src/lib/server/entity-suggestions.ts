import { and, asc, count, eq, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import type { ActionFailure } from './action-result.ts';
import type { Database } from './auth.ts';
import { entitySuggestions } from './db/schema.ts';
import {
	ENTITY_TYPES,
	entityAliasColumn,
	entityNameColumn,
	entityTable,
	ownedLiveEntity
} from './entity-lookups.ts';
import { recordEntityRevision } from './revisions.ts';
import { BY_ASSISTANT, recordActivityEvent } from './activity-events.ts';
import {
	MAX_DETAIL_LABEL,
	MAX_DETAIL_VALUE,
	MAX_DETAILS,
	replaceOnce,
	type EntityDetail,
	type EntityKind
} from '#lib/entity-snapshot';
import { nameKey } from '#lib/fold-quotes';
import { toLf } from '#lib/line-endings';
import { clientDisplayName } from '#lib/mcp-access';
import { locateQuote } from '#lib/quote-locate';
import type { MachineAuthor } from './review.ts';

// The Assistant's staged enrichments for an entity: a new alias, a quick detail,
// or a drafted summary. Nothing here touches an entity until the writer accepts;
// accepting applies the one field and records a 'suggestion' revision, so the
// change shows in History and can be rolled back like any edit. The app and the
// worker (the background enrichment pass) both use it. suggest_entity_change
// stages here too (stageEntityChange); only its suggestions can replace what an
// entity already says.

export type { EntityKind };
type SuggestionField = 'alias' | 'detail' | 'summary' | 'description';

export type EntitySuggestion = {
	id: string;
	field: SuggestionField;
	label: string | null;
	value: string;
	// The words it replaces; null when it adds something.
	replaces: string | null;
	seenIn: string | null;
	// The connected app it came from; null for the Assistant.
	from: string | null;
};

const SUGGESTION_COLUMNS = {
	id: entitySuggestions.id,
	field: entitySuggestions.field,
	label: entitySuggestions.label,
	value: entitySuggestions.value,
	replaces: entitySuggestions.replaces,
	seenIn: entitySuggestions.seenIn,
	from: entitySuggestions.fromName
};

// A field the Assistant proposes, before it is staged.
export type ProposedSuggestion =
	| { field: 'alias'; value: string }
	| { field: 'detail'; label: string; value: string }
	| { field: 'summary'; value: string };

const REVISION_TYPE = { character: 'character', place: 'place', lore: 'lore_entry' } as const;

export async function listPendingForEntity(
	db: Database,
	ownerId: string,
	kind: EntityKind,
	entityId: string
): Promise<EntitySuggestion[]> {
	const rows = await db
		.select(SUGGESTION_COLUMNS)
		.from(entitySuggestions)
		.where(
			and(
				eq(entitySuggestions.ownerId, ownerId),
				eq(entitySuggestions.entityKind, kind),
				eq(entitySuggestions.entityId, entityId),
				eq(entitySuggestions.status, 'pending')
			)
		)
		.orderBy(asc(entitySuggestions.createdAt));
	return rows;
}

// The entity's current alias list (or keyword list for lore), quick details, and
// summary, plus its universe, owner-scoped. Null when it is not the user's.
async function loadEntity(
	db: Database,
	ownerId: string,
	kind: EntityKind,
	entityId: string,
	options: { lock?: boolean } = {}
): Promise<{
	universeId: string;
	name: string;
	aliases: string[];
	details: EntityDetail[];
	summaryMd: string | null;
	bodyMd: string;
	categoryId: string | null;
} | null> {
	const table = entityTable(REVISION_TYPE[kind]);
	const query = db
		.select({
			universeId: table.universeId,
			name: entityNameColumn(table),
			aliases: entityAliasColumn(table),
			details: table.details,
			summaryMd: table.summaryMd,
			bodyMd: table.bodyMd,
			categoryId: table.categoryId
		})
		.from(table)
		.where(ownedLiveEntity(table, entityId, ownerId));
	const [row] = options.lock ? await query.for('update') : await query;
	return row ?? null;
}

// Whether the Assistant should leave the summary alone: the entity has one, a
// suggested one is waiting, or the writer turned one down. A rejected summary
// is never suggested again, like a rejected alias. A rejected correction to some
// words of a summary says nothing about having one.
function summaryClosed(
	summaryMd: string | null,
	earlier: { field: SuggestionField; status: string; replaces: string | null }[]
): boolean {
	return (
		!!summaryMd?.trim() ||
		earlier.some(
			(p) =>
				p.field === 'summary' &&
				(p.status === 'pending' || (p.status === 'rejected' && p.replaces === null))
		)
	);
}

// summaryClosed for an entity, so enrichment does not ask the model for a
// summary it would only drop.
export async function summarySuggestionClosed(
	db: Database,
	opts: { ownerId: string; kind: EntityKind; entityId: string; summaryMd: string | null }
): Promise<boolean> {
	if (opts.summaryMd?.trim()) return true;
	const earlier = await db
		.select({
			field: entitySuggestions.field,
			status: entitySuggestions.status,
			replaces: entitySuggestions.replaces
		})
		.from(entitySuggestions)
		.where(
			and(
				eq(entitySuggestions.ownerId, opts.ownerId),
				eq(entitySuggestions.entityKind, opts.kind),
				eq(entitySuggestions.entityId, opts.entityId),
				eq(entitySuggestions.field, 'summary')
			)
		);
	return summaryClosed(opts.summaryMd, earlier);
}

// Stage proposals as pending suggestions, dropping any that duplicate what the
// entity already has, an already-pending suggestion, or one the writer rejected:
// an alias already listed or ever suggested before (so one the writer accepted
// and later removed stays gone), a detail whose label exists (or that
// exact label and value was turned down), or a summary when summaryClosed says
// so. Returns the staged rows. Skips silently when the entity is not the
// user's.
export async function stageEntitySuggestions(
	db: Database,
	opts: { ownerId: string; kind: EntityKind; entityId: string; proposals: ProposedSuggestion[] }
): Promise<EntitySuggestion[]> {
	const { ownerId, kind, entityId, proposals } = opts;
	const entity = await loadEntity(db, ownerId, kind, entityId);
	if (!entity) return [];

	const earlier = await db
		.select({
			field: entitySuggestions.field,
			label: entitySuggestions.label,
			value: entitySuggestions.value,
			replaces: entitySuggestions.replaces,
			status: entitySuggestions.status
		})
		.from(entitySuggestions)
		.where(
			and(
				eq(entitySuggestions.ownerId, ownerId),
				eq(entitySuggestions.entityKind, kind),
				eq(entitySuggestions.entityId, entityId)
			)
		);
	const pending = earlier.filter((p) => p.status === 'pending');
	const rejected = earlier.filter((p) => p.status === 'rejected');
	const detailKey = (label: string, value: string) => `${nameKey(label)}\u0000${nameKey(value)}`;
	const aliasSet = new Set([
		...entity.aliases.map(nameKey),
		...earlier.filter((p) => p.field === 'alias').map((p) => nameKey(p.value))
	]);
	const labelSet = new Set([
		...entity.details.map((d) => nameKey(d.label)),
		...pending.filter((p) => p.field === 'detail').map((p) => nameKey(p.label ?? ''))
	]);
	const rejectedDetails = new Set(
		rejected.filter((p) => p.field === 'detail').map((p) => detailKey(p.label ?? '', p.value))
	);
	const hasSummary = summaryClosed(entity.summaryMd, earlier);

	const toInsert: { field: SuggestionField; label: string | null; value: string }[] = [];
	for (const p of proposals) {
		if (p.field === 'alias') {
			const value = p.value.trim();
			if (!value || aliasSet.has(nameKey(value))) continue;
			aliasSet.add(nameKey(value));
			toInsert.push({ field: 'alias', label: null, value });
		} else if (p.field === 'detail') {
			// As long as a save keeps, so the writer sees all of what they accept.
			const label = p.label.trim().slice(0, MAX_DETAIL_LABEL);
			const value = p.value.trim().slice(0, MAX_DETAIL_VALUE);
			if (!label || !value || labelSet.has(nameKey(label))) continue;
			if (rejectedDetails.has(detailKey(label, value))) continue;
			labelSet.add(nameKey(label));
			toInsert.push({ field: 'detail', label, value });
		} else {
			const value = p.value.trim();
			if (!value || hasSummary) continue;
			// Only one summary suggestion per run.
			toInsert.push({ field: 'summary', label: null, value });
			break;
		}
	}
	if (toInsert.length === 0) return [];

	return db
		.insert(entitySuggestions)
		.values(toInsert.map((row) => ({ ownerId, entityKind: kind, entityId, ...row })))
		.returning(SUGGESTION_COLUMNS);
}

// The most undecided changes one program may have waiting in a universe.
const MAX_ENTITY_CHANGES_WAITING = 50;
const CHANGE_VALUE_MAX = 10_000;
const SEEN_IN_MAX = 500;

// Stages one change to an entity for suggest_entity_change. `original` is the
// text being replaced: required for a summary or description that has any,
// needed for a detail only when several share the label. repeat: this very change
// is waiting or was turned down before; an outside app is not told which.
export async function stageEntityChange(
	db: Database,
	input: {
		ownerId: string;
		kind: EntityKind;
		entityId: string;
		field: string;
		label: string;
		original: string;
		value: string;
		seenIn: string;
		author: MachineAuthor;
	}
): Promise<{ ok: true; name: string } | { ok: false; reason: string; repeat?: true }> {
	const { ownerId, kind, entityId } = input;
	const refuse = (reason: string) => ({ ok: false as const, reason });
	const field = (['alias', 'detail', 'summary', 'description'] as const).find(
		(f) => f === input.field
	);
	if (!field) return refuse('The field must be alias, detail, summary or description.');
	const typed = toLf(input.value).trim();
	const value = field === 'alias' ? typed.replace(/\s+/g, ' ') : typed;
	// Trimmed as the value is, so the space around the words stays.
	const original = toLf(input.original).trim();
	if (!value) return refuse('Give the new value.');
	const label = field === 'detail' ? input.label.trim() : null;
	if (label === '') return refuse('Give the label of the detail.');
	const longest = field === 'alias' || field === 'detail' ? MAX_DETAIL_VALUE : CHANGE_VALUE_MAX;
	if (value.length > longest || (label?.length ?? 0) > MAX_DETAIL_LABEL) {
		return refuse('That is too long. Change a shorter passage.');
	}
	// Locked, so two calls sent together cannot both stage the same change.
	return await db.transaction(async (tx) => {
		const entity = await loadEntity(tx, ownerId, kind, entityId, { lock: true });
		if (!entity) return refuse('No entity with that id.');
		let replaces: string | null = null;
		if (field === 'alias') {
			if ([entity.name, ...entity.aliases].some((name) => nameKey(name) === nameKey(value))) {
				return refuse('The entry already goes by that name.');
			}
		} else if (field === 'detail') {
			const labelled = entity.details.filter((d) => nameKey(d.label) === nameKey(label!));
			const same = original
				? labelled.filter((d) => nameKey(d.value) === nameKey(original))
				: labelled;
			if (original && same.length === 0) {
				return refuse('The entry has no such detail with that value. Read it with get_entity.');
			}
			if (same.length > 1) {
				return refuse(
					'The entry has several details with that label. Give the value to replace as original.'
				);
			}
			replaces = same[0]?.value ?? null;
			if (replaces === null && entity.details.length >= MAX_DETAILS) {
				return refuse(`The entry already has ${MAX_DETAILS} details, the most it can hold.`);
			}
		} else {
			const text = toLf((field === 'summary' ? entity.summaryMd : entity.bodyMd) ?? '');
			if (text.trim()) {
				const found = locateQuote(text, original);
				if (!found.ok) {
					return refuse(
						found.reason === 'missing'
							? `Give the exact words of the ${field} to replace as original. Read them with get_entity.`
							: 'Those words appear more than once. Include more of the text around them.'
					);
				}
				replaces = text.slice(found.start, found.end);
			} else if (original) {
				return refuse(`The entry has no ${field} yet. Leave out original to suggest one.`);
			}
		}
		if (replaces === value) return refuse('The entry already says that.');

		const earlier = await tx
			.select({
				status: entitySuggestions.status,
				label: entitySuggestions.label,
				value: entitySuggestions.value,
				replaces: entitySuggestions.replaces
			})
			.from(entitySuggestions)
			.where(
				and(
					eq(entitySuggestions.ownerId, ownerId),
					eq(entitySuggestions.entityKind, kind),
					eq(entitySuggestions.entityId, entityId),
					eq(entitySuggestions.field, field),
					inArray(entitySuggestions.status, ['pending', 'rejected'])
				)
			);
		// The same value in place of other words is another change.
		const same = earlier.filter(
			(row) =>
				nameKey(row.value) === nameKey(value) &&
				nameKey(row.label ?? '') === nameKey(label ?? '') &&
				row.replaces === replaces
		);
		if (same.some((row) => row.status === 'pending')) {
			return {
				...refuse('That change is already suggested and waiting for the writer.'),
				repeat: true
			};
		}
		if (same.length > 0) {
			return {
				...refuse('The writer has turned that change down before. Do not suggest it again.'),
				repeat: true
			};
		}
		const client = 'client' in input.author ? input.author.client : null;
		const [waiting] = await tx
			.select({ n: count() })
			.from(entitySuggestions)
			.where(
				and(
					changesWaiting(ownerId, entity.universeId),
					client
						? eq(entitySuggestions.clientId, client.id)
						: sql`${entitySuggestions.fromName} is null`
				)
			);
		if (waiting.n >= MAX_ENTITY_CHANGES_WAITING) {
			return refuse(
				`This universe already has ${waiting.n} of your suggested changes waiting for the writer. Suggest no more until they have decided on some.`
			);
		}
		await tx.insert(entitySuggestions).values({
			ownerId,
			entityKind: kind,
			entityId,
			universeId: entity.universeId,
			field,
			label,
			value,
			replaces,
			seenIn: input.seenIn.trim().slice(0, SEEN_IN_MAX) || null,
			...(client && {
				clientId: client.id,
				fromName: clientDisplayName({ clientName: client.name, host: client.host })
			})
		});
		return { ok: true, name: entity.name };
	});
}

// The changes waiting that the universe's Suggestions lists, without those to
// an entry in the trash; every caller scopes them to the owner here.
export function changesWaiting(ownerId: string, universeId?: string): SQL {
	return and(
		eq(entitySuggestions.ownerId, ownerId),
		eq(entitySuggestions.status, 'pending'),
		universeId
			? eq(entitySuggestions.universeId, universeId)
			: isNotNull(entitySuggestions.universeId),
		...ENTITY_TYPES.map((type) => {
			const table = entityTable(type);
			return sql`not exists (select 1 from ${table} where ${table.id} = ${entitySuggestions.entityId} and ${table.deletedAt} is not null)`;
		})
	)!;
}

export type EntityChangeView = EntitySuggestion & {
	kind: EntityKind;
	entityId: string;
	name: string;
};

export async function listEntityChanges(
	db: Database,
	ownerId: string,
	universeId: string
): Promise<EntityChangeView[]> {
	const rows = await db
		.select({
			...SUGGESTION_COLUMNS,
			kind: entitySuggestions.entityKind,
			entityId: entitySuggestions.entityId
		})
		.from(entitySuggestions)
		.where(changesWaiting(ownerId, universeId))
		.orderBy(asc(entitySuggestions.createdAt));
	const names = new Map<string, string>();
	for (const kind of ['character', 'place', 'lore'] as const) {
		const ids = rows.filter((row) => row.kind === kind).map((row) => row.entityId);
		if (ids.length === 0) continue;
		const table = entityTable(REVISION_TYPE[kind]);
		for (const row of await db
			.select({ id: table.id, name: entityNameColumn(table) })
			.from(table)
			.where(and(inArray(table.id, ids), eq(table.ownerId, ownerId)))) {
			names.set(row.id, row.name);
		}
	}
	return rows.map((row) => ({ ...row, name: names.get(row.entityId) ?? '' }));
}

// Accept or reject one suggestion, owner-scoped. Accepting applies the single
// field to the entity and records a 'suggestion' revision; an accepted alias
// names the universe whose mention index the caller should requeue (a new alias
// can match more prose). The queueing is left to the caller so this module stays
// importable by the worker, which cannot load jobs.ts.
export async function decideEntitySuggestion(
	db: Database,
	ownerId: string,
	id: string,
	decision: 'accept' | 'reject',
	// Decided on this universe's Suggestions page: one of another is not found.
	universeId?: string
): Promise<{ ok: true; reindexUniverseId?: string; stored?: AcceptedFields } | ActionFailure> {
	const gone: ActionFailure = {
		ok: false,
		code: 'not_found',
		reason: 'That suggestion no longer exists.'
	};
	const [s] = await db
		.select()
		.from(entitySuggestions)
		.where(
			and(
				eq(entitySuggestions.id, id),
				eq(entitySuggestions.ownerId, ownerId),
				eq(entitySuggestions.status, 'pending'),
				universeId ? eq(entitySuggestions.universeId, universeId) : undefined
			)
		);
	if (!s) return gone;

	// Only a still-pending row is decided, so a double click or a second tab
	// cannot apply the same suggestion twice.
	const stillPending = and(eq(entitySuggestions.id, id), eq(entitySuggestions.status, 'pending'));

	if (decision === 'reject') {
		const rejected = await db
			.update(entitySuggestions)
			.set({ status: 'rejected', decidedAt: sql`now()` })
			.where(stillPending)
			.returning({ id: entitySuggestions.id });
		return rejected.length ? { ok: true } : gone;
	}

	const kind = s.entityKind as EntityKind;
	let reindexUniverseId: string | undefined;
	let stored: AcceptedFields | undefined;
	try {
		await db.transaction(async (tx) => {
			const claimed = await tx
				.update(entitySuggestions)
				.set({ status: 'accepted', decidedAt: sql`now()` })
				.where(stillPending)
				.returning({ id: entitySuggestions.id });
			if (!claimed.length) throw new AlreadyDecided();
			const applied = await applyToEntity(tx, ownerId, kind, s.entityId, s);
			stored = applied.stored;
			if (s.field === 'alias') reindexUniverseId = applied.universeId;
			await recordEntityRevision(tx, REVISION_TYPE[kind], s.entityId, 'suggestion');
			await recordActivityEvent(tx, {
				...(s.fromName ? { actor: 'app', actorName: s.fromName } : BY_ASSISTANT),
				action: 'edited',
				itemKind: kind === 'lore' ? 'lore_entry' : kind,
				itemId: s.entityId
			});
		});
	} catch (error) {
		if (error instanceof AlreadyDecided) return gone;
		if (error instanceof SummaryTaken) {
			return {
				ok: false,
				code: 'conflict',
				reason: 'This entry already has a summary, so the suggestion was not added.'
			};
		}
		if (error instanceof ChangedSince) {
			return {
				ok: false,
				code: 'conflict',
				reason:
					'The entry has changed since this was suggested, so nothing was replaced. Turn the suggestion down, or make the change yourself.'
			};
		}
		if (error instanceof DetailsFull) {
			return {
				ok: false,
				code: 'conflict',
				reason: `This entry already has ${MAX_DETAILS} details, the most it can hold. Remove one, then accept the suggestion again.`
			};
		}
		return { ok: false, code: 'conflict', reason: 'That suggestion could not be applied.' };
	}

	return { ok: true, ...(reindexUniverseId && { reindexUniverseId }), stored };
}

// A summary suggestion can sit pending for days; the writer may have written
// their own since, and accepting must never replace it.
class SummaryTaken extends Error {}
// The entry no longer holds the words a change was to replace.
class ChangedSince extends Error {}
class AlreadyDecided extends Error {}
class DetailsFull extends Error {}

// Apply one field to the entity inside a transaction, returning its universe.
// Throws if the entity is not the user's (rolls the transaction back).
async function applyToEntity(
	tx: Database,
	ownerId: string,
	kind: EntityKind,
	entityId: string,
	s: typeof entitySuggestions.$inferSelect
): Promise<{ universeId: string; stored: AcceptedFields }> {
	// Locked, so a save that lands meanwhile is read before the arrays are
	// rewritten rather than overwritten by them.
	const entity = await loadEntity(tx, ownerId, kind, entityId, { lock: true });
	if (!entity) throw new Error('entity not found');
	// An entry can have no History yet: what is about to be replaced goes in it.
	if (s.replaces !== null) await recordEntityRevision(tx, REVISION_TYPE[kind], entityId);

	const set: {
		aliases?: string[];
		keywords?: string[];
		details?: EntityDetail[];
		summaryMd?: string;
		bodyMd?: string;
	} = {};
	const newSummary = s.field === 'summary' && s.replaces === null;
	if (s.field === 'description' || (s.field === 'summary' && !newSummary)) {
		const text = toLf((s.field === 'summary' ? entity.summaryMd : entity.bodyMd) ?? '');
		const changed = replaceOnce(text, s.replaces, s.value);
		if (changed === null) throw new ChangedSince();
		if (s.field === 'summary') set.summaryMd = changed;
		else set.bodyMd = changed;
	} else if (s.field === 'summary') {
		if (entity.summaryMd?.trim()) throw new SummaryTaken();
		set.summaryMd = s.value;
	} else if (s.field === 'detail' && s.replaces !== null) {
		const at = entity.details.findIndex(
			(d) => nameKey(d.label) === nameKey(s.label ?? '') && d.value === s.replaces
		);
		if (at === -1) throw new ChangedSince();
		set.details = entity.details.map((d, i) => (i === at ? { ...d, value: s.value } : d));
	} else if (s.field === 'detail') {
		// The writer added that detail since the tool suggested it.
		if (s.universeId && entity.details.some((d) => nameKey(d.label) === nameKey(s.label ?? ''))) {
			throw new ChangedSince();
		}
		// A detail with no label would be dropped by the editor's next save.
		if (entity.details.length >= MAX_DETAILS) throw new DetailsFull();
		set.details = [...entity.details, { label: s.label?.trim() || 'Detail', value: s.value }];
	} else {
		const aliases = entity.aliases.includes(s.value)
			? entity.aliases
			: [...entity.aliases, s.value];
		if (kind === 'lore') set.keywords = aliases;
		else set.aliases = aliases;
	}

	const table = entityTable(REVISION_TYPE[kind]);
	// The summary check is repeated in the write itself, so a save that lands
	// between the read and this update is not replaced.
	const updated = await tx
		.update(table)
		.set(set)
		.where(
			newSummary
				? and(eq(table.id, entityId), sql`coalesce(trim(${table.summaryMd}), '') = ''`)
				: eq(table.id, entityId)
		)
		.returning({ id: table.id });
	if (updated.length === 0) throw new SummaryTaken();
	const before = {
		name: entity.name,
		tags: entity.aliases,
		summaryMd: entity.summaryMd,
		bodyMd: entity.bodyMd,
		details: entity.details,
		categoryId: entity.categoryId
	};
	const after = {
		...before,
		tags: set.aliases ?? set.keywords ?? before.tags,
		summaryMd: set.summaryMd ?? before.summaryMd,
		bodyMd: set.bodyMd ?? before.bodyMd,
		details: set.details ?? before.details
	};
	return { universeId: entity.universeId, stored: { before, after } };
}

// The entity's fields just before and after an accepted suggestion, so an
// open editor that had saved the "before" can build on the "after".
export type AcceptedFields = {
	before: StoredEntityFields;
	after: StoredEntityFields;
};
type StoredEntityFields = {
	name: string;
	tags: string[];
	summaryMd: string | null;
	bodyMd: string;
	details: EntityDetail[];
	categoryId: string | null;
};
