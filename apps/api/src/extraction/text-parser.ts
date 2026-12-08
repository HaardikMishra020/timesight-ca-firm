import { createHash } from 'node:crypto';
import { parseContentDate } from '../domain/dates';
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
    lines.push({
      sourceRef: `body:${hash}:${occurrence}`,
      clientRaw,
      categoryRaw: null,
      description,
      minutes: duration ? parseMinutes(duration) : null,
      workDate,
      dateInvalid: Boolean(dateText) && workDate === null,
    });
  }
  return lines;
}
