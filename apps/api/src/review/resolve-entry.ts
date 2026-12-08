import type { Pool } from 'pg';
import { resolveInTransaction, withTransaction, type ReviewPatch } from './review-actions';

export type { ReviewPatch } from './review-actions';

/** Confirms one pending entry with Admin values in its own transaction. */
export async function resolveEntry(
  pool: Pool,
  entryId: string,
  adminUserId: string,
  patch: ReviewPatch,
  expectedVersion?: number,
) {
  return withTransaction(pool, (client) => resolveInTransaction(client, entryId, adminUserId, patch, expectedVersion));
}
