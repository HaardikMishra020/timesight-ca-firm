import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { normalizeClientName } from '../domain/client-name';

type Queryable = Pick<PoolClient, 'query'>;

export type ReviewPatch = { clientId: string; categoryId: string; minutes: number; workDate: string };

const MESSAGES = {
  ENTRY_NOT_FOUND: 'Entry not found',
  NOT_PENDING: 'Entry is not pending review',
  NOT_CONFIRMED: 'Only confirmed entries can be edited',
  ADMIN_REQUIRED: 'Admin role required',
  INVALID_MINUTES: 'Minutes must be between 1 and 960',
  INVALID_DATE: 'Invalid work date',
  CLIENT_INACTIVE: 'Client must be active and unmerged',
  CATEGORY_INACTIVE: 'Category must be active and unmerged',
  VERSION_CONFLICT: 'Entry was changed by someone else; reload and try again',
  ENTRY_INCOMPLETE: 'Entry is missing client, category, hours or date',
  NOTHING_TO_CHANGE: 'No field changes were given',
} as const;
export type ReviewErrorCode = keyof typeof MESSAGES;

/** Codes are stable for clients; messages are fixed text and never contain entry content. */
export class ReviewError extends Error {
  constructor(readonly code: ReviewErrorCode) {
    super(MESSAGES[code]);
  }
}

export async function withTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function requireAdmin(client: Queryable, adminUserId: string) {
  const editor = await client.query(
    `SELECT 1 FROM app_user_roles ur JOIN app_users u ON u.id = ur.user_id
     WHERE ur.user_id = $1 AND ur.role = 'admin' AND u.active = true`,
    [adminUserId],
  );
  if (editor.rowCount !== 1) throw new ReviewError('ADMIN_REQUIRED');
}

export function validWorkDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function checkPatch(patch: Partial<ReviewPatch>) {
  if (
    patch.minutes !== undefined &&
    (!Number.isSafeInteger(patch.minutes) || patch.minutes < 1 || patch.minutes > 960)
  ) {
    throw new ReviewError('INVALID_MINUTES');
  }
  if (patch.workDate !== undefined && !validWorkDate(patch.workDate)) throw new ReviewError('INVALID_DATE');
}

async function checkReferences(client: Queryable, clientId: string | undefined, categoryId: string | undefined) {
  const references = await client.query<{ valid_client: boolean; valid_category: boolean }>(
    `SELECT
       ($1::uuid IS NULL OR EXISTS(SELECT 1 FROM clients WHERE id=$1 AND active=true AND merged_into_id IS NULL)) AS valid_client,
       ($2::uuid IS NULL OR EXISTS(SELECT 1 FROM categories WHERE id=$2 AND active=true AND merged_into_id IS NULL)) AS valid_category`,
    [clientId ?? null, categoryId ?? null],
  );
  if (!references.rows[0]!.valid_client) throw new ReviewError('CLIENT_INACTIVE');
  if (!references.rows[0]!.valid_category) throw new ReviewError('CATEGORY_INACTIVE');
}

type LockedEntry = {
  id: string;
  client_id: string | null;
  category_id: string | null;
  minutes: number | null;
  work_date: string | null;
  status: string;
  version: number;
  client_name_raw: string | null;
  description: string | null;
};

async function lockEntry(client: Queryable, entryId: string, expectedVersion?: number) {
  const before = await client.query<LockedEntry>(
    `SELECT id,client_id,category_id,minutes,work_date::text,status,version,client_name_raw,description
     FROM time_entries WHERE id = $1 FOR UPDATE`,
    [entryId],
  );
  const row = before.rows[0];
  if (!row) throw new ReviewError('ENTRY_NOT_FOUND');
  if (expectedVersion !== undefined && row.version !== expectedVersion) throw new ReviewError('VERSION_CONFLICT');
  return row;
}

/** Audit view of an entry: identifiers and numbers only, not the extracted text. */
function audited(row: LockedEntry) {
  const { client_name_raw: _raw, description: _description, ...rest } = row;
  void _raw;
  void _description;
  return rest;
}

/** Confirms a pending entry with Admin-chosen values, resolves its reasons and learns from it. */
export async function resolveInTransaction(
  client: Queryable,
  entryId: string,
  adminUserId: string,
  patch: ReviewPatch,
  expectedVersion?: number,
) {
  checkPatch(patch);
  const before = await lockEntry(client, entryId, expectedVersion);
  if (before.status !== 'needs_review') throw new ReviewError('NOT_PENDING');
  await requireAdmin(client, adminUserId);
  await checkReferences(client, patch.clientId, patch.categoryId);
  const updated = await client.query(
    `UPDATE time_entries
     SET client_id = $2, category_id = $3, minutes = $4, work_date = $5,
         status = 'confirmed', confirmation_source = 'admin', confirmed_by_id = $6,
         confirmed_at = now(), version = version + 1, updated_at = now()
     WHERE id = $1 RETURNING id,client_id,category_id,minutes,work_date::text,status,version`,
    [entryId, patch.clientId, patch.categoryId, patch.minutes, patch.workDate, adminUserId],
  );
  await client.query(
    'UPDATE review_reasons SET resolved_at = now(), updated_at = now() WHERE entry_id = $1 AND resolved_at IS NULL',
    [entryId],
  );
  await client.query(
    `INSERT INTO entry_audit_log(id,entry_id,changed_by_id,actor_type,action,before_json,after_json)
     VALUES ($1,$2,$3,'user','review_confirm',$4,$5)`,
    [randomUUID(), entryId, adminUserId, JSON.stringify(audited(before)), JSON.stringify(updated.rows[0])],
  );
  await learnFromConfirmation(client, entryId, adminUserId, patch, before.client_name_raw, before.description);
  return updated.rows[0] as Record<string, unknown>;
}

/** Accepts the system's suggestion as it stands; fails if a required field is still missing. */
export async function acceptInTransaction(
  client: Queryable,
  entryId: string,
  adminUserId: string,
  expectedVersion?: number,
) {
  const entry = await lockEntry(client, entryId, expectedVersion);
  if (entry.status !== 'needs_review') throw new ReviewError('NOT_PENDING');
  if (!entry.client_id || !entry.category_id || entry.minutes === null || !entry.work_date) {
    throw new ReviewError('ENTRY_INCOMPLETE');
  }
  return resolveInTransaction(client, entryId, adminUserId, {
    clientId: entry.client_id,
    categoryId: entry.category_id,
    minutes: entry.minutes,
    workDate: entry.work_date,
  });
}

export async function discardInTransaction(
  client: Queryable,
  entryId: string,
  adminUserId: string,
  expectedVersion?: number,
) {
  const before = await lockEntry(client, entryId, expectedVersion);
  if (before.status !== 'needs_review') throw new ReviewError('NOT_PENDING');
  await requireAdmin(client, adminUserId);
  const updated = await client.query(
    `UPDATE time_entries SET status = 'discarded', version = version + 1, updated_at = now() WHERE id = $1
     RETURNING id,status,version`,
    [entryId],
  );
  await client.query(
    'UPDATE review_reasons SET resolved_at = now(), updated_at = now() WHERE entry_id = $1 AND resolved_at IS NULL',
    [entryId],
  );
  await client.query(
    `INSERT INTO entry_audit_log(id,entry_id,changed_by_id,actor_type,action,before_json,after_json)
     VALUES ($1,$2,$3,'user','review_discard',$4,$5)`,
    [
      randomUUID(),
      entryId,
      adminUserId,
      JSON.stringify({ id: before.id, status: before.status, version: before.version }),
      JSON.stringify(updated.rows[0]),
    ],
  );
  return updated.rows[0] as Record<string, unknown>;
}

/**
 * Corrects a confirmed entry (PRD story 14). The version guards against lost updates; the change is
 * audited with before and after values, and a changed client or category is learned like a review.
 */
export async function editConfirmedInTransaction(
  client: Queryable,
  entryId: string,
  adminUserId: string,
  patch: Partial<ReviewPatch>,
  expectedVersion: number,
) {
  checkPatch(patch);
  if (!Object.values(patch).some((value) => value !== undefined)) throw new ReviewError('NOTHING_TO_CHANGE');
  const before = await lockEntry(client, entryId, expectedVersion);
  if (before.status !== 'confirmed') throw new ReviewError('NOT_CONFIRMED');
  await requireAdmin(client, adminUserId);
  await checkReferences(client, patch.clientId, patch.categoryId);
  const next: ReviewPatch = {
    clientId: patch.clientId ?? before.client_id!,
    categoryId: patch.categoryId ?? before.category_id!,
    minutes: patch.minutes ?? before.minutes!,
    workDate: patch.workDate ?? before.work_date!,
  };
  const updated = await client.query(
    `UPDATE time_entries SET client_id=$2,category_id=$3,minutes=$4,work_date=$5,
       confirmation_source='admin',confirmed_by_id=$6,confirmed_at=now(),version=version+1,updated_at=now()
     WHERE id=$1 RETURNING id,client_id,category_id,minutes,work_date::text,status,version`,
    [entryId, next.clientId, next.categoryId, next.minutes, next.workDate, adminUserId],
  );
  await client.query(
    `INSERT INTO entry_audit_log(id,entry_id,changed_by_id,actor_type,action,before_json,after_json)
     VALUES ($1,$2,$3,'user','entry_edit',$4,$5)`,
    [randomUUID(), entryId, adminUserId, JSON.stringify(audited(before)), JSON.stringify(updated.rows[0])],
  );
  if (patch.clientId || patch.categoryId) {
    await learnFromConfirmation(client, entryId, adminUserId, next, before.client_name_raw, before.description);
  }
  return updated.rows[0] as Record<string, unknown>;
}

/**
 * Bulk resolution (PRD 6.5): assigns a client to every pending entry whose raw client name
 * normalizes the same way, records the spelling as an alias, and re-checks each entry. Client
 * reasons close; low confidence closes only if the remaining fields meet the threshold. Entries
 * with nothing left open are confirmed by the Admin; the rest stay pending with fewer reasons.
 */
export async function bulkAssignClientInTransaction(
  client: Queryable,
  adminUserId: string,
  clientNameRaw: string,
  clientId: string,
) {
  const normalized = normalizeClientName(clientNameRaw);
  if (!normalized) throw new ReviewError('ENTRY_NOT_FOUND');
  await requireAdmin(client, adminUserId);
  await checkReferences(client, clientId, undefined);
  const settings = await client.query<{ confidence_threshold: string }>(
    'SELECT confidence_threshold FROM firm_settings WHERE id=true',
  );
  const threshold = Number(settings.rows[0]?.confidence_threshold ?? 0.85);
  const candidates = await client.query<{
    id: string;
    client_name_raw: string;
    confidence_category: string | null;
    confidence_hours: string | null;
  }>(
    `SELECT id,client_name_raw,confidence_category::text,confidence_hours::text FROM time_entries
     WHERE status='needs_review' AND client_name_raw IS NOT NULL ORDER BY id`,
  );
  const matching = [];
  for (const row of candidates.rows.filter((row) => normalizeClientName(row.client_name_raw) === normalized)) {
    // Lock one entry at a time and skip any that another Admin resolved in the meantime.
    const before = await lockEntry(client, row.id);
    if (before.status === 'needs_review') matching.push({ ...row, before });
  }
  let confirmed = 0;
  for (const { before, ...row } of matching) {
    const overall = Math.min(1, Number(row.confidence_category ?? 0), Number(row.confidence_hours ?? 0));
    await client.query(
      `UPDATE time_entries SET client_id=$2,confidence_client=1,confidence_overall=$3,version=version+1,updated_at=now()
       WHERE id=$1`,
      [row.id, clientId, overall],
    );
    await client.query(
      `UPDATE review_reasons SET resolved_at=now(),updated_at=now()
       WHERE entry_id=$1 AND resolved_at IS NULL
         AND (code IN ('unknown_client','ambiguous_client') OR (code='low_confidence' AND $2::boolean))`,
      [row.id, overall >= threshold],
    );
    const open = await client.query('SELECT 1 FROM review_reasons WHERE entry_id=$1 AND resolved_at IS NULL', [row.id]);
    let after: Record<string, unknown>;
    if (!open.rowCount && before.category_id && before.minutes !== null && before.work_date) {
      const updated = await client.query(
        `UPDATE time_entries SET status='confirmed',confirmation_source='admin',confirmed_by_id=$2,confirmed_at=now()
         WHERE id=$1 RETURNING id,client_id,category_id,minutes,work_date::text,status,version`,
        [row.id, adminUserId],
      );
      after = updated.rows[0] as Record<string, unknown>;
      confirmed++;
    } else {
      after = { id: row.id, client_id: clientId, status: 'needs_review', version: before.version + 1 };
    }
    await client.query(
      `INSERT INTO entry_audit_log(id,entry_id,changed_by_id,actor_type,action,before_json,after_json)
       VALUES ($1,$2,$3,'user','bulk_assign_client',$4,$5)`,
      [randomUUID(), row.id, adminUserId, JSON.stringify(audited(before)), JSON.stringify(after)],
    );
  }
  if (matching.length) {
    await learnAlias(client, adminUserId, clientId, matching[0]!.client_name_raw, null);
  }
  return { matched: matching.length, confirmed, stillPending: matching.length - confirmed };
}

async function learnAlias(
  client: Queryable,
  adminUserId: string,
  clientId: string,
  rawClient: string,
  entryId: string | null,
) {
  const normalized = normalizeClientName(rawClient);
  if (!normalized) return;
  const alias = await client.query<{ id: string }>(
    `INSERT INTO client_aliases(id,client_id,alias_text,normalized_text,source)
     VALUES ($1,$2,$3,$4,'learned') ON CONFLICT(normalized_text) DO NOTHING RETURNING id`,
    [randomUUID(), clientId, rawClient.trim().slice(0, 200), normalized],
  );
  if (alias.rows[0]) {
    await client.query(
      `INSERT INTO entity_audit_log(id,entity_type,entity_id,action,actor_type,changed_by_id,after_json)
       VALUES ($1,'client_alias',$2,'learn','user',$3,$4)`,
      [randomUUID(), alias.rows[0].id, adminUserId, JSON.stringify({ clientId, entryId })],
    );
  }
}

/**
 * An Admin decision teaches matching: the employee's spelling becomes a learned alias for the
 * chosen client (unless that spelling already belongs to a client), and the description becomes a
 * confirmed example for the chosen category, retrieved for later classification.
 */
export async function learnFromConfirmation(
  client: Queryable,
  entryId: string,
  adminUserId: string,
  patch: ReviewPatch,
  rawClient: string | null,
  description: string | null,
) {
  if (rawClient) await learnAlias(client, adminUserId, patch.clientId, rawClient, entryId);
  const text = description?.trim();
  if (text) {
    await client.query(
      `INSERT INTO learning_examples(id,description_text,category_id,confirmed_by_id,source_entry_id,actor_type)
       SELECT $1,$2,$3,$4,$5,'user'
       WHERE NOT EXISTS (SELECT 1 FROM learning_examples
                         WHERE active=true AND category_id=$3 AND lower(description_text)=lower($2))`,
      [randomUUID(), text.slice(0, 500), patch.categoryId, adminUserId, entryId],
    );
  }
}

export type BulkItem =
  | { entryId: string; action: 'accept' | 'discard'; expectedVersion?: number }
  | { entryId: string; action: 'resolve'; patch: ReviewPatch; expectedVersion?: number };
export type BulkFailure = { index: number; entryId: string; code: ReviewErrorCode };

export class BulkReviewError extends Error {
  constructor(readonly failures: BulkFailure[]) {
    super('BULK_REJECTED');
  }
}

/**
 * Applies many review actions all-or-nothing. Every item is attempted (inside a savepoint) so the
 * Admin sees every failure at once; if any item fails, nothing is committed.
 */
export async function bulkReview(pool: Pool, adminUserId: string, items: BulkItem[]) {
  return withTransaction(pool, async (client) => {
    await requireAdmin(client, adminUserId);
    const failures: BulkFailure[] = [];
    const results: Array<Record<string, unknown>> = [];
    for (const [index, item] of items.entries()) {
      await client.query('SAVEPOINT bulk_item');
      try {
        let result: Record<string, unknown>;
        if (item.action === 'resolve') {
          result = await resolveInTransaction(client, item.entryId, adminUserId, item.patch, item.expectedVersion);
        } else if (item.action === 'accept') {
          result = await acceptInTransaction(client, item.entryId, adminUserId, item.expectedVersion);
        } else {
          result = await discardInTransaction(client, item.entryId, adminUserId, item.expectedVersion);
        }
        results.push(result);
        await client.query('RELEASE SAVEPOINT bulk_item');
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT bulk_item');
        if (!(error instanceof ReviewError)) throw error;
        failures.push({ index, entryId: item.entryId, code: error.code });
      }
    }
    if (failures.length) throw new BulkReviewError(failures);
    return { applied: results.length, results };
  });
}
