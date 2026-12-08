import { BadRequestException, Body, Controller, Get, NotFoundException, Post, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AuthenticatedRequest } from '../auth/auth.guard';
import { PERIOD_PRESETS } from '../domain/periods';
import { parseInput } from '../http/parse';
import { SUMMARY_SCOPES, SummariesService, type SummaryRequest } from './summaries.service';

const MAX_RANGE_DAYS = 3 * 366;
const requestSchema = z
  .object({
    scope: z.enum(SUMMARY_SCOPES),
    scopeId: z.uuid().optional(),
    period: z.enum(PERIOD_PRESETS).optional(),
    from: z.iso.date().optional(),
    toExclusive: z.iso.date().optional(),
  })
  .strict()
  .refine((input) => (input.scope === 'firm') === !input.scopeId, 'scopeId is required unless scope is firm')
  .refine((input) => {
    if (input.period) return !input.from && !input.toExclusive;
    if (!input.from || !input.toExclusive || input.from >= input.toExclusive) return false;
    return (Date.parse(input.toExclusive) - Date.parse(input.from)) / 86_400_000 <= MAX_RANGE_DAYS;
  }, 'Give either a period, or from and toExclusive in order (at most three years)');

function summaryHttpError(error: unknown): never {
  if (error instanceof Error && error.message === 'SCOPE_NOT_FOUND') throw new NotFoundException(error.message);
  if (error instanceof Error && error.message === 'SCOPE_ID_REQUIRED') throw new BadRequestException(error.message);
  throw error;
}

/**
 * Work summaries for the firm, a client, an employee or a category in a period (PRD A-2). Each
 * sentence lists the entry IDs it is based on; the totals beside it come from SQL.
 */
@ApiTags('summaries')
@Controller('summaries')
export class SummariesController {
  constructor(private readonly summaries: SummariesService) {}

  @Get()
  @ApiOperation({ summary: 'The cached summary, only if written from exactly the current confirmed entries' })
  get(@Query() raw: unknown) {
    return this.summaries.get(parseInput(requestSchema, raw) as SummaryRequest).catch(summaryHttpError);
  }

  @Post()
  @ApiOperation({ summary: 'Generate (or return the still-valid cached) summary with source entry IDs' })
  generate(@Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    return this.summaries
      .generate(request.user!.id, parseInput(requestSchema, raw) as SummaryRequest)
      .catch(summaryHttpError);
  }
}
