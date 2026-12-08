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

describe('content dates', () => {
  const { parseContentDate, spreadsheetSerialToIso, firmToday } = jest.requireActual(
    './dates',
  ) as typeof import('./dates');

  test.each([
    ['2026-12-07', '2026-12-07'],
    ['07/12/2026', '2026-12-07'],
    ['7.12.2026', '2026-12-07'],
    ['07-Dec-2026', '2026-12-07'],
    ['7th December 2026', '2026-12-07'],
    ['Sept 7, 2026', '2026-09-07'],
  ])('reads %s day-first', (raw, iso) => expect(parseContentDate(raw)).toBe(iso));

  test.each(['31/02/2026', '12/31/2026', '07-Foo-2026', 'yesterday-ish', '1/1/1999'])('rejects %s', (raw) =>
    expect(parseContentDate(raw)).toBeNull(),
  );

  test('converts spreadsheet serials in both date systems', () => {
    expect(spreadsheetSerialToIso(46363)).toBe('2026-12-07');
    expect(spreadsheetSerialToIso(46363.75)).toBe('2026-12-07');
    expect(spreadsheetSerialToIso(44901, true)).toBe('2026-12-07');
    expect(spreadsheetSerialToIso(0)).toBeNull();
  });

  test('today follows the firm timezone', () => {
    expect(firmToday('Asia/Kolkata', new Date('2026-12-07T19:00:00Z'))).toBe('2026-12-08');
  });
});
