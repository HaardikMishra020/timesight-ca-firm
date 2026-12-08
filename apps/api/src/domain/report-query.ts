export type ReportFilters = {
  from: string;
  toExclusive: string;
  clientId?: string;
  employeeId?: string;
  categoryId?: string;
};

export type ReportQuery = { sql: string; values: unknown[] };

function whereFor(filters: ReportFilters): { clauses: string[]; values: unknown[] } {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(filters.from) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(filters.toExclusive) ||
    filters.from >= filters.toExclusive
  )
    throw new Error('Invalid report period');
  const values: unknown[] = [filters.from, filters.toExclusive];
  const clauses = ['work_date >= $1', 'work_date < $2'];
  const add = (column: string, value?: string) => {
    if (value === undefined) return;
    values.push(value);
    clauses.push(`${column} = $${values.length}`);
  };
  add('client_id', filters.clientId);
  add('employee_id', filters.employeeId);
  add('category_id', filters.categoryId);
  return { clauses, values };
}

/** The caller selects one of two fixed status modes; identifiers never enter SQL text. */
export function compileHoursQuery(filters: ReportFilters, status: 'confirmed' | 'pending'): ReportQuery {
  const { clauses, values } = whereFor(filters);
  const view = status === 'confirmed' ? 'reporting_confirmed_entries' : 'reporting_pending_entries';
  return {
    sql: `SELECT COALESCE(SUM(minutes), 0)::bigint AS minutes, COUNT(*)::bigint AS entry_count FROM ${view} WHERE ${clauses.join(' AND ')}`,
    values,
  };
}

export function compilePendingHoursQuery(filters: ReportFilters, completeness: 'known' | 'missing'): ReportQuery {
  const { clauses, values } = whereFor(filters);
  clauses.push(completeness === 'known' ? 'minutes IS NOT NULL' : 'minutes IS NULL');
  return {
    sql: `SELECT COALESCE(SUM(minutes), 0)::bigint AS minutes, COUNT(*)::bigint AS entry_count
      FROM reporting_pending_entries WHERE ${clauses.join(' AND ')}`,
    values,
  };
}

const dimensions = {
  client: ['client_id', 'client_name'],
  employee: ['employee_id', 'employee_name'],
  category: ['category_id', 'category_name'],
} as const;
export type Dimension = keyof typeof dimensions;

/** Literal status predicates (never parameters) so PostgreSQL can use the partial indexes. */
const CONFIRMED = "status = 'confirmed'";
const PENDING = "status = 'needs_review'";

/** Confirmed and pending figures over the same rows: the headline, its badge and the gaps. */
export function compileTotalsQuery(filters: ReportFilters): ReportQuery {
  const { clauses, values } = whereFor(filters);
  return {
    sql: `SELECT COALESCE(SUM(minutes) FILTER (WHERE ${CONFIRMED}), 0)::bigint AS confirmed_minutes,
        COUNT(*) FILTER (WHERE ${CONFIRMED})::bigint AS confirmed_entries,
        COALESCE(SUM(minutes) FILTER (WHERE ${PENDING}), 0)::bigint AS pending_minutes,
        COUNT(*) FILTER (WHERE ${PENDING} AND minutes IS NOT NULL)::bigint AS pending_entries,
        COUNT(*) FILTER (WHERE ${PENDING} AND minutes IS NULL)::bigint AS pending_missing_minutes
      FROM reporting_entries WHERE ${clauses.join(' AND ')}`,
    values,
  };
}

/**
 * Totals per client, employee or category. Confirmed minutes are the headline; pending minutes
 * are the per-row "+X h pending review" badge. Pending rows without a client (unallocated) form
 * their own group with a NULL id. Every group a filter can produce is returned, so a list total
 * always equals the overall total.
 */
export function compileGroupedHoursQuery(filters: ReportFilters, groupBy: string): ReportQuery {
  const columns = dimensions[groupBy as Dimension];
  if (!columns) throw new Error('Unsupported report dimension');
  const { clauses, values } = whereFor(filters);
  const [id, name] = columns;
  return {
    sql: `SELECT ${id} AS id, ${name} AS name,
        COALESCE(SUM(minutes) FILTER (WHERE ${CONFIRMED}), 0)::bigint AS minutes,
        COUNT(*) FILTER (WHERE ${CONFIRMED})::bigint AS entry_count,
        COALESCE(SUM(minutes) FILTER (WHERE ${PENDING}), 0)::bigint AS pending_minutes,
        COUNT(*) FILTER (WHERE ${PENDING})::bigint AS pending_count
      FROM reporting_entries
      WHERE ${clauses.join(' AND ')} GROUP BY ${id}, ${name}
      ORDER BY minutes DESC, pending_minutes DESC, name ASC NULLS LAST LIMIT 2000`,
    values,
  };
}

export const TREND_BUCKETS = ['day', 'week', 'month'] as const;
export type TrendBucket = (typeof TREND_BUCKETS)[number];

/** Confirmed and pending minutes per day, Monday-start week or month, with empty buckets as zero. */
export function compileTrendQuery(filters: ReportFilters, bucket: TrendBucket): ReportQuery {
  if (!TREND_BUCKETS.includes(bucket)) throw new Error('Unsupported trend bucket');
  const { clauses, values } = whereFor(filters);
  const step = `interval '1 ${bucket}'`;
  return {
    sql: `WITH totals AS (
        SELECT date_trunc('${bucket}', work_date)::date AS bucket,
          COALESCE(SUM(minutes) FILTER (WHERE ${CONFIRMED}), 0)::bigint AS minutes,
          COALESCE(SUM(minutes) FILTER (WHERE ${PENDING}), 0)::bigint AS pending_minutes
        FROM reporting_entries WHERE ${clauses.join(' AND ')} GROUP BY 1)
      SELECT b.bucket::date::text AS bucket, COALESCE(t.minutes, 0)::bigint AS minutes,
        COALESCE(t.pending_minutes, 0)::bigint AS pending_minutes
      FROM generate_series(date_trunc('${bucket}', $1::date), $2::date - 1, ${step}) AS b(bucket)
      LEFT JOIN totals t ON t.bucket = b.bucket::date ORDER BY b.bucket`,
    values,
  };
}

export type EntryStatus = 'confirmed' | 'pending' | 'all';
export type EntriesCursor = { workDate: string; id: string };

/**
 * Drill-down rows behind any figure (PRD D-5): the same filter compiler and view as the totals,
 * newest first with keyset paging. Each row carries its source email reference.
 */
export function compileEntriesQuery(
  filters: ReportFilters,
  status: EntryStatus,
  limit: number,
  cursor?: EntriesCursor,
): ReportQuery {
  const { clauses, values } = whereFor(filters);
  if (status === 'confirmed') clauses.push(CONFIRMED);
  if (status === 'pending') clauses.push(PENDING);
  if (cursor) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cursor.workDate) || !/^[0-9a-f-]{36}$/i.test(cursor.id)) {
      throw new Error('Invalid cursor');
    }
    values.push(cursor.workDate, cursor.id);
    clauses.push(`(work_date, id) < ($${values.length - 1}::date, $${values.length}::uuid)`);
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('Invalid limit');
  values.push(limit + 1);
  return {
    sql: `SELECT id, status, work_date::text AS work_date, work_date_inferred, minutes, description,
        client_id, client_name, employee_id, employee_name, category_id, category_name,
        confirmation_source, email_id, gmail_message_id, sent_at, source_ref
      FROM reporting_entries WHERE ${clauses.join(' AND ')}
      ORDER BY work_date DESC, id DESC LIMIT $${values.length}`,
    values,
  };
}

/**
 * Employees with no active entry on a working day in the period (PRD D-8, Monday to Saturday).
 * `throughExclusive` stops the day series at today, so days that have not happened yet are not "missing". */
export function compileMissingDaysQuery(filters: ReportFilters, throughExclusive = filters.toExclusive): ReportQuery {
  const end = throughExclusive < filters.toExclusive ? throughExclusive : filters.toExclusive;
  const { values } = whereFor({ from: filters.from, toExclusive: end });
  const clauses = ['work_date >= $1', 'work_date < $2'];
  if (filters.employeeId) {
    values.push(filters.employeeId);
    clauses.push(`employee_id = $${values.length}`);
  }
  const employeeFilter = filters.employeeId ? `AND e.id = $${values.length}` : '';
  return {
    sql: `SELECT e.id AS employee_id, e.name AS employee_name, d.day::date::text AS day
      FROM reporting_employees e
      CROSS JOIN generate_series($1::date, $2::date - 1, interval '1 day') AS d(day)
      WHERE e.active ${employeeFilter} AND extract(isodow FROM d.day) < 7
        AND NOT EXISTS (SELECT 1 FROM reporting_entries r WHERE ${clauses.join(' AND ')}
          AND r.employee_id = e.id AND r.work_date = d.day::date)
      ORDER BY e.name, e.id, d.day LIMIT 5000`,
    values,
  };
}

/** What a Q&A plan may ask for (PRD 6.7). Each maps to one fixed SQL expression. */
export const QA_METRICS = ['total_hours', 'entry_count', 'distinct_clients', 'distinct_employees'] as const;
export type QaMetric = (typeof QA_METRICS)[number];
export const QA_GROUPS = ['client', 'employee', 'category', 'week', 'month'] as const;
export type QaGroup = (typeof QA_GROUPS)[number];

const METRIC_SQL: Record<QaMetric, string> = {
  total_hours: 'COALESCE(SUM(minutes), 0)::bigint',
  entry_count: 'COUNT(*)::bigint',
  distinct_clients: 'COUNT(DISTINCT client_id)::bigint',
  distinct_employees: 'COUNT(DISTINCT employee_id)::bigint',
};

function statusClause(clauses: string[], status: EntryStatus) {
  if (status === 'confirmed') clauses.push(CONFIRMED);
  else if (status === 'pending') clauses.push(PENDING);
  else if (status !== 'all') throw new Error('Unsupported status');
}

/**
 * Compiles a validated Q&A plan. Only allow-listed metric and group keys select SQL fragments;
 * every value is a parameter. `total_hours` is returned in minutes; the caller formats hours.
 * Groups come back as `key` (ID or bucket start) and `label`, largest first, at most 50.
 */
export function compileQaQuery(
  filters: ReportFilters,
  status: EntryStatus,
  metric: QaMetric,
  groupBy: QaGroup | null,
): ReportQuery {
  const value = METRIC_SQL[metric];
  if (!value) throw new Error('Unsupported metric');
  const { clauses, values } = whereFor(filters);
  statusClause(clauses, status);
  const where = clauses.join(' AND ');
  if (groupBy === null) {
    return {
      sql: `SELECT ${value} AS value, COUNT(*)::bigint AS entry_count FROM reporting_entries WHERE ${where}`,
      values,
    };
  }
  if (groupBy === 'week' || groupBy === 'month') {
    const bucket = groupBy === 'week' ? `date_trunc('week', work_date)` : `date_trunc('month', work_date)`;
    return {
      sql: `SELECT ${bucket}::date::text AS key, ${bucket}::date::text AS label,
          ${value} AS value, COUNT(*)::bigint AS entry_count
        FROM reporting_entries WHERE ${where} GROUP BY 1 ORDER BY 1 LIMIT 50`,
      values,
    };
  }
  const columns = dimensions[groupBy];
  if (!columns) throw new Error('Unsupported group');
  const [id, name] = columns;
  return {
    sql: `SELECT ${id}::text AS key, ${name} AS label, ${value} AS value, COUNT(*)::bigint AS entry_count
      FROM reporting_entries WHERE ${where} GROUP BY ${id}, ${name}
      ORDER BY value DESC, label ASC NULLS LAST LIMIT 50`,
    values,
  };
}

/** IDs of the entries behind a figure, newest first, so an answer can cite its sources. */
export function compileEntryIdsQuery(filters: ReportFilters, status: EntryStatus, limit: number): ReportQuery {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('Invalid limit');
  const { clauses, values } = whereFor(filters);
  statusClause(clauses, status);
  values.push(limit);
  return {
    sql: `SELECT id FROM reporting_entries WHERE ${clauses.join(' AND ')}
      ORDER BY work_date DESC, id DESC LIMIT $${values.length}`,
    values,
  };
}

/**
 * Fingerprint of the confirmed entries in a scope and period: the summary cache key. Any change
 * to an entry's minutes, date, client, employee, category or description changes it.
 */
export function compileConfirmedHashQuery(filters: ReportFilters): ReportQuery {
  const { clauses, values } = whereFor(filters);
  clauses.push(CONFIRMED);
  return {
    sql: `SELECT COUNT(*)::bigint AS entry_count, COALESCE(SUM(minutes), 0)::bigint AS minutes,
        md5(COALESCE(string_agg(concat_ws(':', id, minutes, work_date, client_id, employee_id, category_id,
          md5(description)), ',' ORDER BY id), '')) AS hash
      FROM reporting_entries WHERE ${clauses.join(' AND ')}`,
    values,
  };
}

/** The confirmed entries a summary may cite: the largest first, at most `limit`. */
export function compileSummaryEntriesQuery(filters: ReportFilters, limit: number): ReportQuery {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('Invalid limit');
  const { clauses, values } = whereFor(filters);
  clauses.push(CONFIRMED);
  values.push(limit);
  return {
    sql: `SELECT id, work_date::text AS work_date, minutes, description, client_name, employee_name, category_name
      FROM reporting_entries WHERE ${clauses.join(' AND ')}
      ORDER BY minutes DESC, work_date DESC, id LIMIT $${values.length}`,
    values,
  };
}
