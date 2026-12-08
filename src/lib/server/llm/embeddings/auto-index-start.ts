import { sql, type SQL } from 'drizzle-orm';
import type { Database } from '../../auth.ts';

// What users.llm_config records about a writer's automatic first indexing (see
// startAutoIndex in scene-index.ts). Apart from scene-index.ts so the
// embeddings settings save (config.ts) can settle a writer too.

// The universes a writer deleted the index for, as a jsonb array of ids under
// this key of users.llm_config. Indexing one again from the account page takes
// it off the list.
export const INDEX_DELETED_KEY = 'embeddingIndexDeleted';
export function indexDeleted(llmConfig = 'llm_config'): SQL {
	return sql.raw(`coalesce(case
		when jsonb_typeof(${llmConfig} -> '${INDEX_DELETED_KEY}') = 'array'
		then ${llmConfig} -> '${INDEX_DELETED_KEY}' end, '[]'::jsonb)`);
}
export const INDEX_DELETED = indexDeleted();

// Adds universes (a query of id texts) to the writer's deleted list, and drops
// ids of universes that no longer exist.
export async function addIndexDeleted(tx: Database, userId: string, ids: SQL): Promise<void> {
	await tx.execute(sql`
		update users set llm_config = llm_config || jsonb_build_object(
			${INDEX_DELETED_KEY}::text,
			(
				select coalesce(jsonb_agg(distinct listed.id), '[]'::jsonb) from (
					select e as id from jsonb_array_elements_text(${indexDeleted('users.llm_config')}) e
					union select added.id from (${ids}) as added(id)
				) listed
				where exists (select 1 from universes u where u.id::text = listed.id)
			)
		)
		where id = ${userId}
	`);
}

// Set under this key of users.llm_config (the time, as text) once a writer's
// universes may start indexing on their own; see settleAutoIndexStart.
export const AUTO_INDEX_SINCE_KEY = 'embeddingAutoIndexSince';

// Runs once per writer, before anything that could add their first index row
// or start indexing on its own: their first Index on the account page, or the
// sweep (and an import, which asks the same way). One who indexed a universe by
// hand before indexing started on its own may have deleted other indexes, and
// that was not recorded then. Every universe of theirs with no index row is
// taken as one they chose not to index, so they are not charged for it now. A
// writer with no index rows starts with none on the list. Inside a caller's
// transaction it runs as a savepoint. lockTimeoutMs gives up on a held users
// row after that long, for the sweep; set local, so only for a caller that owns
// the whole transaction.
export async function settleAutoIndexStart(
	db: Database,
	userId: string,
	opts: { lockTimeoutMs?: number } = {}
): Promise<void> {
	await db.transaction(async (tx) => {
		if (opts.lockTimeoutMs !== undefined) {
			await tx.execute(sql.raw(`set local lock_timeout = ${Math.floor(opts.lockTimeoutMs)}`));
		}
		const { rows } = await tx.execute<{ settled: boolean; indexed: boolean }>(sql`
			select llm_config ? ${AUTO_INDEX_SINCE_KEY}::text as settled,
				exists (select 1 from embedding_indexes ei where ei.user_id = users.id) as indexed
			from users where id = ${userId}
			for no key update
		`);
		const row = rows[0];
		if (!row || row.settled) return;
		if (row.indexed) {
			await addIndexDeleted(
				tx,
				userId,
				sql`
				select u.id::text from universes u
				where (u.owner_id = ${userId} or exists (
					select 1 from stories st where st.universe_id = u.id and st.owner_id = ${userId}
				))
				and not exists (
					select 1 from embedding_indexes ei where ei.user_id = ${userId} and ei.universe_id = u.id
				)
			`
			);
		}
		await tx.execute(sql`
			update users set llm_config = llm_config
				|| jsonb_build_object(${AUTO_INDEX_SINCE_KEY}::text, to_jsonb(now()::text))
			where id = ${userId}
		`);
	});
}
