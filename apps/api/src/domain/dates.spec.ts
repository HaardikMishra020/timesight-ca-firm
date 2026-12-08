import { financialQuarter, resolveWorkDate } from './dates';

describe('work dates', () => {
  test('uses local sent date as an accepted but traceable fallback', () => {
    expect(resolveWorkDate(null, new Date('2026-12-07T20:00:00Z'), 'Asia/Kolkata')).toEqual({
      date: '2026-12-08',
      inferred: true,
    });
  });
  test('resolves yesterday relative to the local sent date', () => {
    expect(resolveWorkDate('yesterday', new Date('2026-12-07T20:00:00Z'), 'Asia/Kolkata')).toEqual({
      date: '2026-12-07',
      inferred: false,
    });
  });
  test('today is stated in the content and is not marked inferred', () => {
    expect(resolveWorkDate('today', new Date('2026-12-07T20:00:00Z'), 'Asia/Kolkata')).toEqual({
      date: '2026-12-08',
      inferred: false,
    });
  });
  test('financial year quarter crosses the March boundary', () => {
    expect(financialQuarter('2027-02-10', 4)).toEqual({ start: '2027-01-01', endExclusive: '2027-04-01' });
  });
});
