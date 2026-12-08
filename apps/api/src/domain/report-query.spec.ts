import {
  compileEntriesQuery,
  compileGroupedHoursQuery,
  compileHoursQuery,
  compilePendingHoursQuery,
  compileTotalsQuery,
  compileTrendQuery,
  type TrendBucket,
} from './report-query';

describe('report query compiler', () => {
  test('binds entity identifiers as values and fixes reporting view', () => {
    const attack = "x'; DROP TABLE time_entries; --";
    const query = compileHoursQuery({ from: '2026-04-01', toExclusive: '2026-07-01', clientId: attack }, 'confirmed');
    expect(query.sql).not.toContain(attack);
    expect(query.values).toEqual(['2026-04-01', '2026-07-01', attack]);
    expect(query.sql).toContain('FROM reporting_confirmed_entries');
  });
  test('rejects inverted periods', () => {
    expect(() => compileHoursQuery({ from: '2026-07-01', toExclusive: '2026-04-01' }, 'pending')).toThrow();
  });
  test('permits only known group dimensions', () => {
    const filters = { from: '2026-04-01', toExclusive: '2026-07-01' };
    expect(compileGroupedHoursQuery(filters, 'client').sql).toContain('GROUP BY client_id, client_name');
    expect(() => compileGroupedHoursQuery(filters, 'client; DROP TABLE emails')).toThrow('Unsupported');
  });
  test('separates pending entries with known and missing minutes in SQL', () => {
    const filters = { from: '2026-04-01', toExclusive: '2026-07-01' };
    expect(compilePendingHoursQuery(filters, 'known').sql).toContain('minutes IS NOT NULL');
    expect(compilePendingHoursQuery(filters, 'missing').sql).toContain('minutes IS NULL');
  });
  test('totals, groups and drill-down share one view and use literal status predicates', () => {
    const filters = { from: '2026-04-01', toExclusive: '2026-07-01', employeeId: 'e' };
    for (const query of [
      compileTotalsQuery(filters),
      compileGroupedHoursQuery(filters, 'category'),
      compileEntriesQuery(filters, 'confirmed', 50),
    ]) {
      expect(query.sql).toContain('FROM reporting_entries');
      expect(query.sql).toContain("status = 'confirmed'");
      expect(query.values.slice(0, 3)).toEqual(['2026-04-01', '2026-07-01', 'e']);
    }
    expect(compileEntriesQuery(filters, 'pending', 50).sql).toContain("status = 'needs_review'");
  });
  test('trend buckets and drill-down paging accept only fixed shapes', () => {
    const filters = { from: '2026-04-01', toExclusive: '2026-07-01' };
    expect(compileTrendQuery(filters, 'week').sql).toContain("date_trunc('week'");
    expect(() => compileTrendQuery(filters, "day'); DROP TABLE emails; --" as TrendBucket)).toThrow('Unsupported');
    expect(() => compileEntriesQuery(filters, 'all', 501)).toThrow('Invalid limit');
    expect(() => compileEntriesQuery(filters, 'all', 10, { workDate: "2026-01-01' OR 1=1", id: 'x' })).toThrow(
      'Invalid cursor',
    );
    const paged = compileEntriesQuery(filters, 'all', 10, {
      workDate: '2026-05-01',
      id: '00000000-0000-4000-8000-000000000000',
    });
    expect(paged.values).toEqual([
      '2026-04-01',
      '2026-07-01',
      '2026-05-01',
      '00000000-0000-4000-8000-000000000000',
      11,
    ]);
  });
});
