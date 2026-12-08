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

/** Today's date in the firm timezone, as YYYY-MM-DD. */
export function firmToday(timezone: string, now: Date = new Date()): string {
  return zonedDate(now, timezone);
}

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  sept: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

function isoIfValid(year: number, month: number, day: number): string | null {
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const parsed = new Date(`${iso}T12:00:00.000Z`);
  return parsed.toISOString().slice(0, 10) === iso ? iso : null;
}

/**
 * Dates written in timesheet content. Numeric dates are read day-first (DD/MM/YYYY), the Indian
 * convention; ISO and month-name forms are unambiguous. Returns null when the text is not a date.
 */
export function parseContentDate(raw: string): string | null {
  const value = raw.trim().toLowerCase().replace(/,/g, ' ').replace(/\s+/g, ' ');
  let match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(value);
  if (match) return isoIfValid(Number(match[1]), Number(match[2]), Number(match[3]));
  match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(value);
  if (match) return isoIfValid(Number(match[3]), Number(match[2]), Number(match[1]));
  match = /^(\d{1,2})(?:st|nd|rd|th)?[- ]([a-z]{3,9})[- ](\d{4})$/.exec(value);
  if (match) {
    const month = MONTHS[match[2]!.slice(0, match[2]!.startsWith('sept') ? 4 : 3)];
    return month ? isoIfValid(Number(match[3]), month, Number(match[1])) : null;
  }
  match = /^([a-z]{3,9}) (\d{1,2})(?:st|nd|rd|th)? (\d{4})$/.exec(value);
  if (match) {
    const month = MONTHS[match[1]!.slice(0, 3)];
    return month ? isoIfValid(Number(match[3]), month, Number(match[2])) : null;
  }
  return null;
}

/** Spreadsheet date serials (1900 or 1904 system) to YYYY-MM-DD; time of day is ignored. */
export function spreadsheetSerialToIso(serial: number, date1904 = false): string | null {
  if (!Number.isFinite(serial) || serial < 1) return null;
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const date = new Date(epoch + Math.floor(serial) * 86_400_000);
  const iso = date.toISOString().slice(0, 10);
  const [year, month, day] = iso.split('-').map(Number);
  return isoIfValid(year!, month!, day!);
}

const WEEKDAY_NAMES: Record<string, number> = Object.fromEntries(
  [
    ['sunday', 'sun'],
    ['monday', 'mon'],
    ['tuesday', 'tue', 'tues'],
    ['wednesday', 'wed'],
    ['thursday', 'thu', 'thur', 'thurs'],
    ['friday', 'fri'],
    ['saturday', 'sat'],
  ].flatMap((names, day) => names.map((name) => [name, day])),
);
const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7 };

/**
 * A date written relative to when the email was sent ("yesterday", "last Friday", "3 days ago"),
 * resolved against the sent date in the firm timezone. Null when the text is not a relative date.
 * "Friday" or "on Friday" is the latest Friday on or before the sent date; "last Friday" the latest
 * one before it; "tomorrow" and "next Friday" resolve to future dates, which validation sends to review.
 */
export function relativeDate(raw: string, sentDate: string): string | null {
  const text = raw
    .trim()
    .toLowerCase()
    .replace(/[.,!]+$/, '')
    .replace(/\s+/g, ' ')
    .replace(/^(on|for) /, '');
  if (/^(today|tonight|this (morning|afternoon|evening))$/.test(text)) return sentDate;
  if (/^(yesterday|last night)$/.test(text)) return shiftIsoDate(sentDate, -1);
  if (text === 'day before yesterday' || text === 'the day before yesterday') return shiftIsoDate(sentDate, -2);
  if (text === 'tomorrow') return shiftIsoDate(sentDate, 1);
  if (text === 'day after tomorrow' || text === 'the day after tomorrow') return shiftIsoDate(sentDate, 2);
  const ago = /^(\d{1,3}|one|two|three|four|five|six|seven) days? ago$/.exec(text);
  if (ago) return shiftIsoDate(sentDate, -(NUMBER_WORDS[ago[1]!] ?? Number(ago[1])));
  const weekday = /^(last |this |past |next )?([a-z]+)$/.exec(text);
  const target = weekday ? WEEKDAY_NAMES[weekday[2]!] : undefined;
  if (weekday && target !== undefined) {
    const sent = new Date(`${sentDate}T12:00:00.000Z`).getUTCDay();
    const back = (sent - target + 7) % 7;
    if (weekday[1] === 'next ') return shiftIsoDate(sentDate, back === 0 ? 7 : 7 - back);
    if (weekday[1] === 'last ' || weekday[1] === 'past ') return shiftIsoDate(sentDate, -(back === 0 ? 7 : back));
    return shiftIsoDate(sentDate, -back);
  }
  return null;
}

/** Whether some text is a relative date that `relativeDate` can resolve once the sent date is known. */
export const isRelativeDate = (raw: string) => relativeDate(raw, '2026-01-07') !== null;
