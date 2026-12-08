import type { Pool, PoolClient } from 'pg';
import { isObjectKey, ObjectStore, StorageError } from './object-store';

type Queryable = Pick<PoolClient, 'query'>;
export type CleanupReason = 'email_deleted' | 'attachment_replaced';
export type CleanupRun = { deleted: number; pending: number };

/** Retry backoff: 1, 2, 4 ... minutes, capped at six hours. Cleanup never gives up on its own. */
const BACKOFF = "least(power(2, attempts) * interval '1 minute', interval '6 hours')";
/** A claimed row is skipped by other workers for this long, so a crash cannot strand it. */
const LEASE = "interval '10 minutes'";

/**
 * Records object keys to delete, inside the transaction that drops their last database reference.
 * Once that commits the delete is owed even if the store is down or the process dies; the worker
 * retries until the store confirms. Returns the queue row IDs for an immediate attempt.
 */
export async function enqueueObjectDeletions(
  client: Queryable,
  keys: string[],
  reason: CleanupReason,
  emailId: string | null,
): Promise<string[]> {
  const unique = [...new Set(keys.filter(isObjectKey))];
  if (!unique.length) return [];
  const result = await client.query<{ id: string }>(
    `INSERT INTO object_deletions(id,object_key,reason,email_id)
     SELECT gen_random_uuid(),key,$2,$3 FROM unnest($1::text[]) AS key
     ON CONFLICT(object_key) DO UPDATE SET object_key=EXCLUDED.object_key
     RETURNING id`,
    [unique, reason, emailId],
  );
  return result.rows.map((row) => row.id);
}

/**
 * Deletes queued objects. With `ids` it attempts exactly those rows now (right after a commit);
 * otherwise it takes up to `limit` rows that are due. A failure keeps the row pending with the
 * storage error code and a later retry time, so nothing reports success the store did not confirm.
 */
export async function runObjectDeletions(
  pool: Pool,
  objects: ObjectStore,
  options: { ids?: string[]; limit?: number } = {},
): Promise<CleanupRun> {
  if (options.ids && !options.ids.length) return { deleted: 0, pending: 0 };
  const claimed = await pool.query<{ id: string; object_key: string }>(
    `UPDATE object_deletions SET attempts=attempts+1,available_at=now()+${LEASE}
     WHERE id IN (
       SELECT id FROM object_deletions
       WHERE state='pending' AND ($1::uuid[] IS NOT NULL AND id = ANY($1::uuid[]) OR $1::uuid[] IS NULL AND available_at<=now())
       ORDER BY available_at FOR UPDATE SKIP LOCKED LIMIT $2)
     RETURNING id,object_key`,
    [options.ids ?? null, options.ids?.length ?? options.limit ?? 50],
  );
  let deleted = 0;
  for (const row of claimed.rows) {
    try {
      await objects.delete(row.object_key);
      await pool.query("UPDATE object_deletions SET state='done',completed_at=now(),last_error_code=NULL WHERE id=$1", [
        row.id,
      ]);
      deleted += 1;
    } catch (error) {
      const code = error instanceof StorageError ? error.code : 'STORAGE_UNAVAILABLE';
      await pool.query(`UPDATE object_deletions SET last_error_code=$2,available_at=now()+${BACKOFF} WHERE id=$1`, [
        row.id,
        code,
      ]);
    }
  }
  if (!options.ids) return { deleted, pending: claimed.rows.length - deleted };
  // Includes rows another worker holds right now: they are owed until that worker confirms.
  const owed = await pool.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM object_deletions WHERE id = ANY($1::uuid[]) AND state='pending'",
    [options.ids],
  );
  return { deleted, pending: owed.rows[0]!.count };
}

/** Cleanup health for Admins: how much is still owed and why. Keys and content are not returned. */
export async function cleanupStatus(pool: Pool) {
  const result = await pool.query<{ pending: number; oldest: Date | null; errors: Record<string, number> | null }>(
    `SELECT count(*)::int AS pending,min(created_at) AS oldest,
       (SELECT jsonb_object_agg(code,n) FROM (SELECT last_error_code AS code,count(*)::int AS n FROM object_deletions
          WHERE state='pending' AND last_error_code IS NOT NULL GROUP BY last_error_code) e) AS errors
     FROM object_deletions WHERE state='pending'`,
  );
  const row = result.rows[0]!;
  return { pending: row.pending, oldestPendingAt: row.oldest, errors: row.errors ?? {} };
}
