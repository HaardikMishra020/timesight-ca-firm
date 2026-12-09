import { Injectable, Optional } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { AiGateway, AiGatewayError, writeUsage, type AiUsageRecord } from '../ai/ai-gateway';
import {
  checkLayoutProposal,
  EvidenceMismatch,
  layoutMappingSpec,
  linesFromTextExtraction,
  sanitizeEmailText,
  textExtractionSpec,
} from '../ai/tasks';
import { SidecarEmbedder } from '../ai/embeddings';
import { AiHold, HOLD_CODES, HOLD_DELAY, markRejectedKeys, PAUSE_ERRORS, pauseAi } from '../ai/pause';
import { DatabaseService } from '../database/database.module';
import { MimeError, parseMime, SHEET_MIME_TYPES, type SheetKind } from '../extraction/mime';
import {
  detectLayout,
  extractSheetLines,
  layoutMappingSchema,
  readWorkbook,
  SheetError,
  type LayoutMapping,
  type SheetTable,
} from '../extraction/sheet-parser';
import { currentMessage, parseTextBody } from '../extraction/text-parser';
import { assistMatching } from './ai-assist';
import { applyCorrections, linkSuccessors, supersedePending } from '../extraction/reprocess';
import { PARSER_VERSIONS, type ExtractedLine } from '../extraction/types';
import { EnvelopeError } from '../security/envelope';
import { enqueueObjectDeletions, runObjectDeletions } from '../storage/object-cleanup';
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
  subject: string | null;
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
/** `approved=false` with a mapping is an AI proposal awaiting an Admin; without one, nothing to suggest. */
type LayoutRecord = { fingerprint: string; mapping: LayoutMapping | null; approved: boolean; proposal: boolean };
type CachedLayout = { approved: boolean; mapping: LayoutMapping | null; proposed: boolean };

/** Per-email working state that must survive a thrown error (cleanup and usage accounting). */
type WorkState = { stored: string[]; replaced: string[]; usage: AiUsageRecord[]; ai: AiRunInfo | null };
type AiRunInfo = { providerType: string; model: string; promptVersions: Set<string> };

/** Stable codes for `emails.status_reason`; never content. */
export type ProcessingIssue =
  | 'attachment_type_mismatch'
  | 'attachment_too_large'
  | 'attachment_unreadable'
  | 'attachment_encrypted'
  | 'layout_unrecognized'
  | 'sheet_truncated'
  | 'no_timesheet_content'
  | 'possible_correction'
  | `ai_${string}`;

/** Visible in `status_reason` without making the email partial or failed. */
const ADVISORY_ISSUES = new Set(['no_timesheet_content', 'possible_correction']);
const CORRECTION_SUBJECT = /\b(revised|correction|corrected|updated|replaces?|amended)\b/i;

class PermanentFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export type ProcessingOutcome = {
  emailId: string;
  /** `held`: AI is paused or over budget; the email waits in the queue without spending an attempt. */
  status: 'processed' | 'partial' | 'failed' | 'ignored' | 'retry' | 'held';
  entries: number;
  pending: number;
  issues: string[];
  /** Lines skipped because their source already has an Admin-confirmed entry (reprocessing). */
  kept?: number;
  /** Earlier pending rows (and corrected rows) superseded by this run. */
  superseded?: number;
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
    private readonly ai: AiGateway,
    @Optional() private readonly embedder?: SidecarEmbedder,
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
       RETURNING id,employee_id,sent_at,raw_object_key,processing_attempts,subject`,
    );
    const email = claimed.rows[0];
    if (!email) return null;
    const state: WorkState = { stored: [], replaced: [], usage: [], ai: null };
    try {
      return await this.process(email, state);
    } catch (error) {
      await Promise.all(state.stored.map((key) => this.objects.delete(key).catch(() => undefined)));
      return this.fail(email, error, state);
    }
  }

  private async process(email: ClaimedEmail, state: WorkState): Promise<ProcessingOutcome> {
    const { stored } = state;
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
      // A reprocessed email reuses the attachment object it stored before (same part, same bytes).
      const previous = await this.storedAttachment(email.id, attachment.partRef);
      const digest = createHash('sha256').update(attachment.content).digest();
      if (previous && previous.sha256.equals(digest)) {
        object = previous;
      } else {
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
        if (previous) state.replaced.push(previous.key);
      }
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
        const cached = await this.cachedLayout(email.employee_id, detection.fingerprint);
        let mapping = cached?.approved ? cached.mapping : null;
        if (!mapping && detection.status === 'detected') {
          mapping = detection.mapping;
          layouts.push({ fingerprint: detection.fingerprint, mapping, approved: true, proposal: false });
        } else if (!mapping && !cached?.proposed) {
          // Zero AI calls once a layout has a stored proposal or approval for this sender.
          const proposal = await this.proposeLayout(table, state);
          layouts.push({
            fingerprint: detection.fingerprint,
            mapping: proposal?.mapping ?? null,
            approved: proposal?.approved ?? false,
            proposal: Boolean(proposal?.mapping),
          });
          if (proposal?.approved) mapping = proposal.mapping;
        }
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
    let lines = sheetLines.length ? sheetLines : parseTextBody(message.text);
    // Prose bodies go to the AI only when there is no spreadsheet attachment to read instead.
    const prose = currentMessage(message.text);
    if (!lines.length && !attachments.length && looksLikeTimesheetProse(prose)) {
      const result = await this.extractProse(prose, state);
      if (result.status === 'unavailable') issues.add(`ai_${result.code.slice(3).toLowerCase()}`);
      else lines = result.lines;
    }
    if (!lines.length && !issues.size) issues.add('no_timesheet_content');
    // Names and descriptions the spelling rules could not settle get an AI suggestion, if AI is set up.
    lines = await assistMatching(
      this.pool,
      this.ai,
      lines,
      await this.threshold(),
      state.usage,
      (...run) => this.noteAi(state, ...run),
      this.embedder,
    );
    if (lines.length && email.subject && CORRECTION_SUBJECT.test(email.subject)) issues.add('possible_correction');
    return this.commit(email, message.text, attachments, layouts, lines, [...issues], state);
  }

  private async storedAttachment(emailId: string, partRef: string): Promise<StoredObject | null> {
    const result = await this.pool.query<{ object_key: string; sha256: Buffer; size_bytes: number | null }>(
      'SELECT object_key,sha256,size_bytes FROM email_attachments WHERE email_id=$1 AND part_id=$2',
      [emailId, partRef],
    );
    const row = result.rows[0];
    return row ? { key: row.object_key, sha256: row.sha256, size: row.size_bytes ?? 0 } : null;
  }

  private async cachedLayout(employeeId: string, fingerprint: string): Promise<CachedLayout | null> {
    const result = await this.pool.query<{ mapping_json: unknown; approved: boolean }>(
      `SELECT mapping_json,approved FROM sheet_layout_mappings
       WHERE employee_id=$1 AND layout_fingerprint=$2 AND parser_version=$3`,
      [employeeId, fingerprint, PARSER_VERSIONS.sheet],
    );
    const row = result.rows[0];
    if (!row) return null;
    const parsed = layoutMappingSchema.safeParse(row.mapping_json);
    return {
      approved: row.approved && parsed.success,
      mapping: parsed.success ? parsed.data : null,
      proposed: parsed.success,
    };
  }

  private noteAi(state: WorkState, providerType: string, model: string, promptVersion: string) {
    state.ai ??= { providerType, model, promptVersions: new Set() };
    state.ai.promptVersions.add(promptVersion);
  }

  /** AI proposal for an unknown header; auto-approved only at or above the firm threshold. */
  private async proposeLayout(table: SheetTable, state: WorkState) {
    const result = await this.ai.call(layoutMappingSpec(table), state.usage);
    if (result.status !== 'ok') {
      if (HOLD_CODES.has(result.code)) throw new AiHold(result.code);
      return null;
    }
    this.noteAi(state, result.providerType, result.model, result.promptVersion);
    const mapping = checkLayoutProposal(table, result.data);
    if (!mapping) return null;
    return { mapping, approved: result.data.confidence >= (await this.threshold()) };
  }

  private async extractProse(text: string, state: WorkState) {
    const [categories, examples] = await Promise.all([
      this.pool.query<{ name: string; description: string }>(
        `SELECT name,description FROM categories WHERE active=true AND merged_into_id IS NULL ORDER BY sort_order,name`,
      ),
      this.pool.query<{ description: string; category: string }>(
        `SELECT le.description_text AS description,c.name AS category FROM learning_examples le
         JOIN categories c ON c.id=le.category_id
         WHERE le.active=true AND c.active=true AND c.merged_into_id IS NULL
         ORDER BY le.created_at DESC LIMIT 20`,
      ),
    ]);
    const body = sanitizeEmailText(text);
    const result = await this.ai.call(textExtractionSpec(body, categories.rows, examples.rows), state.usage);
    if (result.status !== 'ok') {
      if (HOLD_CODES.has(result.code)) throw new AiHold(result.code);
      return result;
    }
    this.noteAi(state, result.providerType, result.model, result.promptVersion);
    return { status: 'ok' as const, lines: linesFromTextExtraction(body, result.data) };
  }

  private async threshold() {
    const result = await this.pool.query<{ confidence_threshold: string }>(
      'SELECT confidence_threshold FROM firm_settings WHERE id=true',
    );
    return Number(result.rows[0]?.confidence_threshold ?? 0.85);
  }

  private async commit(
    email: ClaimedEmail,
    text: string,
    attachments: AttachmentRecord[],
    layouts: LayoutRecord[],
    lines: ExtractedLine[],
    issues: string[],
    state: WorkState,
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
      const runId = await this.insertRun(client, email.id, 'completed', null, state.ai);
      await writeUsage(client, state.usage, runId);
      for (const attachment of attachments) {
        await client.query(
          `INSERT INTO email_attachments(id,email_id,part_id,filename,mime_type,object_key,sha256,
             size_bytes,extraction_status,line_count)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT(email_id,part_id) DO UPDATE SET filename=EXCLUDED.filename,mime_type=EXCLUDED.mime_type,
             object_key=EXCLUDED.object_key,sha256=EXCLUDED.sha256,size_bytes=EXCLUDED.size_bytes,
             extraction_status=EXCLUDED.extraction_status,line_count=EXCLUDED.line_count,updated_at=now()`,
          [
            randomUUID(),
            email.id,
            attachment.partRef,
            attachment.filename,
            attachment.mimeType,
            attachment.stored.key,
            attachment.stored.sha256,
            attachment.stored.size || null,
            attachment.status,
            attachment.lineCount,
          ],
        );
      }
      for (const layout of layouts) {
        await client.query(
          `INSERT INTO sheet_layout_mappings(id,employee_id,layout_fingerprint,mapping_json,parser_version,approved)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT(employee_id,layout_fingerprint,parser_version) DO UPDATE
             SET mapping_json=EXCLUDED.mapping_json,approved=EXCLUDED.approved,updated_at=now()
             WHERE $7::boolean AND sheet_layout_mappings.approved=false
               AND NOT (sheet_layout_mappings.mapping_json ? 'headerRow')`,
          [
            randomUUID(),
            email.employee_id,
            layout.fingerprint,
            JSON.stringify(layout.mapping ?? { status: 'awaiting_admin_mapping' }),
            PARSER_VERSIONS.sheet,
            layout.approved,
            layout.proposal,
          ],
        );
      }
      const timezone = settings.rows[0].timezone;
      // Reprocessing: earlier pending and auto-confirmed rows give way to this run; Admin-confirmed
      // rows are never touched, and a line whose source has one is not inserted again.
      const { protectedRefs, supersededIds } = await supersedePending(client, email.id, runId);
      const fresh = lines.filter((line) => !protectedRefs.has(line.sourceRef));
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
        fresh.map((line) => resolveLineDate(line, new Date(email.sent_at), timezone)),
      );
      await linkSuccessors(client, supersededIds, runId);
      const corrected = await applyCorrections(client, email.id, runId);
      const blocking = issues.filter((issue) => !ADVISORY_ISSUES.has(issue));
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
      // Objects replaced by a changed attachment are unreferenced once this commits: owe their deletion
      // durably, then try it now. A store failure leaves them queued for the cleanup worker.
      const cleanupIds = await enqueueObjectDeletions(client, state.replaced, 'attachment_replaced', email.id);
      await client.query('COMMIT');
      await runObjectDeletions(this.pool, this.objects, { ids: cleanupIds }).catch(() => undefined);
      // A fallback may have succeeded after the primary rejected its key: stop routing to that key.
      await markRejectedKeys(this.pool, state.usage).catch(() => undefined);
      return {
        emailId: email.id,
        status,
        entries: fresh.length,
        pending,
        issues,
        kept: lines.length - fresh.length,
        superseded: supersededIds.length + corrected,
      };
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
    ai: AiRunInfo | null,
  ) {
    const runId = randomUUID();
    await client.query(
      `INSERT INTO extraction_runs(id,email_id,run_number,provider,model,prompt_version,parser_version,status,error_code)
       VALUES ($1,$2,(SELECT COALESCE(MAX(run_number),0)+1 FROM extraction_runs WHERE email_id=$2),
         $3,$4,$5,$6,$7,$8)`,
      [
        runId,
        emailId,
        ai?.providerType ?? 'deterministic',
        ai?.model ?? null,
        ai ? [...ai.promptVersions].sort().join(';') : null,
        PARSER_VERSION,
        status,
        errorCode,
      ],
    );
    return runId;
  }

  private async fail(email: ClaimedEmail, error: unknown, state: WorkState): Promise<ProcessingOutcome> {
    if (error instanceof AiHold) {
      return this.hold(email, error.code === 'AI_BUDGET_EXCEEDED' ? 'ai_budget_exceeded' : 'ai_paused', state);
    }
    if (error instanceof AiGatewayError && PAUSE_ERRORS.has(error.code)) {
      // Retries are spent: pause AI for every email and keep this one queued (PRD B-8).
      await pauseAi(this.pool, error.code, state.usage);
      return this.hold(email, 'ai_paused', state);
    }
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
        if (updated.rowCount) {
          const runId = await this.insertRun(client, email.id, 'failed', finalCode, state.ai);
          await writeUsage(client, state.usage, runId);
        }
        await client.query('COMMIT');
      } catch (failure) {
        await client.query('ROLLBACK');
        throw failure;
      } finally {
        client.release();
      }
      return { emailId: email.id, status: 'failed', entries: 0, pending: 0, issues: [finalCode] };
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query(
        `UPDATE emails SET status_reason=$2,
           processing_available_at=now()+($3::integer * interval '1 second'),updated_at=now()
         WHERE id=$1 AND status='queued'`,
        [email.id, code, Math.min(3600, 30 * 2 ** email.processing_attempts)],
      );
      // Paid AI attempts stay traceable: a failed run records them even though the email retries.
      if (updated.rowCount && state.usage.length) {
        const runId = await this.insertRun(client, email.id, 'failed', code, state.ai);
        await writeUsage(client, state.usage, runId);
      }
      await client.query('COMMIT');
    } catch (failure) {
      await client.query('ROLLBACK');
      throw failure;
    } finally {
      client.release();
    }
    return { emailId: email.id, status: 'retry', entries: 0, pending: 0, issues: [code] };
  }

  /** Keeps the email queued for later; the attempt it just used is given back. */
  private async hold(email: ClaimedEmail, reason: 'ai_paused' | 'ai_budget_exceeded', state: WorkState) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query(
        `UPDATE emails SET status_reason=$2,processing_attempts=greatest(processing_attempts-1,0),
           processing_available_at=now()+${HOLD_DELAY},updated_at=now()
         WHERE id=$1 AND status='queued'`,
        [email.id, reason],
      );
      // Paid AI attempts stay traceable even though the email waits.
      if (updated.rowCount && state.usage.length) {
        const runId = await this.insertRun(client, email.id, 'failed', reason, state.ai);
        await writeUsage(client, state.usage, runId);
      }
      await client.query('COMMIT');
    } catch (failure) {
      await client.query('ROLLBACK');
      throw failure;
    } finally {
      client.release();
    }
    return holdOutcome(email.id, reason);
  }
}

function holdOutcome(emailId: string, reason: string): ProcessingOutcome {
  return { emailId, status: 'held', entries: 0, pending: 0, issues: [reason] };
}

function classify(error: unknown): { code: string; permanent: boolean } {
  if (error instanceof PermanentFailure) return { code: error.code, permanent: true };
  if (error instanceof MimeError) return { code: error.code, permanent: true };
  if (error instanceof StorageError) {
    const permanent = error.code === 'STORAGE_NOT_FOUND' || error.code === 'STORAGE_CORRUPT';
    return { code: error.code, permanent };
  }
  if (error instanceof EnvelopeError) return { code: error.code, permanent: false };
  if (error instanceof AiGatewayError) return { code: error.code, permanent: !error.retryable };
  if (error instanceof EvidenceMismatch) return { code: 'AI_EVIDENCE_MISMATCH', permanent: true };
  return { code: 'PROCESSING_FAILED', permanent: false };
}

/** Cheap gate before a paid AI call: some text and at least one digit (hours are numeric). */
function looksLikeTimesheetProse(text: string) {
  const trimmed = text.trim();
  return trimmed.length >= 8 && /\d/.test(trimmed);
}
