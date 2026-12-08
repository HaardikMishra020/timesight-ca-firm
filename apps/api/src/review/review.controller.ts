import { BadRequestException, Body, Controller, Get, Param, Post, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { DatabaseService } from '../database/database.module';
import { RequireRole } from '../auth/auth.decorator';
import { parseInput } from '../http/parse';
import { resolveEntry } from './resolve-entry';
import { discardEntry } from './discard-entry';
import { AuthenticatedRequest } from '../auth/auth.guard';

const patchSchema = z
  .object({
    clientId: z.uuid(),
    categoryId: z.uuid(),
    minutes: z.number().int().min(1).max(960),
    workDate: z.iso.date(),
  })
  .strict();

@ApiTags('reviews')
@Controller('reviews')
@RequireRole('admin')
export class ReviewController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  @ApiOperation({ summary: 'Pending entries and review reasons' })
  async list(@Query('limit') rawLimit?: string) {
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('Invalid limit');
    const result = await this.database.pool.query(
      `SELECT te.id,te.description,te.client_name_raw,
      te.client_id,te.category_id,te.minutes,te.work_date,te.source_ref,te.email_id,
      COALESCE(array_agg(rr.code) FILTER (WHERE rr.resolved_at IS NULL), '{}') AS reasons
      FROM time_entries te LEFT JOIN review_reasons rr ON rr.entry_id = te.id
      WHERE te.status = 'needs_review'
      GROUP BY te.id ORDER BY te.created_at ASC LIMIT $1`,
      [limit],
    );
    return result.rows;
  }

  @Post(':id/resolve')
  @ApiOperation({ summary: 'Confirm a corrected entry with an audit record' })
  async resolve(@Param('id') id: string, @Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    const body = parseInput(patchSchema, raw);
    return resolveEntry(this.database.pool, id, request.user!.id, body);
  }

  @Post(':id/discard')
  @ApiOperation({ summary: 'Discard a pending entry with an audit record' })
  async discard(@Param('id') id: string, @Req() request: AuthenticatedRequest) {
    return discardEntry(this.database.pool, id, request.user!.id);
  }
}
