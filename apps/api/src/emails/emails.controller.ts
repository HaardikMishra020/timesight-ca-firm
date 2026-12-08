import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequireRole } from '../auth/auth.decorator';
import { AuthenticatedRequest } from '../auth/auth.guard';
import { DatabaseService } from '../database/database.module';
import { emailsWithPendingEntries, recordCorrection, ReprocessError, requestReprocess } from '../extraction/reprocess';
import { parseInput } from '../http/parse';
import { ReviewError } from '../review/review-actions';
import { cleanupStatus } from '../storage/object-cleanup';
import { ObjectStore } from '../storage/object-store';
import { deleteEmail, DeleteEmailError } from './delete-email';

/** Maps domain codes to HTTP errors; messages are codes, never content. */
export function reprocessHttpError(error: unknown): never {
  if (!(error instanceof ReprocessError)) throw error;
  switch (error.code) {
    case 'ADMIN_REQUIRED':
      throw new ForbiddenException('Admin role required');
    case 'EMAIL_NOT_FOUND':
      throw new NotFoundException(error.code);
    case 'EMAIL_BUSY':
    case 'CORRECTION_EXISTS':
    case 'CORRECTION_CYCLE':
    case 'CORRECTING_EMAIL_NOT_PROCESSED':
      throw new ConflictException(error.code);
    default:
      throw new BadRequestException(error.code);
  }
}

function deleteHttpError(error: unknown): never {
  if (error instanceof ReviewError && error.code === 'ADMIN_REQUIRED') throw new ForbiddenException(error.message);
  if (!(error instanceof DeleteEmailError)) throw error;
  if (error.code === 'EMAIL_NOT_FOUND') throw new NotFoundException(error.code);
  throw new ConflictException(error.code);
}

const listSchema = z
  .object({
    status: z.enum(['queued', 'processed', 'partial', 'failed', 'ignored']).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    before: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();

/**
 * Email metadata for ingestion health and the review source trace. Subjects and bodies are email
 * content and are never returned; the Gmail message ID lets the Admin open the original in Gmail.
 */
@ApiTags('emails')
@Controller('emails')
@RequireRole('admin')
export class EmailsController {
  constructor(
    private readonly database: DatabaseService,
    private readonly objects: ObjectStore,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Emails by status, newest first, with codes explaining partial or failed outcomes' })
  async list(@Query() raw: unknown) {
    const query = parseInput(listSchema, raw);
    const result = await this.database.pool.query(
      `SELECT e.id,e.gmail_message_id AS "gmailMessageId",e.sent_at AS "sentAt",e.status,e.status_reason AS "statusReason",
         e.processing_version AS "processingVersion",emp.id AS "employeeId",emp.name AS "employeeName",
         (SELECT count(*)::int FROM time_entries t WHERE t.email_id=e.id AND t.status='needs_review') AS "pendingEntries"
       FROM emails e JOIN employees emp ON emp.id=e.employee_id
       WHERE ($1::text IS NULL OR e.status=$1) AND ($2::timestamptz IS NULL OR e.sent_at < $2)
       ORDER BY e.sent_at DESC,e.id LIMIT $3`,
      [query.status ?? null, query.before ?? null, query.limit],
    );
    const items = result.rows as Array<{ sentAt: Date }>;
    return { items, nextBefore: items.length === query.limit ? items.at(-1)!.sentAt : null };
  }

  @Get('cleanup')
  @ApiOperation({ summary: 'Object-store deletions still owed after email deletion, with error codes' })
  cleanup() {
    return cleanupStatus(this.database.pool);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Source trace for one email: runs, attachments, corrections and entry counts' })
  async detail(@Param('id', new ParseUUIDPipe()) id: string) {
    const pool = this.database.pool;
    const email = await pool.query(
      `SELECT e.id,e.gmail_message_id AS "gmailMessageId",e.sent_at AS "sentAt",e.status,e.status_reason AS "statusReason",
         e.processing_version AS "processingVersion",emp.id AS "employeeId",emp.name AS "employeeName"
       FROM emails e JOIN employees emp ON emp.id=e.employee_id WHERE e.id=$1`,
      [id],
    );
    if (!email.rows[0]) throw new NotFoundException('EMAIL_NOT_FOUND');
    const [runs, attachments, corrections, entries] = await Promise.all([
      pool.query(
        `SELECT id,run_number AS "runNumber",provider,model,prompt_version AS "promptVersion",
           parser_version AS "parserVersion",status,error_code AS "errorCode",created_at AS "createdAt"
         FROM extraction_runs WHERE email_id=$1 ORDER BY run_number`,
        [id],
      ),
      pool.query(
        `SELECT part_id AS "partId",filename,mime_type AS "mimeType",size_bytes AS "sizeBytes",
           extraction_status AS "extractionStatus",line_count AS "lineCount"
         FROM email_attachments WHERE email_id=$1 ORDER BY part_id`,
        [id],
      ),
      pool.query(
        `SELECT correcting_email_id AS "correctingEmailId",original_email_id AS "originalEmailId",
           work_dates::text[] AS "workDates",created_at AS "createdAt"
         FROM email_corrections WHERE correcting_email_id=$1 OR original_email_id=$1 ORDER BY created_at`,
        [id],
      ),
      pool.query(
        'SELECT status,count(*)::int AS count FROM time_entries WHERE email_id=$1 GROUP BY status ORDER BY status',
        [id],
      ),
    ]);
    return {
      ...email.rows[0],
      runs: runs.rows,
      attachments: attachments.rows,
      corrections: corrections.rows,
      entryCounts: Object.fromEntries(
        entries.rows.map((row: { status: string; count: number }) => [row.status, row.count]),
      ),
    };
  }

  @Delete(':id')
  @ApiOperation({
    summary:
      'Delete one email and all derived content; totals change at once. `cleanup: pending` means stored objects are still being removed',
  })
  async remove(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthenticatedRequest) {
    return deleteEmail(this.database.pool, this.objects, request.user!.id, id).catch(deleteHttpError);
  }

  @Post(':id/reprocess')
  @ApiOperation({ summary: 'Queue one email for a new extraction run; confirmed entries are kept' })
  async reprocess(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: AuthenticatedRequest) {
    return requestReprocess(this.database.pool, request.user!.id, [id]).catch(reprocessHttpError);
  }

  @Post('reprocess')
  @ApiOperation({
    summary: 'Queue several emails, or up to `limit` emails that still have pending entries; all or nothing',
  })
  async reprocessMany(@Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    const input = parseInput(
      z.union([
        z.object({ emailIds: z.array(z.uuid()).min(1).max(200) }).strict(),
        z.object({ pendingReview: z.literal(true), limit: z.number().int().min(1).max(200).default(50) }).strict(),
      ]),
      raw,
    );
    const ids = 'emailIds' in input ? input.emailIds : await emailsWithPendingEntries(this.database.pool, input.limit);
    if (!ids.length) return { queued: [] };
    return requestReprocess(this.database.pool, request.user!.id, ids).catch(reprocessHttpError);
  }

  @Post(':id/corrects')
  @ApiOperation({
    summary: 'Record that this email corrects an earlier one from the same employee; supersedes its entries',
  })
  async corrects(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() raw: unknown,
    @Req() request: AuthenticatedRequest,
  ) {
    const input = parseInput(
      z.object({ originalEmailId: z.uuid(), workDates: z.array(z.iso.date()).min(1).max(62).optional() }).strict(),
      raw,
    );
    return recordCorrection(this.database.pool, request.user!.id, {
      correctingEmailId: id,
      originalEmailId: input.originalEmailId,
      workDates: input.workDates ?? null,
    }).catch(reprocessHttpError);
  }
}
