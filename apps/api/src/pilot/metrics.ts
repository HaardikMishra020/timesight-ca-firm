import type { Pool } from 'pg';

export type PilotWindow = { from: string; toExclusive: string };

export type PilotMetrics = {
  window: PilotWindow;
  emails: Record<string, number>;
  entries: {
    extracted: number;
    autoConfirmed: number;
    reviewConfirmed: number;
    pending: number;
    discarded: number;
    superseded: number;
    /** Auto-confirmed entries an Admin later edited: errors that got past validation. */
    correctedAfterAuto: number;
  };
  rates: {
    /** Share of extracted lines confirmed without review (PRD pilot target about 80%). */
    autoAccept: number | null;
    /** Share of lines that needed a person: confirmed or discarded in review, or still pending. */
    review: number | null;
    /** Corrected auto-confirmed lines over all lines that were auto-confirmed; a lower bound. */
    observedError: number | null;
  };
  reviewReasons: Array<{ code: string; count: number }>;
};

const ratio = (part: number, whole: number) => (whole ? Math.round((part / whole) * 10_000) / 10_000 : null);

/**
 * Pilot metrics for emails sent in a window (PRD 10): extraction outcomes, auto-accept and review
 * rates, and the observed error rate. Counts only; no email content or descriptions are read.
 *
 * An Admin edit changes `confirmation_source` to 'admin', so a corrected auto-confirmation is an
 * entry with an `entry_edit` audit step and no review step. The 80% auto-accept figure is a pilot
 * measurement, never a reason to relax validation.
 */
export async function pilotMetrics(pool: Pool, window: PilotWindow): Promise<PilotMetrics> {
  const params = [window.from, window.toExclusive];
  const scope = `e.sent_at >= ($1::date::timestamp AT TIME ZONE COALESCE((SELECT timezone FROM firm_settings WHERE id), 'Asia/Kolkata'))
    AND e.sent_at < ($2::date::timestamp AT TIME ZONE COALESCE((SELECT timezone FROM firm_settings WHERE id), 'Asia/Kolkata'))`;
  const [emails, entries, reasons] = await Promise.all([
    pool.query<{ status: string; count: number }>(
      `SELECT e.status,count(*)::int AS count FROM emails e WHERE ${scope} GROUP BY e.status ORDER BY e.status`,
      params,
    ),
    pool.query<Record<keyof PilotMetrics['entries'], number>>(
      `WITH scoped AS (
         SELECT t.id,t.status,t.confirmation_source,
           EXISTS (SELECT 1 FROM entry_audit_log a WHERE a.entry_id=t.id AND a.action='entry_edit') AS edited,
           EXISTS (SELECT 1 FROM entry_audit_log a WHERE a.entry_id=t.id
                   AND a.action IN ('review_confirm','review_discard','bulk_assign_client')) AS reviewed
         FROM time_entries t JOIN emails e ON e.id=t.email_id WHERE ${scope})
       SELECT count(*) FILTER (WHERE status<>'superseded')::int AS extracted,
         count(*) FILTER (WHERE status='confirmed' AND confirmation_source='auto')::int AS "autoConfirmed",
         count(*) FILTER (WHERE status='confirmed' AND confirmation_source='admin' AND reviewed)::int
           AS "reviewConfirmed",
         count(*) FILTER (WHERE status='needs_review')::int AS pending,
         count(*) FILTER (WHERE status='discarded')::int AS discarded,
         count(*) FILTER (WHERE status='superseded')::int AS superseded,
         count(*) FILTER (WHERE status='confirmed' AND confirmation_source='admin' AND edited AND NOT reviewed)::int
           AS "correctedAfterAuto"
       FROM scoped`,
      params,
    ),
    pool.query<{ code: string; count: number }>(
      `SELECT r.code,count(DISTINCT r.entry_id)::int AS count FROM review_reasons r
       JOIN time_entries t ON t.id=r.entry_id JOIN emails e ON e.id=t.email_id
       WHERE ${scope} GROUP BY r.code ORDER BY count DESC,r.code`,
      params,
    ),
  ]);
  const counts = entries.rows[0]!;
  const everAuto = counts.autoConfirmed + counts.correctedAfterAuto;
  return {
    window,
    emails: Object.fromEntries(emails.rows.map((row) => [row.status, row.count])),
    entries: counts,
    rates: {
      autoAccept: ratio(everAuto, counts.extracted),
      review: ratio(counts.reviewConfirmed + counts.pending + counts.discarded, counts.extracted),
      observedError: ratio(counts.correctedAfterAuto, everAuto),
    },
    reviewReasons: reasons.rows,
  };
}
