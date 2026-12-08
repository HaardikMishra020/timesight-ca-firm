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

export function compileGroupedHoursQuery(filters: ReportFilters, groupBy: string): ReportQuery {
  const columns = dimensions[groupBy as keyof typeof dimensions];
  if (!columns) throw new Error('Unsupported report dimension');
  const { clauses, values } = whereFor(filters);
  const [id, name] = columns;
  return {
    sql: `SELECT ${id} AS id, ${name} AS name, SUM(minutes)::bigint AS minutes,
      COUNT(*)::bigint AS entry_count FROM reporting_confirmed_entries
      WHERE ${clauses.join(' AND ')} GROUP BY ${id}, ${name}
      ORDER BY minutes DESC, name ASC LIMIT 100`,
    values,
  };
}
