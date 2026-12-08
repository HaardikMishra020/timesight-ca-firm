import { financialQuarter, previousPeriod, resolvePeriod, todayIn } from './periods';

describe('dashboard periods', () => {
  test('financial year and quarters follow an April start at the March/April boundary', () => {
    expect(resolvePeriod('this_financial_year', '2026-03-31', 4)).toEqual({
      from: '2025-04-01',
      toExclusive: '2026-04-01',
      label: 'FY 2025-26',
    });
    expect(resolvePeriod('this_financial_year', '2026-04-01', 4)).toEqual({
      from: '2026-04-01',
      toExclusive: '2027-04-01',
      label: 'FY 2026-27',
    });
    expect(resolvePeriod('this_quarter', '2026-03-31', 4)).toEqual({
      from: '2026-01-01',
      toExclusive: '2026-04-01',
      label: 'Q4 FY 2025-26',
    });
    expect(resolvePeriod('previous_quarter', '2026-03-31', 4)).toEqual({
      from: '2025-10-01',
      toExclusive: '2026-01-01',
      label: 'Q3 FY 2025-26',
    });
    expect(resolvePeriod('previous_quarter', '2026-04-15', 4)).toMatchObject({
      from: '2026-01-01',
      toExclusive: '2026-04-01',
      label: 'Q4 FY 2025-26',
    });
    expect(resolvePeriod('previous_financial_year', '2026-04-01', 4)).toMatchObject({
      from: '2025-04-01',
      toExclusive: '2026-04-01',
    });
  });

  test('quarters map Apr-Jun to Q1 through Jan-Mar to Q4', () => {
    const quarters = ['2026-04-30', '2026-07-01', '2026-12-31', '2027-02-28'].map(
      (date) => financialQuarter(date, 4).quarter,
    );
    expect(quarters).toEqual([1, 2, 3, 4]);
  });

  test('other financial-year starts: January (calendar) and July', () => {
    expect(resolvePeriod('this_financial_year', '2026-12-08', 1)).toEqual({
      from: '2026-01-01',
      toExclusive: '2027-01-01',
      label: 'FY 2026',
    });
    expect(resolvePeriod('this_quarter', '2026-12-08', 7)).toMatchObject({
      from: '2026-10-01',
      toExclusive: '2027-01-01',
      label: 'Q2 FY 2026-27',
    });
  });

  test('weeks start on Monday and months roll over the year', () => {
    expect(resolvePeriod('this_week', '2026-12-08', 4)).toMatchObject({
      from: '2026-12-07',
      toExclusive: '2026-12-14',
    });
    expect(resolvePeriod('this_week', '2026-12-13', 4)).toMatchObject({
      from: '2026-12-07',
      toExclusive: '2026-12-14',
    });
    expect(resolvePeriod('last_week', '2026-12-07', 4)).toMatchObject({
      from: '2026-11-30',
      toExclusive: '2026-12-07',
    });
    expect(resolvePeriod('last_month', '2026-01-15', 4)).toMatchObject({
      from: '2025-12-01',
      toExclusive: '2026-01-01',
    });
    expect(resolvePeriod('this_month', '2026-12-31', 4)).toMatchObject({
      from: '2026-12-01',
      toExclusive: '2027-01-01',
    });
  });

  test("today is the firm's calendar date, not the server's", () => {
    const instant = new Date('2026-12-07T20:00:00Z');
    expect(todayIn('Asia/Kolkata', instant)).toBe('2026-12-08');
    expect(todayIn('America/New_York', instant)).toBe('2026-12-07');
  });

  test('the comparison period has the same length and ends where the period starts', () => {
    expect(previousPeriod({ from: '2026-01-01', toExclusive: '2026-04-01' })).toEqual({
      from: '2025-10-03',
      toExclusive: '2026-01-01',
    });
    expect(previousPeriod({ from: '2026-12-07', toExclusive: '2026-12-14' })).toEqual({
      from: '2026-11-30',
      toExclusive: '2026-12-07',
    });
  });
});
