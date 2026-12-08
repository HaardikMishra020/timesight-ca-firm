import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { requireAdmin, withTransaction } from '../review/review-actions';
import { enqueueObjectDeletions, runObjectDeletions } from '../storage/object-cleanup';
import { ObjectStore } from '../storage/object-store';

export class DeleteEmailError extends Error {
  constructor(readonly code: 'EMAIL_NOT_FOUND' | 'EMAIL_BUSY') {
    super(code);
  }
}

type EmailRow = {
  id: string;
  gmail_connection_id: string;
  gmail_message_id: string;
  employee_id: string;
  status: string;
  leased: boolean;
  raw_object_key: string;
};

export type DeleteEmailResult = {
  id: string;
  deleted: true;
  /** Entries removed with the email, by status. */
  entries: Record<string, number>;
  /** Minutes that leave report totals (confirmed) and pending coverage (needs review). */
  minutesRemoved: { confirmed: number; pending: number };
  /** Entries of corrected emails that count again because the correction is gone. */
  restoredEntries: number;
  /** Corrected emails queued again so their pending lines are rebuilt. */
  requeuedEmailIds: string[];
  /** `pending` objects are owed: the cleanup worker retries until the store confirms. */
  objects: { total: number; deleted: number; pending: number };
  cleanup: 'complete' | 'pending';
};

/**
 * Deletes one email and everything derived from it (PRD 6.10): entries, review reasons, runs,
 * attachments, entry audit history, learning examples and corrections, then its raw MIME and
 * attachment objects. The database part is one transaction; object keys are queued in it and
 * deleted after COMMIT, so a store outage leaves an owed, retried deletion and a `pending` result,
 * never a silent success. A tombstone stops a Gmail rescan from importing the message again.
 *
 * Totals reconcile because reports are computed from live rows: there is no summary cache yet,
 * so there is nothing else to invalidate. If this email corrected others, their superseded
 * confirmed entries count again and those emails are queued to rebuild their pending lines.
 */
export async function deleteEmail(
  pool: Pool,
  objects: ObjectStore,
  adminUserId: string,
  emailId: string,
): Promise<DeleteEmailResult> {
  const outcome = await withTransaction(pool, (client) => deleteInTransaction(client, adminUserId, emailId));
  const run = await runObjectDeletions(pool, objects, { ids: outcome.cleanupIds });
  const { cleanupIds, ...result } = outcome;
  return {
    ...result,
    objects: { total: cleanupIds.length, deleted: run.deleted, pending: run.pending },
    cleanup: run.pending ? 'pending' : 'complete',
  };
}

async function deleteInTransaction(client: PoolClient, adminUserId: string, emailId: string) {
  await requireAdmin(client, adminUserId);
  const locked = await client.query<EmailRow>(
    `SELECT id,gmail_connection_id,gmail_message_id,employee_id,status,raw_object_key,
       (status='queued' AND processing_available_at>now()) AS leased
     FROM emails WHERE id=$1 FOR UPDATE`,
    [emailId],
  );
  const email = locked.rows[0];
  if (!email) throw new DeleteEmailError('EMAIL_NOT_FOUND');
  // A worker holds the lease and is extracting right now; deleting under it would race its commit.
  if (email.leased) throw new DeleteEmailError('EMAIL_BUSY');

  const stats = await client.query<{ status: string; count: number; minutes: number }>(
    `SELECT status,count(*)::int AS count,COALESCE(sum(minutes),0)::int AS minutes
     FROM time_entries WHERE email_id=$1 GROUP BY status`,
    [emailId],
  );
  const attachments = await client.query<{ object_key: string }>(
    'SELECT object_key FROM email_attachments WHERE email_id=$1',
    [emailId],
  );
  const keys = [email.raw_object_key, ...attachments.rows.map((row) => row.object_key)];

  const { restored, originals } = await undoCorrections(client, adminUserId, emailId);
  // Successor links from other emails never point here today; clear any so the delete cannot fail.
  await client.query(
    `UPDATE time_entries SET superseded_by_id=NULL
     WHERE email_id<>$1 AND superseded_by_id IN (SELECT id FROM time_entries WHERE email_id=$1)`,
    [emailId],
  );

  await client.query('DELETE FROM emails WHERE id=$1', [emailId]);
  await client.query(
    `INSERT INTO deleted_gmail_messages(gmail_connection_id,gmail_message_id,deleted_by_id) VALUES ($1,$2,$3)
     ON CONFLICT DO NOTHING`,
    [email.gmail_connection_id, email.gmail_message_id, adminUserId],
  );
  const cleanupIds = await enqueueObjectDeletions(client, keys, 'email_deleted', emailId);
  const requeued = await requeue(client, adminUserId, originals);

  const entries: Record<string, number> = {};
  for (const row of stats.rows) entries[row.status] = row.count;
  const minute = (status: string) => stats.rows.find((row) => row.status === status)?.minutes ?? 0;
  const minutesRemoved = { confirmed: minute('confirmed'), pending: minute('needs_review') };
  // Metadata only: no subject, body, filenames or object keys.
  await client.query(
    `INSERT INTO entity_audit_log(id,entity_type,entity_id,action,actor_type,changed_by_id,before_json)
     VALUES ($1,'email',$2,'delete','user',$3,$4)`,
    [
      randomUUID(),
      emailId,
      adminUserId,
      JSON.stringify({
        status: email.status,
        employeeId: email.employee_id,
        gmailMessageId: email.gmail_message_id,
        entries,
        minutesRemoved,
        objects: cleanupIds.length,
        restoredEntries: restored,
        requeuedEmailIds: requeued,
      }),
    ],
  );
  return {
    id: emailId,
    deleted: true as const,
    entries,
    minutesRemoved,
    restoredEntries: restored,
    requeuedEmailIds: requeued,
    cleanupIds,
  };
}

/**
 * Entries of other emails superseded by this email's corrections. Their FK to this email's runs is
 * cleared; the latest confirmed one per source line is confirmed again when no active entry has
 * taken its place. Pending lines are not resurrected here; the original email is reprocessed.
 */
async function undoCorrections(client: PoolClient, adminUserId: string, emailId: string) {
  const corrected = await client.query<{ original_email_id: string }>(
    'SELECT original_email_id FROM email_corrections WHERE correcting_email_id=$1',
    [emailId],
  );
  const restored = await client.query<{ id: string }>(
    `WITH candidates AS (
       SELECT DISTINCT ON (t.email_id,t.source_ref) t.id,t.email_id,t.source_ref
       FROM time_entries t
       JOIN extraction_runs r ON r.id=t.superseded_in_run_id AND r.email_id=$1
       JOIN LATERAL (SELECT a.before_json->>'status' AS before FROM entry_audit_log a
                     WHERE a.entry_id=t.id AND a.action='correction_supersede'
                     ORDER BY a.created_at DESC LIMIT 1) last ON last.before='confirmed'
       WHERE t.email_id<>$1 AND t.status='superseded'
       ORDER BY t.email_id,t.source_ref,t.updated_at DESC,t.id)
     UPDATE time_entries t SET status='confirmed',superseded_in_run_id=NULL,version=t.version+1,updated_at=now()
     FROM candidates c
     WHERE t.id=c.id AND NOT EXISTS (
       SELECT 1 FROM time_entries o WHERE o.email_id=c.email_id AND o.source_ref=c.source_ref
         AND o.status IN ('confirmed','needs_review'))
     RETURNING t.id`,
    [emailId],
  );
  if (restored.rows.length) {
    await client.query(
      `INSERT INTO entry_audit_log(id,entry_id,changed_by_id,actor_type,action,before_json,after_json)
       SELECT gen_random_uuid(),entry_id,$2,'user','correction_restore',
         jsonb_build_object('status','superseded','correctingEmailId',$3::uuid),jsonb_build_object('status','confirmed')
       FROM unnest($1::uuid[]) AS entry_id`,
      [restored.rows.map((row) => row.id), adminUserId, emailId],
    );
  }
  const detached = await client.query<{ email_id: string }>(
    `UPDATE time_entries t SET superseded_in_run_id=NULL,updated_at=now()
     FROM extraction_runs r WHERE r.id=t.superseded_in_run_id AND r.email_id=$1 AND t.email_id<>$1
     RETURNING t.email_id`,
    [emailId],
  );
  const originals = new Set([
    ...corrected.rows.map((row) => row.original_email_id),
    ...detached.rows.map((row) => row.email_id),
  ]);
  return { restored: restored.rows.length, originals: [...originals].sort() };
}

/** Queues corrected emails for a new run; synthetic fixtures and already-queued emails are skipped. */
async function requeue(client: PoolClient, adminUserId: string, emailIds: string[]) {
  if (!emailIds.length) return [];
  const queued = await client.query<{ id: string; before: string }>(
    `UPDATE emails e SET status='queued',status_reason=NULL,processing_attempts=0,processing_available_at=now(),
       processing_version=e.processing_version+1,updated_at=now()
     FROM (SELECT id,status FROM emails WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE) old
     WHERE e.id=old.id AND old.status<>'queued' AND e.raw_object_key NOT LIKE 'synthetic://%'
     RETURNING e.id,old.status AS before`,
    [emailIds],
  );
  for (const row of queued.rows) {
    await client.query(
      `INSERT INTO entity_audit_log(id,entity_type,entity_id,action,actor_type,changed_by_id,before_json,after_json)
       VALUES ($1,'email',$2,'reprocess','user',$3,$4,$5)`,
      [
        randomUUID(),
        row.id,
        adminUserId,
        JSON.stringify({ status: row.before }),
        JSON.stringify({ reason: 'correction_deleted' }),
      ],
    );
  }
  return queued.rows.map((row) => row.id).sort();
}
