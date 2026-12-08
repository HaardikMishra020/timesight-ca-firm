import type { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { normalizeClientName } from '../domain/client-name';
import { decideConfirmation } from '../domain/confirmation';
import { parseSyntheticBody } from './synthetic-parser';

export type SyntheticEmail = {
  connectionId: string;
  gmailMessageId: string;
  sender: string;
  sentAt: Date;
  subject: string;
  body: string;
};

export type IngestResult = {
  emailId: string | null;
  duplicate: boolean;
  ignored: boolean;
  entries: number;
  pending: number;
};

/** Fixture adapter. Live Gmail and AI adapters will provide the same validated entry inputs. */
export async function persistSyntheticEmail(pool: Pool, email: SyntheticEmail): Promise<IngestResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const settings = await client.query<{ timezone: string; confidence_threshold: string }>(
      'SELECT timezone,confidence_threshold FROM firm_settings WHERE id = true',
    );
    if (settings.rowCount !== 1) throw new Error('Firm settings are not initialized');
    const employee = await client.query<{ id: string }>(
      'SELECT id FROM employees WHERE lower(email) = lower($1) AND active = true',
      [email.sender],
    );
    if (!employee.rowCount) {
      await client.query('ROLLBACK');
      return { emailId: null, duplicate: false, ignored: true, entries: 0, pending: 0 };
    }

    const emailId = randomUUID();
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO emails
      (id,gmail_connection_id,gmail_message_id,employee_id,sent_at,subject,body_text,raw_object_key,status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'queued')
      ON CONFLICT (gmail_connection_id,gmail_message_id) DO NOTHING RETURNING id`,
      [
        emailId,
        email.connectionId,
        email.gmailMessageId,
        employee.rows[0]!.id,
        email.sentAt,
        email.subject,
        email.body,
        `synthetic://${email.gmailMessageId}`,
      ],
    );
    if (!inserted.rowCount) {
      await client.query('ROLLBACK');
      return { emailId: null, duplicate: true, ignored: false, entries: 0, pending: 0 };
    }

    const runId = randomUUID();
    await client.query(
      `INSERT INTO extraction_runs
      (id,email_id,run_number,provider,model,prompt_version,parser_version,status)
      VALUES ($1,$2,1,'synthetic','deterministic','fixture-v1','fixture-v1','running')`,
      [runId, emailId],
    );

    const lines = parseSyntheticBody(email.body, email.sentAt, settings.rows[0]!.timezone);
    let pending = 0;
    for (const line of lines) {
      const alias = await client.query<{ client_id: string }>(
        'SELECT client_id FROM client_aliases WHERE normalized_text = $1',
        [normalizeClientName(line.clientRaw)],
      );
      const clientId = alias.rows[0]?.client_id ?? null;
      const categoryName = /gstr|\bgst\b|itc/i.test(line.description)
        ? 'GST'
        : /\bitr\b|income tax/i.test(line.description)
          ? 'Income Tax Filing'
          : /audit/i.test(line.description)
            ? 'Audit'
            : null;
      const category = categoryName
        ? await client.query<{ id: string }>('SELECT id FROM categories WHERE name = $1 AND active = true', [
            categoryName,
          ])
        : null;
      const categoryId = category?.rows[0]?.id ?? null;
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
        employee.rows[0]!.id,
        line.workDate,
      ]);
      const daily = await client.query<{ minutes: string }>(
        `SELECT COALESCE(SUM(minutes),0)::bigint AS minutes
        FROM time_entries WHERE employee_id = $1 AND work_date = $2
          AND status IN ('confirmed','needs_review')`,
        [employee.rows[0]!.id, line.workDate],
      );
      const decision = decideConfirmation({
        confidence: { client: clientId ? 1 : 0, category: categoryId ? 0.98 : 0, hours: line.minutes ? 1 : 0 },
        threshold: Number(settings.rows[0]!.confidence_threshold),
        minutes: line.minutes,
        clientId,
        categoryId,
        workDate: line.workDate,
        employeeDayMinutes: Number(daily.rows[0]?.minutes ?? 0) + (line.minutes ?? 0),
        sentDateInferred: line.workDateInferred,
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
          emailId,
          runId,
          employee.rows[0]!.id,
          clientId,
          line.clientRaw,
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
          clientId ? 1 : 0,
          categoryId ? 0.98 : 0,
          line.minutes ? 1 : 0,
          1,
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
    await client.query('UPDATE extraction_runs SET status = $1, updated_at = now() WHERE id = $2', [
      'completed',
      runId,
    ]);
    await client.query('UPDATE emails SET status = $1, updated_at = now() WHERE id = $2', [
      pending ? 'partial' : 'processed',
      emailId,
    ]);
    await client.query('COMMIT');
    return { emailId, duplicate: false, ignored: false, entries: lines.length, pending };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
