import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { DatabaseService } from '../database/database.module';
import { RequireRole } from '../auth/auth.decorator';
import { parseInput } from '../http/parse';
import { AuthenticatedRequest } from '../auth/auth.guard';
import {
  acceptInTransaction,
  bulkAssignClientInTransaction,
  bulkReview,
  BulkReviewError,
  discardInTransaction,
  editConfirmedInTransaction,
  resolveInTransaction,
  ReviewError,
  withTransaction,
} from './review-actions';
import { decodeCursor, listReviewQueue, REVIEW_REASONS } from './review-queue';

const patchSchema = z
  .object({
    clientId: z.uuid(),
    categoryId: z.uuid(),
    minutes: z.number().int().min(1).max(960),
    workDate: z.iso.date(),
  })
  .strict();
const version = z.number().int().min(1);

/** Domain codes to HTTP; bodies carry the stable code and fixed message only. */
export function reviewHttpError(error: unknown): never {
  if (error instanceof BulkReviewError) {
    throw new UnprocessableEntityException({ code: 'BULK_REJECTED', failures: error.failures });
  }
  // The database refused a reference to a record merged while this request was in flight.
  const raced = mergedReference(error);
  if (raced) throw new ConflictException({ code: raced, message: 'Record was merged; reload and try again' });
  if (!(error instanceof ReviewError)) throw error;
  const body = { code: error.code, message: error.message };
  switch (error.code) {
    case 'ENTRY_NOT_FOUND':
      throw new NotFoundException(body);
    case 'ADMIN_REQUIRED':
      throw new ForbiddenException(body);
    case 'NOT_PENDING':
    case 'NOT_CONFIRMED':
    case 'VERSION_CONFLICT':
      throw new ConflictException(body);
    default:
      throw new BadRequestException(body);
  }
}

@ApiTags('reviews')
@Controller('reviews')
@RequireRole('admin')
export class ReviewController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  @ApiOperation({ summary: 'Review queue: reason counts, pending entries with suggestions and source trace' })
  async list(@Query() raw: unknown) {
    const query = parseInput(
      z
        .object({
          reason: z.enum(REVIEW_REASONS).optional(),
          limit: z.coerce.number().int().min(1).max(100).default(50),
          cursor: z.string().max(200).optional(),
        })
        .strict(),
      raw,
    );
    if (query.cursor && !decodeCursor(query.cursor)) throw new BadRequestException('Invalid cursor');
    return listReviewQueue(this.database.pool, query);
  }

  @Get('count')
  @ApiOperation({ summary: 'Pending review count for the navigation badge' })
  async count() {
    const result = await this.database.pool.query<{ pending: number }>(
      "SELECT count(*)::int AS pending FROM time_entries WHERE status='needs_review'",
    );
    return result.rows[0];
  }

  @Post('bulk')
  @ApiOperation({ summary: 'Accept, resolve or discard many entries; all or nothing, with every failure listed' })
  async bulk(@Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    const input = parseInput(
      z
        .object({
          items: z
            .array(
              z.discriminatedUnion('action', [
                z
                  .object({
                    entryId: z.uuid(),
                    action: z.enum(['accept', 'discard']),
                    expectedVersion: version.optional(),
                  })
                  .strict(),
                z
                  .object({
                    entryId: z.uuid(),
                    action: z.literal('resolve'),
                    patch: patchSchema,
                    expectedVersion: version.optional(),
                  })
                  .strict(),
              ]),
            )
            .min(1)
            .max(100),
        })
        .strict(),
      raw,
    );
    return bulkReview(this.database.pool, request.user!.id, input.items).catch(reviewHttpError);
  }

  @Post('bulk/client')
  @ApiOperation({
    summary: 'Assign a client to every pending entry with the same raw client name and learn the alias',
  })
  async bulkClient(@Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    const input = parseInput(
      z.object({ clientNameRaw: z.string().trim().min(1).max(200), clientId: z.uuid() }).strict(),
      raw,
    );
    return withTransaction(this.database.pool, (client) =>
      bulkAssignClientInTransaction(client, request.user!.id, input.clientNameRaw, input.clientId),
    ).catch(reviewHttpError);
  }

  @Post(':id/accept')
  @ApiOperation({ summary: 'Confirm the suggestion as shown (client, category, hours and date must be present)' })
  async accept(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() raw: unknown,
    @Req() request: AuthenticatedRequest,
  ) {
    const input = parseInput(z.object({ expectedVersion: version.optional() }).strict(), raw ?? {});
    return withTransaction(this.database.pool, (client) =>
      acceptInTransaction(client, id, request.user!.id, input.expectedVersion),
    ).catch(reviewHttpError);
  }

  @Post(':id/resolve')
  @ApiOperation({ summary: 'Confirm a corrected entry with an audit record' })
  async resolve(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() raw: unknown,
    @Req() request: AuthenticatedRequest,
  ) {
    const body = parseInput(patchSchema.extend({ expectedVersion: version.optional() }).strict(), raw);
    const { expectedVersion, ...patch } = body;
    return withTransaction(this.database.pool, (client) =>
      resolveInTransaction(client, id, request.user!.id, patch, expectedVersion),
    ).catch(reviewHttpError);
  }

  @Post(':id/discard')
  @ApiOperation({ summary: 'Discard a pending entry (not a timesheet line) with an audit record' })
  async discard(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() raw: unknown,
    @Req() request: AuthenticatedRequest,
  ) {
    const input = parseInput(z.object({ expectedVersion: version.optional() }).strict(), raw ?? {});
    return withTransaction(this.database.pool, (client) =>
      discardInTransaction(client, id, request.user!.id, input.expectedVersion),
    ).catch(reviewHttpError);
  }
}

@ApiTags('entries')
@Controller('entries')
@RequireRole('admin')
export class EntriesController {
  constructor(private readonly database: DatabaseService) {}

  @Patch(':id')
  @ApiOperation({ summary: 'Correct a confirmed entry; requires the current version and is audited' })
  async edit(@Param('id', new ParseUUIDPipe()) id: string, @Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    const input = parseInput(patchSchema.partial().extend({ expectedVersion: version }).strict(), raw);
    const { expectedVersion, ...patch } = input;
    return withTransaction(this.database.pool, (client) =>
      editConfirmedInTransaction(client, id, request.user!.id, patch, expectedVersion),
    ).catch(reviewHttpError);
  }

  @Get(':id/history')
  @ApiOperation({ summary: 'Audit trail for one entry: who, when, before and after' })
  async history(@Param('id', new ParseUUIDPipe()) id: string) {
    const result = await this.database.pool.query(
      `SELECT a.action,a.actor_type AS "actorType",a.changed_by_id AS "changedById",u.email AS "changedByEmail",
         a.before_json AS before,a.after_json AS after,a.created_at AS "createdAt"
       FROM entry_audit_log a LEFT JOIN app_users u ON u.id=a.changed_by_id
       WHERE a.entry_id=$1 ORDER BY a.created_at,a.id`,
      [id],
    );
    return result.rows;
  }
}

const MERGED_CODES: Record<string, string> = {
  TS_CLIENT_MERGED: 'CLIENT_MERGED',
  TS_CATEGORY_MERGED: 'CATEGORY_MERGED',
};

export function mergedReference(error: unknown): string | null {
  if (!error || typeof error !== 'object' || !('code' in error) || error.code !== '23514') return null;
  const message = 'message' in error && typeof error.message === 'string' ? error.message : '';
  return MERGED_CODES[message] ?? null;
}
