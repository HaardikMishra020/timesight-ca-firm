import type { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { insertEntries } from './persist-lines';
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
    const pending = await insertEntries(
      client,
      {
        emailId,
        runId,
        employeeId: employee.rows[0]!.id,
        sentAt: email.sentAt,
        timezone: settings.rows[0]!.timezone,
        threshold: Number(settings.rows[0]!.confidence_threshold),
      },
      lines.map((line) => ({
        sourceRef: line.sourceRef,
        clientRaw: line.clientRaw,
        categoryRaw: null,
        description: line.description,
        minutes: line.minutes,
        workDate: line.workDate,
        workDateInferred: line.workDateInferred,
        dateInvalid: false,
      })),
    );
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
