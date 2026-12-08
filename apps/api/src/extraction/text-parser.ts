import { createHash } from 'node:crypto';
import { isRelativeDate, parseContentDate } from '../domain/dates';
import { parseMinutes } from '../domain/hours';
import type { ExtractedLine } from './types';

const REPLY_MARKER = /^(on .+ wrote:|-{2,}\s*original message\s*-{2,}|from: .+)$/i;
const SIGNATURE = /^(--\s*|regards,?|thanks,?|thank you,?)$/i;

/**
 * Deterministic text-body lines: `Client | Description | Duration | Optional date`, separated by
 * `|` or tabs. Other lines (greetings, signatures, quoted replies) are skipped, not errors.
 * Free-form prose is left for the AI extraction gateway (T09).
 */
export function parseTextBody(body: string): ExtractedLine[] {
  const seen = new Map<string, number>();
  const lines: ExtractedLine[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (REPLY_MARKER.test(line)) break;
    if (SIGNATURE.test(line)) break;
    if (!line || line.startsWith('>') || line.startsWith('#')) continue;
    const delimiter = line.includes('|') ? '|' : line.includes('\t') ? '\t' : null;
    if (!delimiter) continue;
    const fields = line.split(delimiter).map((field) => field.trim());
    if (fields.length < 3 || fields.length > 4) continue;
    const [clientRaw, description, duration, dateText] = fields as [string, string, string, string | undefined];
    if (!clientRaw && !duration) continue;
    if (/^client$/i.test(clientRaw) && /hour|duration|time/i.test(duration)) continue; // header row
    const normalized = fields.join('|').toLowerCase().replace(/\s+/g, ' ');
    const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 12);
    const occurrence = (seen.get(hash) ?? 0) + 1;
    seen.set(hash, occurrence);
    const workDate = dateText ? parseContentDate(dateText) : null;
    const relative = dateText && workDate === null && isRelativeDate(dateText) ? dateText.trim() : undefined;
    lines.push({
      sourceRef: `body:${hash}:${occurrence}`,
      clientRaw,
      categoryRaw: null,
      description,
      minutes: duration ? parseMinutes(duration) : null,
      workDate,
      dateInvalid: Boolean(dateText) && workDate === null && !relative,
      ...(relative ? { relativeDate: relative } : {}),
    });
  }
  return lines;
}

/**
 * The new part of an email: everything before a quoted reply or forwarded original, without
 * `>`-quoted lines. Prose extraction reads only this, so an earlier message in the thread is not
 * counted again.
 */
export function currentMessage(body: string): string {
  const kept: string[] = [];
  const lines = body.split(/\r?\n/);
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (REPLY_MARKER.test(line)) break;
    // Gmail wraps a long "On <date>, <name> <address> wrote:" header onto the next line.
    if (/^on .+/i.test(line) && /wrote:$/i.test(`${line} ${lines[index + 1]?.trim() ?? ''}`)) break;
    if (line.startsWith('>')) continue;
    kept.push(rawLine);
  }
  return kept.join('\n').trim();
}
