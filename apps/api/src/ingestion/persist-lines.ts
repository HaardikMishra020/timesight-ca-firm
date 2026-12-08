import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { decideConfirmation } from '../domain/confirmation';
import { firmToday, relativeDate, resolveWorkDate } from '../domain/dates';
import type { ExtractedLine } from '../extraction/types';
import { loadCategories, matchCategory, matchClient, type CategoryMatch, type ClientMatch } from './matching';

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
  if (line.relativeDate) {
    const resolved = relativeDate(line.relativeDate, resolveWorkDate(null, sentAt, timezone).date);
    if (resolved) return { ...line, workDate: resolved, workDateInferred: false };
  }
  if (line.dateInvalid) return { ...line, workDate: null, workDateInferred: false };
  return { ...line, workDate: resolveWorkDate(null, sentAt, timezone).date, workDateInferred: true };
}

export async function insertEntries(client: PoolClient, context: EntryContext, lines: ResolvedLine[]) {
  const today = firmToday(context.timezone);
  const categories = await loadCategories(client);
  let pending = 0;
  for (const line of lines) {
    let clientMatch = await matchClient(client, line.clientRaw);
    // A spelling match is not a choice when the written name fits several clients equally.
    if (line.clientTied && clientMatch.outcome === 'fuzzy') {
      clientMatch = { ...clientMatch, clientId: null, confidence: 0, outcome: 'ambiguous' };
    }
    const hint = line.clientHint;
    // An AI pick is used only where spelling rules were unsure, and only for a client still active.
    if (
      hint &&
      clientMatch.outcome !== 'ambiguous' &&
      (!clientMatch.clientId || clientMatch.confidence < hint.confidence)
    ) {
      const active = await client.query(
        'SELECT 1 FROM clients WHERE id=$1 AND active=true AND merged_into_id IS NULL',
        [hint.clientId],
      );
      if (active.rowCount) {
        clientMatch = { ...clientMatch, clientId: hint.clientId, confidence: hint.confidence, outcome: 'ai' };
      }
    }
    const categoryMatch = await matchCategory(client, line, categories);
    const clientId = clientMatch.clientId;
    const categoryId = categoryMatch.categoryId;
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
    const ai = line.aiConfidence;
    const confidence = {
      client: clientId ? Math.min(clientMatch.confidence, ai?.client ?? 1) : 0,
      category: categoryId ? Math.min(categoryMatch.confidence, ai?.category ?? 1) : 0,
      hours: line.minutes ? (ai?.hours ?? 1) : 0,
    };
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
      clientAmbiguous: clientMatch.outcome === 'ambiguous' || (!clientId && line.clientTied === true),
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
      const details = reasonDetails(reason, clientMatch, categoryMatch);
      await client.query('INSERT INTO review_reasons(id,entry_id,code,details) VALUES ($1,$2,$3,$4)', [
        randomUUID(),
        entryId,
        reason,
        details ? JSON.stringify(details) : null,
      ]);
    }
  }
  return pending;
}

/** Suggestions for the review queue: candidate IDs and scores only, never source text. */
function reasonDetails(reason: string, clientMatch: ClientMatch, categoryMatch: CategoryMatch) {
  if ((reason === 'unknown_client' || reason === 'ambiguous_client') && clientMatch.candidates.length) {
    return { clientCandidates: clientMatch.candidates };
  }
  if (reason === 'uncertain_category' && categoryMatch.candidates.length) {
    return { categoryCandidates: categoryMatch.candidates };
  }
  if (reason === 'low_confidence') {
    return { clientMatch: clientMatch.outcome, categoryMatch: categoryMatch.outcome };
  }
  return null;
}
