import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { normalizeClientName } from '../domain/client-name';
import { decideConfirmation } from '../domain/confirmation';
import { firmToday, resolveWorkDate } from '../domain/dates';
import type { ExtractedLine } from '../extraction/types';

export type EntryContext = {
  emailId: string;
  runId: string;
  employeeId: string;
  sentAt: Date;
  timezone: string;
  threshold: number;
};

/** A line with its final date: content date, or the sent date in the firm timezone (inferred). */
export type ResolvedLine = Omit<ExtractedLine, 'workDate'> & { workDate: string | null; workDateInferred: boolean };

export function resolveLineDate(line: ExtractedLine, sentAt: Date, timezone: string): ResolvedLine {
  if (line.workDate) return { ...line, workDateInferred: false };
  if (line.dateInvalid) return { ...line, workDate: null, workDateInferred: false };
  return { ...line, workDate: resolveWorkDate(null, sentAt, timezone).date, workDateInferred: true };
}

const CATEGORY_KEYWORDS: Array<[RegExp, string]> = [
  [/gstr|\bgst\b|itc/i, 'GST'],
  [/\bitr\b|income tax/i, 'Income Tax Filing'],
  [/audit/i, 'Audit'],
];

/**
 * Inserts entries for one extraction run inside the caller's transaction, applying the shared
 * validation and confirmation rules. Returns the number of entries needing review.
 * Client and category matching here is exact/keyword only; fuzzy matching is T10.
 */
export async function insertEntries(client: PoolClient, context: EntryContext, lines: ResolvedLine[]) {
  const today = firmToday(context.timezone);
  let pending = 0;
  for (const line of lines) {
    const normalized = normalizeClientName(line.clientRaw);
    const alias = normalized
      ? await client.query<{ client_id: string }>(
          `SELECT a.client_id FROM client_aliases a JOIN clients c ON c.id=a.client_id
           WHERE a.normalized_text=$1 AND c.active=true AND c.merged_into_id IS NULL`,
          [normalized],
        )
      : null;
    const clientId = alias?.rows[0]?.client_id ?? null;
    const categoryId = await matchCategory(client, line);
    let dayMinutes = 0;
    if (line.workDate) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
        context.employeeId,
        line.workDate,
      ]);
      const daily = await client.query<{ minutes: string }>(
        `SELECT COALESCE(SUM(minutes),0)::bigint AS minutes FROM time_entries
         WHERE employee_id=$1 AND work_date=$2 AND status IN ('confirmed','needs_review')`,
        [context.employeeId, line.workDate],
      );
      dayMinutes = Number(daily.rows[0]?.minutes ?? 0) + (line.minutes ?? 0);
    }
    const confidence = { client: clientId ? 1 : 0, category: categoryId ? 0.98 : 0, hours: line.minutes ? 1 : 0 };
    const decision = decideConfirmation({
      confidence,
      threshold: context.threshold,
      minutes: line.minutes,
      clientId,
      categoryId,
      workDate: line.workDate,
      employeeDayMinutes: dayMinutes,
      sentDateInferred: line.workDateInferred,
      dateInvalid: line.dateInvalid,
      todayDate: today,
    });
    if (decision.status === 'needs_review') pending++;
    const entryId = randomUUID();
    await client.query(
      `INSERT INTO time_entries
       (id,email_id,extraction_run_id,employee_id,client_id,client_name_raw,category_id,
        description,minutes,work_date,work_date_inferred,status,confirmation_source,confirmed_at,
        source_ref,confidence_overall,confidence_client,confidence_category,confidence_hours,confidence_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
      [
        entryId,
        context.emailId,
        context.runId,
        context.employeeId,
        clientId,
        line.clientRaw || null,
        categoryId,
        line.description,
        line.minutes,
        line.workDate,
        line.workDateInferred,
        decision.status,
        decision.status === 'confirmed' ? 'auto' : null,
        decision.status === 'confirmed' ? new Date() : null,
        line.sourceRef,
        decision.overall,
        confidence.client,
        confidence.category,
        confidence.hours,
        line.workDate ? 1 : 0,
      ],
    );
    for (const reason of decision.reasons) {
      await client.query('INSERT INTO review_reasons(id,entry_id,code) VALUES ($1,$2,$3)', [
        randomUUID(),
        entryId,
        reason,
      ]);
    }
  }
  return pending;
}

async function matchCategory(client: PoolClient, line: ResolvedLine) {
  if (line.categoryRaw) {
    const exact = await client.query<{ id: string }>(
      'SELECT id FROM categories WHERE lower(name)=lower($1) AND active=true AND merged_into_id IS NULL',
      [line.categoryRaw.trim()],
    );
    if (exact.rows[0]) return exact.rows[0].id;
  }
  const text = `${line.categoryRaw ?? ''} ${line.description}`;
  const name = CATEGORY_KEYWORDS.find(([pattern]) => pattern.test(text))?.[1];
  if (!name) return null;
  const category = await client.query<{ id: string }>(
    'SELECT id FROM categories WHERE name=$1 AND active=true AND merged_into_id IS NULL',
    [name],
  );
  return category.rows[0]?.id ?? null;
}
