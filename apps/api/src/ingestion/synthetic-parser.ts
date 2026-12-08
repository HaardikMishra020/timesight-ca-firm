import { parseMinutes } from '../domain/hours';
import { resolveWorkDate } from '../domain/dates';

export type SyntheticLine = {
  sourceRef: string;
  clientRaw: string;
  description: string;
  minutes: number | null;
  workDate: string;
  workDateInferred: boolean;
};

/** Fixture format only: Client | Description | Duration | Optional ISO date. */
export function parseSyntheticBody(body: string, sentAt: Date, timezone: string): SyntheticLine[] {
  return body.split(/\r?\n/).flatMap((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return [];
    const fields = trimmed.split('|').map((field) => field.trim());
    if (fields.length < 3 || fields.length > 4) throw new Error(`Invalid fixture line ${index + 1}`);
    const [clientRaw, description, duration, rawDate] = fields;
    if (!clientRaw || !description || !duration) throw new Error(`Invalid fixture line ${index + 1}`);
    const work = resolveWorkDate(rawDate, sentAt, timezone);
    return [
      {
        sourceRef: `body:${index + 1}`,
        clientRaw,
        description,
        minutes: parseMinutes(duration),
        workDate: work.date,
        workDateInferred: work.inferred,
      },
    ];
  });
}
