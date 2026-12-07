import type { Pool } from 'pg';
import { compileHoursQuery, ReportFilters } from '../domain/report-query';

export type HoursReport = {
  confirmedMinutes: number;
  knownPendingMinutes: number;
  confirmedEntries: number;
  pendingEntriesWithMinutes: number;
  pendingEntriesMissingMinutes: number;
  unallocatedPendingEntriesAllTime: number;
};

/** Query reporting views; missing pending minutes are counted, never coerced into hours. */
export async function getHoursReport(pool: Pool, filters: ReportFilters): Promise<HoursReport> {
  const confirmed = compileHoursQuery(filters, 'confirmed');
  const pending = compileHoursQuery(filters, 'pending');
  const missing = pending.sql.replace(
    'COALESCE(SUM(minutes), 0)::bigint AS minutes, COUNT(*)::bigint AS entry_count',
    '0::bigint AS minutes, COUNT(*)::bigint AS entry_count'
  ) + ' AND minutes IS NULL';
  const known = pending.sql + ' AND minutes IS NOT NULL';
  const [confirmedResult, pendingResult, missingResult, unallocatedResult] = await Promise.all([
    pool.query(confirmed.sql, confirmed.values),
    pool.query(known, pending.values),
    pool.query(missing, pending.values),
    pool.query(`SELECT COUNT(*)::bigint AS count FROM time_entries
      WHERE status = 'needs_review' AND (client_id IS NULL OR work_date IS NULL)`)
  ]);
  return {
    confirmedMinutes: Number(confirmedResult.rows[0].minutes),
    knownPendingMinutes: Number(pendingResult.rows[0].minutes),
    confirmedEntries: Number(confirmedResult.rows[0].entry_count),
    pendingEntriesWithMinutes: Number(pendingResult.rows[0].entry_count),
    pendingEntriesMissingMinutes: Number(missingResult.rows[0].entry_count),
    unallocatedPendingEntriesAllTime: Number(unallocatedResult.rows[0].count)
  };
}

