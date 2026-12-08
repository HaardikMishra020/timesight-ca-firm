import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { AiUnavailableCode, AiUsageRecord } from './ai-gateway';
import type { AiErrorCode } from './provider';

type Queryable = Pick<PoolClient, 'query'> | Pool;

/** How long a transient outage (timeout, rate limit, provider down) pauses AI work. */
export const TRANSIENT_PAUSE = "interval '15 minutes'";
/** Held emails are looked at again after this long; they never spend a processing attempt. */
export const HOLD_DELAY = "interval '15 minutes'";

/** Gateway failures that pause the pipeline instead of failing the email (PRD B-8). */
export const PAUSE_ERRORS: ReadonlySet<AiErrorCode> = new Set([
  'AI_AUTH_FAILED',
  'AI_RATE_LIMITED',
  'AI_UNAVAILABLE',
  'AI_TIMEOUT',
]);
/** Gateway answers that mean "not now": the email waits in the queue. */
export const HOLD_CODES: ReadonlySet<AiUnavailableCode> = new Set(['AI_PAUSED', 'AI_BUDGET_EXCEEDED']);

/** The email needs AI that is paused or over budget; it stays queued and is not failed. */
export class AiHold extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/**
 * A provider rejected a key: that connection becomes `invalid` and is no longer routed to until
 * an Admin saves a working key. Recorded as a system audit row with codes only.
 */
export async function markRejectedKeys(db: Queryable, usage: AiUsageRecord[]) {
  const rejected = [...new Set(usage.filter((u) => u.errorCode === 'AI_AUTH_FAILED').map((u) => u.connectionId))];
  for (const id of rejected) {
    const updated = await db.query(
      `UPDATE ai_connections SET status='invalid',last_error_code='AI_AUTH_FAILED',updated_at=now()
       WHERE id=$1 AND status='active' RETURNING id`,
      [id],
    );
    if (updated.rowCount) {
      await db.query(
        `INSERT INTO entity_audit_log(id,entity_type,entity_id,action,actor_type,before_json,after_json)
         VALUES ($1,'ai_connection',$2,'key_rejected','system',$3,$4)`,
        [randomUUID(), id, JSON.stringify({ status: 'active' }), JSON.stringify({ status: 'invalid' })],
      );
    }
  }
}

/**
 * Pauses AI work. A rejected key pauses until an Admin fixes it (`paused_until` NULL); a transient
 * outage pauses briefly and then lets the next email try again. An open-ended pause is never
 * shortened by a later transient one.
 */
export async function pauseAi(db: Queryable, code: AiErrorCode, usage: AiUsageRecord[]) {
  await markRejectedKeys(db, usage);
  const indefinite = code === 'AI_AUTH_FAILED';
  await db.query(
    `UPDATE ai_settings SET
       paused_until=CASE
         WHEN $1 THEN NULL
         WHEN paused_at IS NOT NULL AND paused_until IS NULL THEN NULL
         ELSE now()+${TRANSIENT_PAUSE} END,
       paused_reason=CASE WHEN paused_at IS NOT NULL AND paused_until IS NULL AND NOT $1 THEN paused_reason ELSE $2 END,
       paused_at=COALESCE(paused_at,now()),updated_at=now()
     WHERE id=true`,
    [indefinite, code],
  );
}

/** Clears the pause and releases held emails to the worker at once. */
export async function resumeAi(db: Queryable) {
  await db.query(
    'UPDATE ai_settings SET paused_at=NULL,paused_until=NULL,paused_reason=NULL,updated_at=now() WHERE id=true',
  );
  const released = await db.query(
    `UPDATE emails SET processing_available_at=now(),updated_at=now()
     WHERE status='queued' AND status_reason IN ('ai_paused','ai_budget_exceeded')`,
  );
  return released.rowCount ?? 0;
}
