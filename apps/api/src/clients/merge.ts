import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { normalizeClientName } from '../domain/client-name';
import { requireAdmin } from '../review/review-actions';

export type MergeErrorCode = 'NOT_FOUND' | 'SAME_RECORD' | 'SOURCE_MERGED' | 'TARGET_MERGED' | 'TARGET_INACTIVE';

export class MergeError extends Error {
  constructor(readonly code: MergeErrorCode) {
    super(code);
  }
}

export type MergeKind = 'client' | 'category';

export type MergeResult = {
  kind: MergeKind;
  sourceId: string;
  targetId: string;
  dryRun: boolean;
  /** Entries repointed from source to target, by status. Report totals move with them unchanged. */
  entries: Record<string, number>;
  /** Client aliases, or category learning examples, now owned by the target. */
  moved: number;
  /** Records earlier merged into the source, now pointing straight at the target (no chains). */
  flattened: number;
};

const TABLE = { client: 'clients', category: 'categories' } as const;
const ENTRY_COLUMN = { client: 'client_id', category: 'category_id' } as const;

class DryRunRollback extends Error {
  constructor(readonly result: MergeResult) {
    super('dry run');
  }
}

/**
 * Merges a duplicate client into the surviving one (PRD 6.6): every entry and alias moves to the
 * target, the source's name becomes a target alias, and the source is kept, inactive, with
 * `merged_into_id` so old IDs still resolve. Anything merged into the source earlier now points at
 * the target, so merges never chain. One transaction; `dryRun` reports the counts and rolls back.
 */
export function mergeClients(pool: Pool, adminUserId: string, sourceId: string, targetId: string, dryRun = false) {
  return merge(pool, adminUserId, 'client', sourceId, targetId, dryRun);
}

/** Same rules for categories: entries and learning examples move, example phrases are combined. */
export function mergeCategories(pool: Pool, adminUserId: string, sourceId: string, targetId: string, dryRun = false) {
  return merge(pool, adminUserId, 'category', sourceId, targetId, dryRun);
}

async function merge(
  pool: Pool,
  adminUserId: string,
  kind: MergeKind,
  sourceId: string,
  targetId: string,
  dryRun: boolean,
): Promise<MergeResult> {
  if (sourceId === targetId) throw new MergeError('SAME_RECORD');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await mergeInTransaction(client, adminUserId, kind, sourceId, targetId, dryRun);
    if (dryRun) throw new DryRunRollback(result);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    if (error instanceof DryRunRollback) return error.result;
    throw error;
  } finally {
    client.release();
  }
}

type Row = {
  id: string;
  active: boolean;
  merged_into_id: string | null;
  name: string;
  example_phrases?: string[];
};

async function mergeInTransaction(
  client: PoolClient,
  adminUserId: string,
  kind: MergeKind,
  sourceId: string,
  targetId: string,
  dryRun: boolean,
): Promise<MergeResult> {
  await requireAdmin(client, adminUserId);
  const table = TABLE[kind];
  const column = ENTRY_COLUMN[kind];
  const nameColumn = kind === 'client' ? 'canonical_name' : 'name';
  const extra = kind === 'category' ? ',example_phrases' : '';
  // Lock both in ID order so two merges touching the same pair cannot deadlock.
  const locked = await client.query<Row>(
    `SELECT id,active,merged_into_id,${nameColumn} AS name${extra} FROM ${table}
     WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
    [[sourceId, targetId]],
  );
  const source = locked.rows.find((row) => row.id === sourceId);
  const target = locked.rows.find((row) => row.id === targetId);
  if (!source || !target) throw new MergeError('NOT_FOUND');
  if (source.merged_into_id) throw new MergeError('SOURCE_MERGED');
  if (target.merged_into_id) throw new MergeError('TARGET_MERGED');
  if (!target.active) throw new MergeError('TARGET_INACTIVE');

  const entries = await client.query<{ id: string; status: string }>(
    `UPDATE time_entries SET ${column}=$2,version=version+1,updated_at=now() WHERE ${column}=$1 RETURNING id,status`,
    [sourceId, targetId],
  );
  if (entries.rows.length) {
    await client.query(
      `INSERT INTO entry_audit_log(id,entry_id,changed_by_id,actor_type,action,before_json,after_json)
       SELECT gen_random_uuid(),entry_id,$2,'user',$3,jsonb_build_object($4::text,$5::uuid),jsonb_build_object($4::text,$6::uuid)
       FROM unnest($1::uuid[]) AS entry_id`,
      [
        entries.rows.map((row) => row.id),
        adminUserId,
        `${kind}_merge`,
        kind === 'client' ? 'clientId' : 'categoryId',
        sourceId,
        targetId,
      ],
    );
  }

  let moved: number;
  if (kind === 'client') {
    const aliases = await client.query('UPDATE client_aliases SET client_id=$2,updated_at=now() WHERE client_id=$1', [
      sourceId,
      targetId,
    ]);
    moved = aliases.rowCount ?? 0;
    const normalized = normalizeClientName(source.name);
    if (normalized) {
      await client.query(
        `INSERT INTO client_aliases(id,client_id,alias_text,normalized_text,source) VALUES ($1,$2,$3,$4,'admin')
         ON CONFLICT(normalized_text) DO NOTHING`,
        [randomUUID(), targetId, source.name, normalized],
      );
    }
  } else {
    const examples = await client.query(
      'UPDATE learning_examples SET category_id=$2,updated_at=now() WHERE category_id=$1',
      [sourceId, targetId],
    );
    moved = examples.rowCount ?? 0;
    const combined = combinePhrases(target.example_phrases ?? [], [source.name, ...(source.example_phrases ?? [])]);
    await client.query('UPDATE categories SET example_phrases=$2,updated_at=now() WHERE id=$1', [
      targetId,
      JSON.stringify(combined),
    ]);
  }

  const flattened = await client.query(
    `UPDATE ${table} SET merged_into_id=$2,updated_at=now() WHERE merged_into_id=$1`,
    [sourceId, targetId],
  );
  await client.query(`UPDATE ${table} SET merged_into_id=$2,active=false,updated_at=now() WHERE id=$1`, [
    sourceId,
    targetId,
  ]);

  const counts: Record<string, number> = {};
  for (const row of entries.rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  const result: MergeResult = {
    kind,
    sourceId,
    targetId,
    dryRun,
    entries: counts,
    moved,
    flattened: flattened.rowCount ?? 0,
  };
  // IDs and counts only: names are reference data, but PAN/GSTIN and email content never enter audit.
  await client.query(
    `INSERT INTO entity_audit_log(id,entity_type,entity_id,action,actor_type,changed_by_id,before_json,after_json)
     VALUES ($1,$2,$3,'merge','user',$4,$5,$6),($7,$2,$8,'merge_in','user',$4,NULL,$9)`,
    [
      randomUUID(),
      kind,
      sourceId,
      adminUserId,
      JSON.stringify({ active: source.active, mergedIntoId: null }),
      JSON.stringify({ active: false, mergedIntoId: targetId, entries: counts, moved, flattened: result.flattened }),
      randomUUID(),
      targetId,
      JSON.stringify({ sourceId, entries: counts, moved }),
    ],
  );
  return result;
}

/** Target phrases first, then new ones; duplicates ignored case-insensitively; capped at 50. */
function combinePhrases(target: string[], source: string[]) {
  const seen = new Set(target.map((phrase) => phrase.toLowerCase()));
  const combined = [...target];
  for (const phrase of source) {
    const key = phrase.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    combined.push(phrase.trim());
  }
  return combined.slice(0, 50);
}
