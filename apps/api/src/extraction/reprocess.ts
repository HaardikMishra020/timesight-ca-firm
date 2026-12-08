import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

type Queryable = Pick<PoolClient, 'query'>;

export class ReprocessError extends Error {
  constructor(
    readonly code:
      | 'ADMIN_REQUIRED'
      | 'EMAIL_NOT_FOUND'
      | 'EMAIL_BUSY'
      | 'EMAIL_NOT_REPROCESSABLE'
      | 'EMPLOYEE_MISMATCH'
      | 'CORRECTING_EMAIL_NOT_PROCESSED'
      | 'CORRECTION_EXISTS'
      | 'CORRECTION_CYCLE'
      | 'INVALID_WORK_DATE',
  ) {
    super(code);
  }
}

async function requireAdmin(client: Queryable, adminUserId: string) {
  const editor = await client.query(
    `SELECT 1 FROM app_user_roles ur JOIN app_users u ON u.id=ur.user_id
     WHERE ur.user_id=$1 AND ur.role='admin' AND u.active=true`,
    [adminUserId],
  );
  if (editor.rowCount !== 1) throw new ReprocessError('ADMIN_REQUIRED');
}

async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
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

/**
 * Before a new run inserts entries: earlier pending rows and rows the system auto-confirmed become
 * `superseded` by this run, so a better parser, prompt or model can replace an automatic mistake.
 * Rows an Admin confirmed or corrected are protected (ADR: keep admin-confirmed entries unchanged).
 * Returns the protected source refs (their lines are not re-inserted, so a confirmed entry is never
 * duplicated) and the superseded IDs for successor links.
 */
export async function supersedePending(client: Queryable, emailId: string, runId: string) {
  const confirmed = await client.query<{ source_ref: string }>(
    "SELECT source_ref FROM time_entries WHERE email_id=$1 AND status='confirmed' AND confirmation_source='admin'",
    [emailId],
  );
  const superseded = await client.query<{ id: string; before_status: string }>(
    `WITH target AS (
       SELECT id,status FROM time_entries
       WHERE email_id=$1 AND (status='needs_review' OR (status='confirmed' AND confirmation_source='auto'))
       FOR UPDATE)
     UPDATE time_entries e SET status='superseded',superseded_in_run_id=$2,version=e.version+1,updated_at=now()
     FROM target WHERE e.id=target.id
     RETURNING e.id,target.status AS before_status`,
    [emailId, runId],
  );
  const ids = superseded.rows.map((row) => row.id);
  if (ids.length) {
    await client.query(
      'UPDATE review_reasons SET resolved_at=now(),updated_at=now() WHERE entry_id = ANY($1::uuid[]) AND resolved_at IS NULL',
      [ids],
    );
    await client.query(
      `INSERT INTO entry_audit_log(id,entry_id,actor_type,action,before_json,after_json)
       SELECT gen_random_uuid(),row.id,'system','reprocess_supersede',jsonb_build_object('status',row.status),
              jsonb_build_object('status','superseded','runId',$3::text)
       FROM unnest($1::uuid[],$2::text[]) AS row(id,status)`,
      [ids, superseded.rows.map((row) => row.before_status), runId],
    );
  }
  return { protectedRefs: new Set(confirmed.rows.map((row) => row.source_ref)), supersededIds: ids };
}

/** Points each superseded row at the new row for the same source, when there is one. */
export async function linkSuccessors(client: Queryable, supersededIds: string[], runId: string) {
  if (!supersededIds.length) return;
  await client.query(
    `UPDATE time_entries old SET superseded_by_id=new.id
     FROM time_entries new
     WHERE old.id = ANY($1::uuid[]) AND new.extraction_run_id=$2 AND new.source_ref=old.source_ref`,
    [supersededIds, runId],
  );
}

/**
 * Re-applies recorded corrections to a freshly processed original email, so reprocessing an
 * email that a later email corrected never brings its old entries back into totals.
 */
export async function applyCorrections(client: Queryable, emailId: string, runId: string) {
  const corrections = await client.query<{ correcting_email_id: string; work_dates: string[] | null; run_id: string }>(
    `SELECT c.correcting_email_id,c.work_dates::text[] AS work_dates,
       (SELECT r.id FROM extraction_runs r WHERE r.email_id=c.correcting_email_id AND r.status='completed'
        ORDER BY r.run_number DESC LIMIT 1) AS run_id
     FROM email_corrections c WHERE c.original_email_id=$1 ORDER BY c.created_at`,
    [emailId],
  );
  let superseded = 0;
  for (const correction of corrections.rows) {
    const result = await supersedeForCorrection(client, {
      originalEmailId: emailId,
      correctingEmailId: correction.correcting_email_id,
      correctingRunId: correction.run_id,
      workDates: correction.work_dates,
      onlyRunId: runId,
      actor: null,
    });
    superseded += result.length;
  }
  return superseded;
}

async function supersedeForCorrection(
  client: Queryable,
  input: {
    originalEmailId: string;
    correctingEmailId: string;
    correctingRunId: string;
    workDates: string[] | null;
    onlyRunId: string | null;
    actor: string | null;
  },
) {
  const result = await client.query<{ id: string; before_status: string }>(
    `WITH target AS (
       SELECT id,status FROM time_entries
       WHERE email_id=$1 AND status IN ('confirmed','needs_review')
         AND ($3::date[] IS NULL OR work_date = ANY($3::date[]))
         AND ($4::uuid IS NULL OR extraction_run_id=$4)
       FOR UPDATE)
     UPDATE time_entries e SET status='superseded',superseded_in_run_id=$2,version=e.version+1,updated_at=now()
     FROM target WHERE e.id=target.id
     RETURNING e.id,target.status AS before_status`,
    [input.originalEmailId, input.correctingRunId, input.workDates, input.onlyRunId],
  );
  const ids = result.rows.map((row) => row.id);
  if (!ids.length) return result.rows;
  await client.query(
    'UPDATE review_reasons SET resolved_at=now(),updated_at=now() WHERE entry_id = ANY($1::uuid[]) AND resolved_at IS NULL',
    [ids],
  );
  for (const row of result.rows) {
    await client.query(
      `INSERT INTO entry_audit_log(id,entry_id,changed_by_id,actor_type,action,before_json,after_json)
       VALUES ($1,$2,$3,$4,'correction_supersede',$5,$6)`,
      [
        randomUUID(),
        row.id,
        input.actor,
        input.actor ? 'user' : 'system',
        JSON.stringify({ status: row.before_status }),
        JSON.stringify({ status: 'superseded', correctingEmailId: input.correctingEmailId }),
      ],
    );
  }
  return result.rows;
}

/**
 * Queues emails for another extraction run (for example after a layout approval, new categories or
 * a new model). Only finished, non-synthetic emails qualify; the whole request fails if any does not.
 */
export async function requestReprocess(pool: Pool, adminUserId: string, emailIds: string[]) {
  const unique = [...new Set(emailIds)].sort();
  return inTransaction(pool, async (client) => {
    await requireAdmin(client, adminUserId);
    for (const id of unique) {
      const email = await client.query<{ status: string; raw_object_key: string }>(
        'SELECT status,raw_object_key FROM emails WHERE id=$1 FOR UPDATE',
        [id],
      );
      const row = email.rows[0];
      if (!row) throw new ReprocessError('EMAIL_NOT_FOUND');
      if (row.status === 'queued') throw new ReprocessError('EMAIL_BUSY');
      if (row.raw_object_key.startsWith('synthetic://')) throw new ReprocessError('EMAIL_NOT_REPROCESSABLE');
      await client.query(
        `UPDATE emails SET status='queued',status_reason=NULL,processing_attempts=0,processing_available_at=now(),
           processing_version=processing_version+1,updated_at=now() WHERE id=$1`,
        [id],
      );
      await client.query(
        `INSERT INTO entity_audit_log(id,entity_type,entity_id,action,actor_type,changed_by_id,before_json)
         VALUES ($1,'email',$2,'reprocess','user',$3,$4)`,
        [randomUUID(), id, adminUserId, JSON.stringify({ status: row.status })],
      );
    }
    return { queued: unique };
  });
}

/** Finished emails that still have entries pending review (the PRD's "reprocess with new model"). */
export async function emailsWithPendingEntries(pool: Pool, limit: number) {
  const result = await pool.query<{ id: string }>(
    `SELECT e.id FROM emails e
     WHERE e.status IN ('processed','partial') AND e.raw_object_key NOT LIKE 'synthetic://%'
       AND EXISTS (SELECT 1 FROM time_entries t WHERE t.email_id=e.id AND t.status='needs_review')
     ORDER BY e.sent_at LIMIT $1`,
    [limit],
  );
  return result.rows.map((row) => row.id);
}

/**
 * Records that `correctingEmailId` corrects `originalEmailId` (same employee). The original's
 * active entries, or only those on `workDates`, become superseded, including confirmed ones: the
 * Admin's explicit decision is what lets a correction replace confirmed time without double counting.
 */
export async function recordCorrection(
  pool: Pool,
  adminUserId: string,
  input: { correctingEmailId: string; originalEmailId: string; workDates?: string[] | null },
) {
  const workDates = input.workDates?.length ? [...new Set(input.workDates)].sort() : null;
  if (workDates?.some((date) => !isIsoDate(date))) throw new ReprocessError('INVALID_WORK_DATE');
  return inTransaction(pool, async (client) => {
    await requireAdmin(client, adminUserId);
    const emails = await client.query<{ id: string; employee_id: string; status: string }>(
      'SELECT id,employee_id,status FROM emails WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      [[input.correctingEmailId, input.originalEmailId]],
    );
    const correcting = emails.rows.find((row) => row.id === input.correctingEmailId);
    const original = emails.rows.find((row) => row.id === input.originalEmailId);
    if (!correcting || !original || correcting.id === original.id) throw new ReprocessError('EMAIL_NOT_FOUND');
    if (correcting.employee_id !== original.employee_id) throw new ReprocessError('EMPLOYEE_MISMATCH');
    const run = await client.query<{ id: string }>(
      `SELECT id FROM extraction_runs WHERE email_id=$1 AND status='completed' ORDER BY run_number DESC LIMIT 1`,
      [correcting.id],
    );
    if (!run.rows[0] || correcting.status === 'queued') throw new ReprocessError('CORRECTING_EMAIL_NOT_PROCESSED');
    // Adding correcting→original closes a cycle if original already (transitively) corrects correcting.
    const cycle = await client.query(
      `WITH RECURSIVE chain(email_id) AS (
         SELECT $1::uuid
         UNION SELECT c.original_email_id FROM email_corrections c JOIN chain ON c.correcting_email_id=chain.email_id)
       SELECT 1 FROM chain WHERE email_id=$2`,
      [original.id, correcting.id],
    );
    if (cycle.rowCount) throw new ReprocessError('CORRECTION_CYCLE');
    const inserted = await client.query(
      `INSERT INTO email_corrections(id,correcting_email_id,original_email_id,work_dates,created_by_id)
       VALUES ($1,$2,$3,$4::date[],$5) ON CONFLICT(correcting_email_id,original_email_id) DO NOTHING`,
      [randomUUID(), correcting.id, original.id, workDates, adminUserId],
    );
    if (!inserted.rowCount) throw new ReprocessError('CORRECTION_EXISTS');
    const superseded = await supersedeForCorrection(client, {
      originalEmailId: original.id,
      correctingEmailId: correcting.id,
      correctingRunId: run.rows[0].id,
      workDates,
      onlyRunId: null,
      actor: adminUserId,
    });
    const counts = {
      confirmed: superseded.filter((row) => row.before_status === 'confirmed').length,
      pending: superseded.filter((row) => row.before_status === 'needs_review').length,
    };
    await client.query(
      `INSERT INTO entity_audit_log(id,entity_type,entity_id,action,actor_type,changed_by_id,after_json)
       VALUES ($1,'email',$2,'correction','user',$3,$4)`,
      [
        randomUUID(),
        original.id,
        adminUserId,
        JSON.stringify({ correctingEmailId: correcting.id, workDates, supersededEntries: counts }),
      ],
    );
    return { originalEmailId: original.id, correctingEmailId: correcting.id, superseded: counts };
  });
}

function isIsoDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
