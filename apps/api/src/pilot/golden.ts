import type { Pool } from 'pg';
import { z } from 'zod';
import { qaPlanSchema, type QaPlan } from '../qa/plan';

/**
 * Golden-set evaluation for the pilot (PRD 10, T20). The firm hand-labels about 200 real entries and
 * 50 questions; this compares them with what Timesight stored and answered. The label file holds
 * real firm data, so it lives outside the repository (see docs/OPERATIONS.md) and only the counts
 * and mismatching line references are reported.
 */
export const goldenSchema = z
  .object({
    entries: z
      .array(
        z
          .object({
            gmailMessageId: z.string().min(1),
            sourceRef: z.string().min(1),
            client: z.string().min(1).nullable(),
            category: z.string().min(1).nullable(),
            minutes: z.number().int().min(1).max(960).nullable(),
            workDate: z.iso.date().nullable(),
          })
          .strict(),
      )
      .default([]),
    questions: z
      .array(
        z
          .object({
            question: z.string().min(3).max(500),
            /** Optional reviewed plan; without one the question is planned by the configured AI. */
            plan: qaPlanSchema.optional(),
            /** Hours for total_hours, otherwise the count. */
            expected: z.number().optional(),
            /** For grouped questions: label -> hours or count. */
            expectedRows: z.record(z.string(), z.number()).optional(),
          })
          .strict()
          .refine((q) => q.expected !== undefined || q.expectedRows !== undefined, 'expected or expectedRows'),
      )
      .default([]),
  })
  .strict();
export type GoldenSet = z.infer<typeof goldenSchema>;

const FIELDS = ['client', 'category', 'minutes', 'workDate'] as const;
type Field = (typeof FIELDS)[number];
const same = (a: unknown, b: unknown) =>
  typeof a === 'string' && typeof b === 'string' ? a.trim().toLowerCase() === b.trim().toLowerCase() : a === b;
const ratio = (part: number, whole: number) => (whole ? Math.round((part / whole) * 10_000) / 10_000 : null);

export type EntryEvaluation = {
  labelled: number;
  found: number;
  missing: string[];
  fieldAccuracy: Record<Field, number | null>;
  allFieldsCorrect: number | null;
  /** Auto-confirmed lines with a wrong field: the errors that matter most, because nobody saw them. */
  autoConfirmedWrong: string[];
  mismatches: Array<{ ref: string; fields: Field[]; status: string }>;
};

/** Compares labelled lines with stored entries (merged clients and categories resolve to the survivor). */
export async function evaluateEntries(pool: Pool, labels: GoldenSet['entries']): Promise<EntryEvaluation> {
  const keyOf = (message: string, ref: string) => JSON.stringify([message, ref]);
  const keys = labels.map((label) => keyOf(label.gmailMessageId, label.sourceRef));
  const stored = await pool.query<{
    message: string;
    ref: string;
    status: string;
    confirmation_source: string | null;
    client: string | null;
    category: string | null;
    minutes: number | null;
    work_date: string | null;
  }>(
    `SELECT e.gmail_message_id AS message,t.source_ref AS ref,t.status,t.confirmation_source,
       c.canonical_name AS client,k.name AS category,t.minutes,t.work_date::text AS work_date
     FROM time_entries t JOIN emails e ON e.id=t.email_id
     JOIN unnest($1::text[],$2::text[]) AS l(message,ref) ON l.message=e.gmail_message_id AND l.ref=t.source_ref
     LEFT JOIN clients c0 ON c0.id=t.client_id LEFT JOIN clients c ON c.id=COALESCE(c0.merged_into_id,c0.id)
     LEFT JOIN categories k0 ON k0.id=t.category_id LEFT JOIN categories k ON k.id=COALESCE(k0.merged_into_id,k0.id)
     WHERE t.status<>'superseded'`,
    [labels.map((label) => label.gmailMessageId), labels.map((label) => label.sourceRef)],
  );
  const byKey = new Map(stored.rows.map((row) => [keyOf(row.message, row.ref), row]));
  const correct: Record<Field, number> = { client: 0, category: 0, minutes: 0, workDate: 0 };
  const result: EntryEvaluation = {
    labelled: labels.length,
    found: 0,
    missing: [],
    fieldAccuracy: { client: null, category: null, minutes: null, workDate: null },
    allFieldsCorrect: null,
    autoConfirmedWrong: [],
    mismatches: [],
  };
  let allCorrect = 0;
  labels.forEach((label, index) => {
    const ref = `${label.gmailMessageId}#${label.sourceRef}`;
    const row = byKey.get(keys[index]!);
    if (!row) {
      result.missing.push(ref);
      return;
    }
    result.found += 1;
    const actual: Record<Field, unknown> = {
      client: row.client,
      category: row.category,
      minutes: row.minutes,
      workDate: row.work_date,
    };
    const wrong = FIELDS.filter((field) => !same(actual[field], label[field]));
    for (const field of FIELDS) if (!wrong.includes(field)) correct[field] += 1;
    if (!wrong.length) allCorrect += 1;
    else {
      result.mismatches.push({ ref, fields: wrong, status: row.status });
      if (row.status === 'confirmed' && row.confirmation_source === 'auto') result.autoConfirmedWrong.push(ref);
    }
  });
  for (const field of FIELDS) result.fieldAccuracy[field] = ratio(correct[field], result.found);
  result.allFieldsCorrect = ratio(allCorrect, result.found);
  return result;
}

export type QaAnswer =
  | {
      status: 'answered' | 'no_data';
      metric: string;
      value: number | null;
      rows: Array<{ label: string | null; value: number }>;
    }
  | { status: string };
export type QaEvaluation = {
  asked: number;
  matched: number;
  skipped: Array<{ question: string; status: string }>;
  wrong: Array<{ question: string; expected: unknown; actual: unknown }>;
  accuracy: number | null;
};

/** Hours to two decimals for total_hours (the API returns minutes), counts as they are. */
const display = (metric: string, value: number) =>
  metric === 'total_hours' ? Math.round((value / 60) * 100) / 100 : value;

/**
 * Asks each question through the same path as the Ask tab and compares the SQL result with the
 * label. Questions with a reviewed plan need no AI; without one, an unavailable AI skips them.
 */
export async function evaluateQuestions(
  questions: GoldenSet['questions'],
  ask: (question: string, plan?: QaPlan) => Promise<QaAnswer>,
): Promise<QaEvaluation> {
  const result: QaEvaluation = { asked: questions.length, matched: 0, skipped: [], wrong: [], accuracy: null };
  for (const item of questions) {
    const answer = await ask(item.question, item.plan);
    if (answer.status !== 'answered' && answer.status !== 'no_data') {
      result.skipped.push({ question: item.question, status: answer.status });
      continue;
    }
    const { metric, value, rows } = answer as Extract<QaAnswer, { metric: string }>;
    const actual =
      item.expectedRows !== undefined
        ? Object.fromEntries(rows.map((row) => [row.label ?? '', display(metric, row.value)]))
        : display(metric, value ?? 0);
    const expected = item.expectedRows ?? item.expected;
    const ok =
      item.expectedRows !== undefined
        ? Object.keys(item.expectedRows).length === rows.length &&
          Object.entries(item.expectedRows).every(
            ([label, number]) => (actual as Record<string, number>)[label] === number,
          )
        : actual === item.expected;
    if (ok) result.matched += 1;
    else result.wrong.push({ question: item.question, expected, actual });
  }
  result.accuracy = ratio(result.matched, result.asked - result.skipped.length);
  return result;
}
