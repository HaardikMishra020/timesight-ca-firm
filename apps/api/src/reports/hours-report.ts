import type { Pool } from 'pg';
import { compileHoursQuery, compilePendingHoursQuery, ReportFilters } from '../domain/report-query';
import { asReporting } from './reporting';

export type HoursReport = {
  confirmedMinutes: number;
  knownPendingMinutes: number;
  confirmedEntries: number;
  pendingEntriesWithMinutes: number;
  pendingEntriesMissingMinutes: number;
  unallocatedPendingEntriesAllTime: number;
};

/** Query reporting views as the reporting role; missing pending minutes are counted, never coerced into hours. */
export function getHoursReport(pool: Pool, filters: ReportFilters): Promise<HoursReport> {
  const confirmed = compileHoursQuery(filters, 'confirmed');
  const known = compilePendingHoursQuery(filters, 'known');
  const missing = compilePendingHoursQuery(filters, 'missing');
  return asReporting(pool, async (client) => {
    const confirmedResult = await client.query(confirmed.sql, confirmed.values);
    const pendingResult = await client.query(known.sql, known.values);
    const missingResult = await client.query(missing.sql, missing.values);
    const unallocatedResult = await client.query(`SELECT COUNT(*)::bigint AS count FROM reporting_entries
      WHERE status = 'needs_review' AND (client_id IS NULL OR work_date IS NULL)`);
    return {
      confirmedMinutes: Number(confirmedResult.rows[0].minutes),
      knownPendingMinutes: Number(pendingResult.rows[0].minutes),
      confirmedEntries: Number(confirmedResult.rows[0].entry_count),
      pendingEntriesWithMinutes: Number(pendingResult.rows[0].entry_count),
      pendingEntriesMissingMinutes: Number(missingResult.rows[0].entry_count),
      unallocatedPendingEntriesAllTime: Number(unallocatedResult.rows[0].count),
    };
  });
}
