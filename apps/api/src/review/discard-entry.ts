import type { Pool } from 'pg';
import { discardInTransaction, withTransaction } from './review-actions';

/** Discards one pending entry (not a timesheet line) in its own transaction. */
export async function discardEntry(pool: Pool, entryId: string, adminUserId: string, expectedVersion?: number) {
  return withTransaction(pool, (client) => discardInTransaction(client, entryId, adminUserId, expectedVersion));
}
