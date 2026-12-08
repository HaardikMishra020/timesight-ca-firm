import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { DatabaseService } from '../database/database.module';
import { MimeError, parseMime, SHEET_MIME_TYPES, type SheetKind } from '../extraction/mime';
import {
  detectLayout,
  extractSheetLines,
  layoutMappingSchema,
  readWorkbook,
  SheetError,
  type LayoutMapping,
} from '../extraction/sheet-parser';
import { parseTextBody } from '../extraction/text-parser';
import { PARSER_VERSIONS, type ExtractedLine } from '../extraction/types';
import { EnvelopeError } from '../security/envelope';
import { ObjectStore, StorageError, type StoredObject } from '../storage/object-store';
import { insertEntries, resolveLineDate } from './persist-lines';

export const MAX_PROCESSING_ATTEMPTS = 6;
const LEASE = "interval '15 minutes'";
const PARSER_VERSION = `${PARSER_VERSIONS.mime};${PARSER_VERSIONS.sheet};${PARSER_VERSIONS.text}`;
const BODY_TEXT_LIMIT = 100_000;

type ClaimedEmail = {
  id: string;
  employee_id: string;
  sent_at: Date;
  raw_object_key: string;
  processing_attempts: number;
};

type AttachmentStatus = 'parsed' | 'layout_unrecognized' | 'unreadable' | 'encrypted' | 'empty';
type AttachmentRecord = {
  partRef: string;
  filename: string;
  mimeType: string;
  stored: StoredObject;
  status: AttachmentStatus;
  lineCount: number;
};
type LayoutRecord = { fingerprint: string; mapping: LayoutMapping | null };

/** Stable codes for `emails.status_reason`; never content. */
export type ProcessingIssue =
  | 'attachment_type_mismatch'
  | 'attachment_too_large'
  | 'attachment_unreadable'
  | 'attachment_encrypted'
  | 'layout_unrecognized'
  | 'sheet_truncated'
  | 'no_timesheet_content';

class PermanentFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export type ProcessingOutcome = {
  emailId: string;
  status: 'processed' | 'partial' | 'failed' | 'ignored' | 'retry';
  entries: number;
  pending: number;
  issues: string[];
};

/**
 * Turns a queued email into an extraction run: reads the encrypted raw MIME, stores spreadsheet
 * attachments, extracts lines from sheets (or from the body when no sheet yields lines) and
 * inserts validated entries. All database writes for one email commit together, so a malformed
 * file or a crash never leaves partial entries behind.
 */
@Injectable()
export class EmailProcessingService {
  constructor(
    private readonly database: DatabaseService,
    private readonly objects: ObjectStore,
  ) {}

  private get pool(): Pool {
    return this.database.pool;
  }

  /** Processes one ready email. Returns null when none is ready. */
  async processOne(): Promise<ProcessingOutcome | null> {
    const claimed = await this.pool.query<ClaimedEmail>(
      `UPDATE emails SET processing_attempts=processing_attempts+1,
         processing_available_at=now()+${LEASE},updated_at=now()
       WHERE id=(SELECT id FROM emails WHERE status='queued' AND processing_available_at<=now()
                   AND raw_object_key NOT LIKE 'synthetic://%'
                 ORDER BY processing_available_at,created_at FOR UPDATE SKIP LOCKED LIMIT 1)
       RETURNING id,employee_id,sent_at,raw_object_key,processing_attempts`,
    );
    const email = claimed.rows[0];
    if (!email) return null;
    const stored: string[] = [];
    try {
      return await this.process(email, stored);
    } catch (error) {
      await Promise.all(stored.map((key) => this.objects.delete(key).catch(() => undefined)));
      return this.fail(email, error);
    }
  }

  private async process(email: ClaimedEmail, stored: string[]): Promise<ProcessingOutcome> {
    const raw = await this.objects.get(email.raw_object_key);
    const message = await parseMime(raw);
    const issues = new Set<ProcessingIssue>();
    const attachments: AttachmentRecord[] = [];
    const layouts: LayoutRecord[] = [];
    const sheetLines: ExtractedLine[] = [];

    for (const attachment of message.attachments) {
      if (attachment.kind === null) continue;
      if (attachment.kind === 'mismatch') {
        issues.add('attachment_type_mismatch');
        continue;
      }
      const kind: SheetKind = attachment.kind;
      let object: StoredObject;
      try {
        object = await this.objects.put(attachment.content, SHEET_MIME_TYPES[kind]);
      } catch (error) {
        if (error instanceof StorageError && error.code === 'STORAGE_TOO_LARGE') {
          issues.add('attachment_too_large');
          continue;
        }
        throw error;
      }
      stored.push(object.key);
      const record: AttachmentRecord = {
        partRef: attachment.partRef,
        filename: attachment.filename,
        mimeType: SHEET_MIME_TYPES[kind],
        stored: object,
        status: 'empty',
        lineCount: 0,
      };
      attachments.push(record);
      let tables;
      try {
        tables = readWorkbook(attachment.content, kind);
      } catch (error) {
        const encrypted = error instanceof SheetError && error.code === 'SHEET_ENCRYPTED';
        record.status = encrypted ? 'encrypted' : 'unreadable';
        issues.add(encrypted ? 'attachment_encrypted' : 'attachment_unreadable');
        continue;
      }
      let unrecognized = false;
      for (const table of tables) {
        if (table.truncated) issues.add('sheet_truncated');
        const detection = detectLayout(table);
        if (detection.status === 'empty') continue;
        const approved = await this.approvedMapping(email.employee_id, detection.fingerprint);
        const mapping = approved ?? (detection.status === 'detected' ? detection.mapping : null);
        layouts.push({
          fingerprint: detection.fingerprint,
          mapping: detection.status === 'detected' ? detection.mapping : null,
        });
        if (!mapping) {
          unrecognized = true;
          continue;
        }
        const lines = extractSheetLines(table, mapping, attachment.partRef);
        record.lineCount += lines.length;
        sheetLines.push(...lines);
      }
      record.status = record.lineCount > 0 ? 'parsed' : unrecognized ? 'layout_unrecognized' : 'empty';
      if (unrecognized) issues.add('layout_unrecognized');
    }

    // A body that restates an attached sheet must not double count: the body is used only
    // when no attachment produced lines.
    const lines = sheetLines.length ? sheetLines : parseTextBody(message.text);
    if (!lines.length && !issues.size) issues.add('no_timesheet_content');
    return this.commit(email, message.text, attachments, layouts, lines, [...issues]);
  }

  private async approvedMapping(employeeId: string, fingerprint: string) {
    const result = await this.pool.query<{ mapping_json: unknown }>(
      `SELECT mapping_json FROM sheet_layout_mappings
       WHERE employee_id=$1 AND layout_fingerprint=$2 AND parser_version=$3 AND approved=true`,
      [employeeId, fingerprint, PARSER_VERSIONS.sheet],
    );
    const parsed = layoutMappingSchema.safeParse(result.rows[0]?.mapping_json);
    return parsed.success ? parsed.data : null;
  }

  private async commit(
    email: ClaimedEmail,
    text: string,
    attachments: AttachmentRecord[],
    layouts: LayoutRecord[],
    lines: ExtractedLine[],
    issues: string[],
  ): Promise<ProcessingOutcome> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query<{ status: string }>('SELECT status FROM emails WHERE id=$1 FOR UPDATE', [
        email.id,
      ]);
      if (current.rows[0]?.status !== 'queued') throw new PermanentFailure('EMAIL_NOT_QUEUED');
      const settings = await client.query<{ timezone: string; confidence_threshold: string }>(
        'SELECT timezone,confidence_threshold FROM firm_settings WHERE id=true',
      );
      if (!settings.rows[0]) throw new Error('Firm settings are not initialized');
      const runId = await this.insertRun(client, email.id, 'completed', null);
      for (const attachment of attachments) {
        await client.query(
          `INSERT INTO email_attachments(id,email_id,part_id,filename,mime_type,object_key,sha256,
             size_bytes,extraction_status,line_count)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            randomUUID(),
            email.id,
            attachment.partRef,
            attachment.filename,
            attachment.mimeType,
            attachment.stored.key,
            attachment.stored.sha256,
            attachment.stored.size,
            attachment.status,
            attachment.lineCount,
          ],
        );
      }
      for (const layout of layouts) {
        await client.query(
          `INSERT INTO sheet_layout_mappings(id,employee_id,layout_fingerprint,mapping_json,parser_version,approved)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT(employee_id,layout_fingerprint,parser_version) DO NOTHING`,
          [
            randomUUID(),
            email.employee_id,
            layout.fingerprint,
            JSON.stringify(layout.mapping ?? { status: 'awaiting_admin_mapping' }),
            PARSER_VERSIONS.sheet,
            layout.mapping !== null,
          ],
        );
      }
      const timezone = settings.rows[0].timezone;
      const pending = await insertEntries(
        client,
        {
          emailId: email.id,
          runId,
          employeeId: email.employee_id,
          sentAt: email.sent_at,
          timezone,
          threshold: Number(settings.rows[0].confidence_threshold),
        },
        lines.map((line) => resolveLineDate(line, new Date(email.sent_at), timezone)),
      );
      const blocking = issues.filter((issue) => issue !== 'no_timesheet_content');
      const status = !lines.length
        ? blocking.length
          ? 'failed'
          : 'ignored'
        : pending || blocking.length
          ? 'partial'
          : 'processed';
      await client.query(
        `UPDATE emails SET status=$2,status_reason=$3,body_text=$4,processing_available_at=now(),updated_at=now()
         WHERE id=$1`,
        [email.id, status, issues.length ? issues.join(',') : null, text.slice(0, BODY_TEXT_LIMIT) || null],
      );
      await client.query('COMMIT');
      return { emailId: email.id, status, entries: lines.length, pending, issues };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async insertRun(
    client: { query: Pool['query'] },
    emailId: string,
    status: 'completed' | 'failed',
    errorCode: string | null,
  ) {
    const runId = randomUUID();
    await client.query(
      `INSERT INTO extraction_runs(id,email_id,run_number,provider,model,prompt_version,parser_version,status,error_code)
       VALUES ($1,$2,(SELECT COALESCE(MAX(run_number),0)+1 FROM extraction_runs WHERE email_id=$2),
         'deterministic',NULL,NULL,$3,$4,$5)`,
      [runId, emailId, PARSER_VERSION, status, errorCode],
    );
    return runId;
  }

  private async fail(email: ClaimedEmail, error: unknown): Promise<ProcessingOutcome> {
    const { code, permanent } = classify(error);
    if (code === 'EMAIL_NOT_QUEUED') {
      return { emailId: email.id, status: 'retry', entries: 0, pending: 0, issues: [code] };
    }
    const exhausted = !permanent && email.processing_attempts >= MAX_PROCESSING_ATTEMPTS;
    if (permanent || exhausted) {
      const finalCode = exhausted ? `${code}:retries_exhausted` : code;
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        const updated = await client.query(
          `UPDATE emails SET status='failed',status_reason=$2,processing_available_at=now(),updated_at=now()
           WHERE id=$1 AND status='queued'`,
          [email.id, finalCode],
        );
        if (updated.rowCount) await this.insertRun(client, email.id, 'failed', finalCode);
        await client.query('COMMIT');
      } catch (failure) {
        await client.query('ROLLBACK');
        throw failure;
      } finally {
        client.release();
      }
      return { emailId: email.id, status: 'failed', entries: 0, pending: 0, issues: [finalCode] };
    }
    await this.pool.query(
      `UPDATE emails SET status_reason=$2,
         processing_available_at=now()+($3::integer * interval '1 second'),updated_at=now()
       WHERE id=$1 AND status='queued'`,
      [email.id, code, Math.min(3600, 30 * 2 ** email.processing_attempts)],
    );
    return { emailId: email.id, status: 'retry', entries: 0, pending: 0, issues: [code] };
  }
}

function classify(error: unknown): { code: string; permanent: boolean } {
  if (error instanceof PermanentFailure) return { code: error.code, permanent: true };
  if (error instanceof MimeError) return { code: error.code, permanent: true };
  if (error instanceof StorageError) {
    const permanent = error.code === 'STORAGE_NOT_FOUND' || error.code === 'STORAGE_CORRUPT';
    return { code: error.code, permanent };
  }
  if (error instanceof EnvelopeError) return { code: error.code, permanent: false };
  return { code: 'PROCESSING_FAILED', permanent: false };
}
