export type WorkDate = { date: string; inferred: boolean };

function zonedDate(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (name: string) => parts.find((part) => part.type === name)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function shiftIsoDate(iso: string, days: number): string {
  const result = new Date(`${iso}T12:00:00.000Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

/** A missing content date is an accepted sent-date fallback, but remains traceable. */
export function resolveWorkDate(raw: string | null | undefined, sentAt: Date, timezone: string): WorkDate {
  if (!Number.isFinite(sentAt.valueOf())) throw new Error('Invalid sent timestamp');
  const sentDate = zonedDate(sentAt, timezone);
  const content = raw?.trim().toLowerCase();
  if (!content) return { date: sentDate, inferred: true };
  if (content === 'today') return { date: sentDate, inferred: false };
  if (content === 'yesterday') return { date: shiftIsoDate(sentDate, -1), inferred: false };
  if (/^\d{4}-\d{2}-\d{2}$/.test(content)) {
    const parsed = new Date(`${content}T12:00:00.000Z`);
    if (Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === content) {
      return { date: content, inferred: false };
    }
  }
  throw new Error(`Unrecognized work date: ${raw}`);
}

export function financialQuarter(date: string, startMonth: number): { start: string; endExclusive: string } {
  if (!Number.isInteger(startMonth) || startMonth < 1 || startMonth > 12)
    throw new Error('Invalid financial year start month');
  const [year, month] = date.split('-').map(Number);
  if (!year || !month || month < 1 || month > 12) throw new Error('Invalid date');
  const financialYear = month >= startMonth ? year : year - 1;
  const offset = (month - startMonth + 12) % 12;
  const startOffset = Math.floor(offset / 3) * 3;
  const start = new Date(Date.UTC(financialYear, startMonth - 1 + startOffset, 1));
  const end = new Date(Date.UTC(financialYear, startMonth - 1 + startOffset + 3, 1));
  return { start: start.toISOString().slice(0, 10), endExclusive: end.toISOString().slice(0, 10) };
}
