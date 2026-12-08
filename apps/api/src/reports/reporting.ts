import type { Pool, PoolClient } from 'pg';
import { addDays, previousPeriod, resolvePeriod, todayIn, type PeriodPreset } from '../domain/periods';
import {
  compileEntriesQuery,
  compileGroupedHoursQuery,
  compileMissingDaysQuery,
  compileTotalsQuery,
  compileTrendQuery,
  type Dimension,
  type EntriesCursor,
  type EntryStatus,
  type ReportFilters,
  type ReportQuery,
  type TrendBucket,
} from '../domain/report-query';

export const REPORTING_ROLE = 'timesight_reporting';

/**
 * Runs report SQL in a read-only transaction as the SELECT-only reporting role, so a report query
 * can read only the reporting views and can never write, whatever its text.
 */
export async function asReporting<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query(`SET LOCAL ROLE ${REPORTING_ROLE}`);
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

const run = (client: PoolClient, query: ReportQuery) => client.query(query.sql, query.values);
const int = (value: unknown) => Number(value ?? 0);

export type FilterInput = {
  period?: PeriodPreset;
  from?: string;
  toExclusive?: string;
  clientId?: string;
  employeeId?: string;
  categoryId?: string;
};

/**
 * Turns request filters into a half-open range in the firm calendar. A preset is resolved from
 * today's date in the firm timezone and the configured financial-year start. A merged client or
 * category ID resolves to the record it was merged into, so old links still show the right total.
 */
export async function resolveFilters(pool: Pool, input: FilterInput, now = new Date()) {
  let period: { from: string; toExclusive: string; label: string | null };
  if (input.period) {
    const settings = await pool.query<{ timezone: string; financial_year_start_month: number }>(
      'SELECT timezone,financial_year_start_month FROM firm_settings WHERE id=true',
    );
    const row = settings.rows[0] ?? { timezone: 'Asia/Kolkata', financial_year_start_month: 4 };
    period = resolvePeriod(input.period, todayIn(row.timezone, now), row.financial_year_start_month);
  } else {
    if (!input.from || !input.toExclusive) throw new Error('A period or a from/toExclusive range is required');
    period = { from: input.from, toExclusive: input.toExclusive, label: null };
  }
  const live = async (table: 'clients' | 'categories', id?: string) => {
    if (!id) return undefined;
    const result = await pool.query<{ id: string }>(
      `SELECT COALESCE(merged_into_id,id) AS id FROM ${table} WHERE id=$1`,
      [id],
    );
    return result.rows[0]?.id ?? id;
  };
  const filters: ReportFilters = {
    from: period.from,
    toExclusive: period.toExclusive,
    clientId: await live('clients', input.clientId),
    employeeId: input.employeeId,
    categoryId: await live('categories', input.categoryId),
  };
  return { filters, period };
}

export type Totals = {
  confirmedMinutes: number;
  confirmedEntries: number;
  pendingMinutes: number;
  pendingEntries: number;
  pendingEntriesMissingMinutes: number;
};

async function totals(client: PoolClient, filters: ReportFilters): Promise<Totals> {
  const row = (await run(client, compileTotalsQuery(filters))).rows[0];
  return {
    confirmedMinutes: int(row.confirmed_minutes),
    confirmedEntries: int(row.confirmed_entries),
    pendingMinutes: int(row.pending_minutes),
    pendingEntries: int(row.pending_entries),
    pendingEntriesMissingMinutes: int(row.pending_missing_minutes),
  };
}

/** Headline totals with the pending badge, the same figures for the previous period, and gaps. */
export function overview(pool: Pool, filters: ReportFilters) {
  return asReporting(pool, async (client) => {
    const current = await totals(client, filters);
    const before = await totals(client, { ...filters, ...previousPeriod(filters) });
    // Pending lines with no client or no date cannot be placed in any period; counted all-time.
    const unallocated = await client.query<{ count: string }>(
      `SELECT count(*)::bigint AS count FROM reporting_entries
       WHERE status = 'needs_review' AND (client_id IS NULL OR work_date IS NULL)`,
    );
    return {
      ...current,
      previous: { confirmedMinutes: before.confirmedMinutes, pendingMinutes: before.pendingMinutes },
      unallocatedPendingEntriesAllTime: int(unallocated.rows[0]!.count),
    };
  });
}

export function breakdown(pool: Pool, filters: ReportFilters, groupBy: Dimension) {
  return asReporting(pool, async (client) => {
    const rows = (await run(client, compileGroupedHoursQuery(filters, groupBy))).rows;
    return rows.map((row: Record<string, unknown>) => ({
      id: row.id as string | null,
      name: row.name as string | null,
      minutes: int(row.minutes),
      entry_count: int(row.entry_count),
      pending_minutes: int(row.pending_minutes),
      pending_count: int(row.pending_count),
    }));
  });
}

export function trend(pool: Pool, filters: ReportFilters, bucket: TrendBucket) {
  return asReporting(pool, async (client) => {
    const rows = (await run(client, compileTrendQuery(filters, bucket))).rows;
    return rows.map((row: Record<string, unknown>) => ({
      bucket: row.bucket as string,
      minutes: int(row.minutes),
      pendingMinutes: int(row.pending_minutes),
    }));
  });
}

const encode = (cursor: EntriesCursor) => Buffer.from(JSON.stringify(cursor)).toString('base64url');
export function decodeEntriesCursor(raw: string): EntriesCursor | null {
  try {
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<EntriesCursor>;
    return typeof value.workDate === 'string' && typeof value.id === 'string'
      ? { workDate: value.workDate, id: value.id }
      : null;
  } catch {
    return null;
  }
}

/**
 * Drill-down: the entries behind a figure, plus the totals of exactly the same filter so the
 * page can show that the list adds up to the number that was clicked.
 */
export function entries(
  pool: Pool,
  filters: ReportFilters,
  options: { status: EntryStatus; limit: number; cursor?: EntriesCursor },
) {
  return asReporting(pool, async (client) => {
    const rows = (await run(client, compileEntriesQuery(filters, options.status, options.limit, options.cursor)))
      .rows as Array<Record<string, unknown> & { id: string; work_date: string }>;
    const page = rows.slice(0, options.limit);
    const sum = await totals(client, filters);
    const last = page.at(-1);
    return {
      totals: sum,
      nextCursor: rows.length > options.limit && last ? encode({ workDate: last.work_date, id: last.id }) : null,
      items: page.map((row) => ({
        id: row.id,
        status: row.status,
        workDate: row.work_date,
        workDateInferred: row.work_date_inferred,
        minutes: row.minutes,
        description: row.description,
        clientId: row.client_id,
        clientName: row.client_name,
        employeeId: row.employee_id,
        employeeName: row.employee_name,
        categoryId: row.category_id,
        categoryName: row.category_name,
        confirmationSource: row.confirmation_source,
        source: {
          emailId: row.email_id,
          gmailMessageId: row.gmail_message_id,
          sentAt: row.sent_at,
          sourceRef: row.source_ref,
        },
      })),
    };
  });
}

/** Working days up to and including today in the firm's timezone on which nobody logged time. */
export async function missingDays(pool: Pool, filters: ReportFilters, now = new Date()) {
  const settings = await pool.query<{ timezone: string }>('SELECT timezone FROM firm_settings WHERE id=true');
  const tomorrow = addDays(todayIn(settings.rows[0]?.timezone ?? 'Asia/Kolkata', now), 1);
  return asReporting(pool, async (client) => {
    const rows = (await run(client, compileMissingDaysQuery(filters, tomorrow))).rows;
    return rows.map((row: Record<string, unknown>) => ({
      employeeId: row.employee_id as string,
      employeeName: row.employee_name as string,
      day: row.day as string,
    }));
  });
}

/** CSV export of the filtered entries (PRD D-7). Cells that could start a formula are escaped. */
export async function entriesCsv(pool: Pool, filters: ReportFilters, status: EntryStatus) {
  const lines = [['work_date', 'status', 'employee', 'client', 'category', 'minutes', 'hours', 'description']];
  let cursor: EntriesCursor | undefined;
  for (let page = 0; page < 200; page++) {
    const result = await entries(pool, filters, { status, limit: 500, cursor });
    for (const item of result.items) {
      const minutes = item.minutes as number | null;
      lines.push([
        item.workDate,
        item.status as string,
        item.employeeName as string,
        (item.clientName as string | null) ?? '',
        (item.categoryName as string | null) ?? '',
        minutes === null ? '' : String(minutes),
        minutes === null ? '' : (minutes / 60).toFixed(2),
        item.description as string,
      ]);
    }
    if (!result.nextCursor) break;
    cursor = decodeEntriesCursor(result.nextCursor) ?? undefined;
  }
  return lines.map((cells) => cells.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function csvCell(value: string) {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}
