import { compileGroupedHoursQuery, compileHoursQuery, compilePendingHoursQuery } from './report-query';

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
});

