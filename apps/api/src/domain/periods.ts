/**
 * Dashboard periods (PRD 6.6) resolved in code, never by the AI: half-open `[from, toExclusive)`
 * date ranges in the firm's calendar. Weeks start on Monday. Financial quarters follow the
 * configured financial-year start month (April by default: Q1 Apr-Jun ... Q4 Jan-Mar).
 */
export const PERIOD_PRESETS = [
  'this_week',
  'last_week',
  'this_month',
  'last_month',
  'this_quarter',
  'previous_quarter',
  'this_financial_year',
  'previous_financial_year',
] as const;
export type PeriodPreset = (typeof PERIOD_PRESETS)[number];
export type Period = { from: string; toExclusive: string; label: string };

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Today's calendar date in the firm's timezone, as YYYY-MM-DD. */
export function todayIn(timezone: string, now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(now)
    .slice(0, 10);
}

const parse = (date: string) => {
  if (!ISO_DATE.test(date)) throw new Error('Invalid date');
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return { year, month, day };
};
const iso = (year: number, month: number, day = 1) => {
  // Normalizes month overflow/underflow (month 13 -> January next year, month 0 -> December).
  const value = new Date(Date.UTC(year, month - 1, day));
  return value.toISOString().slice(0, 10);
};
export const addDays = (date: string, days: number) => {
  const { year, month, day } = parse(date);
  return iso(year, month, day + days);
};

/** Short financial-year label, e.g. "FY 2026-27" for a year starting in 2026. */
const fyLabel = (startYear: number, startMonth: number) =>
  startMonth === 1 ? `FY ${startYear}` : `FY ${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;

/** The financial year containing `date`: its start year and the half-open range. */
export function financialYear(date: string, startMonth: number) {
  if (!Number.isInteger(startMonth) || startMonth < 1 || startMonth > 12) throw new Error('Invalid start month');
  const { year, month } = parse(date);
  const startYear = month >= startMonth ? year : year - 1;
  return { startYear, from: iso(startYear, startMonth), toExclusive: iso(startYear + 1, startMonth) };
}

/** The financial quarter (1-4) containing `date`, with its half-open range. */
export function financialQuarter(date: string, startMonth: number) {
  const fy = financialYear(date, startMonth);
  const { month } = parse(date);
  const quarter = Math.floor(((month - startMonth + 12) % 12) / 3) + 1;
  const firstMonth = startMonth + (quarter - 1) * 3;
  return {
    quarter,
    startYear: fy.startYear,
    from: iso(fy.startYear, firstMonth),
    toExclusive: iso(fy.startYear, firstMonth + 3),
  };
}

export function resolvePeriod(preset: PeriodPreset, today: string, fyStartMonth: number): Period {
  const { year, month, day } = parse(today);
  switch (preset) {
    case 'this_week':
    case 'last_week': {
      const weekday = (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7; // Monday = 0
      const monday = addDays(today, -weekday - (preset === 'last_week' ? 7 : 0));
      return { from: monday, toExclusive: addDays(monday, 7), label: `Week of ${monday}` };
    }
    case 'this_month':
    case 'last_month': {
      const offset = preset === 'last_month' ? -1 : 0;
      const from = iso(year, month + offset);
      const { year: y, month: m } = parse(from);
      return { from, toExclusive: iso(year, month + offset + 1), label: `${MONTHS[m - 1]} ${y}` };
    }
    case 'this_quarter':
    case 'previous_quarter': {
      let q = financialQuarter(today, fyStartMonth);
      if (preset === 'previous_quarter') q = financialQuarter(addDays(q.from, -1), fyStartMonth);
      return {
        from: q.from,
        toExclusive: q.toExclusive,
        label: `Q${q.quarter} ${fyLabel(q.startYear, fyStartMonth)}`,
      };
    }
    case 'this_financial_year':
    case 'previous_financial_year': {
      let fy = financialYear(today, fyStartMonth);
      if (preset === 'previous_financial_year') fy = financialYear(addDays(fy.from, -1), fyStartMonth);
      return { from: fy.from, toExclusive: fy.toExclusive, label: fyLabel(fy.startYear, fyStartMonth) };
    }
  }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const validYear = (year: number) => Number.isInteger(year) && year >= 2000 && year <= 2100;

/** A calendar month, e.g. "October 2026". */
export function monthPeriod(year: number, month: number): Period {
  if (!validYear(year) || !Number.isInteger(month) || month < 1 || month > 12) throw new Error('Invalid month');
  return { from: iso(year, month), toExclusive: iso(year, month + 1), label: `${MONTHS[month - 1]} ${year}` };
}

/** A named financial year by its start year, e.g. 2026 for FY 2026-27 with an April start. */
export function financialYearPeriod(startYear: number, startMonth: number): Period {
  if (!validYear(startYear)) throw new Error('Invalid year');
  const fy = financialYear(iso(startYear, startMonth), startMonth);
  return { from: fy.from, toExclusive: fy.toExclusive, label: fyLabel(startYear, startMonth) };
}

/** A named financial quarter (1-4) of the financial year starting in `startYear`. */
export function financialQuarterPeriod(startYear: number, quarter: number, startMonth: number): Period {
  if (!validYear(startYear) || !Number.isInteger(quarter) || quarter < 1 || quarter > 4) {
    throw new Error('Invalid quarter');
  }
  const firstMonth = startMonth + (quarter - 1) * 3;
  return {
    from: iso(startYear, firstMonth),
    toExclusive: iso(startYear, firstMonth + 3),
    label: `Q${quarter} ${fyLabel(startYear, startMonth)}`,
  };
}

/** Same-length period immediately before (PRD D-9 comparisons). */
export function previousPeriod(period: { from: string; toExclusive: string }) {
  const days = Math.round((Date.parse(period.toExclusive) - Date.parse(period.from)) / 86_400_000);
  return { from: addDays(period.from, -days), toExclusive: period.from };
}
