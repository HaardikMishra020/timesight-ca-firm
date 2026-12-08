import { BadRequestException, Controller, Get, Header, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { DatabaseService } from '../database/database.module';
import { PERIOD_PRESETS } from '../domain/periods';
import { TREND_BUCKETS } from '../domain/report-query';
import { parseInput } from '../http/parse';
import { getHoursReport } from './hours-report';
import {
  breakdown,
  decodeEntriesCursor,
  entries,
  entriesCsv,
  missingDays,
  overview,
  resolveFilters,
  trend,
  type FilterInput,
} from './reporting';

/** Either a named period (resolved in the firm calendar) or an explicit half-open range. */
const filterFields = {
  period: z.enum(PERIOD_PRESETS).optional(),
  from: z.iso.date().optional(),
  toExclusive: z.iso.date().optional(),
  clientId: z.uuid().optional(),
  employeeId: z.uuid().optional(),
  categoryId: z.uuid().optional(),
};
const MAX_RANGE_DAYS = 3 * 366;
/** Exactly one of a named period or a range, in order, at most three years long. */
function validPeriod(input: FilterInput) {
  if (input.period) return !input.from && !input.toExclusive;
  if (!input.from || !input.toExclusive || input.from >= input.toExclusive) return false;
  return (Date.parse(input.toExclusive) - Date.parse(input.from)) / 86_400_000 <= MAX_RANGE_DAYS;
}
function withPeriod<T extends z.ZodRawShape>(extra: T) {
  return z
    .object({ ...filterFields, ...extra })
    .strict()
    .refine(
      (input) => validPeriod(input as FilterInput),
      'Give either a period, or from and toExclusive in order (at most three years)',
    );
}

const filterOnly = withPeriod({});
const groupedQuery = withPeriod({ groupBy: z.enum(['client', 'employee', 'category']) });
const trendQuery = withPeriod({ bucket: z.enum(TREND_BUCKETS).default('week') });
const entriesQuery = withPeriod({
  status: z.enum(['confirmed', 'pending', 'all']).default('confirmed'),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  cursor: z.string().max(200).optional(),
});
const csvQuery = withPeriod({ status: z.enum(['confirmed', 'pending', 'all']).default('confirmed') });

const pick = (input: FilterInput): FilterInput => ({
  period: input.period,
  from: input.from,
  toExclusive: input.toExclusive,
  clientId: input.clientId,
  employeeId: input.employeeId,
  categoryId: input.categoryId,
});

/**
 * Dashboard figures (PRD 6.6). Every number comes from parameterized SQL over the reporting
 * views, run as the SELECT-only reporting role; drill-down uses the same filter compiler, so a
 * total always equals the sum of the entries behind it.
 */
@ApiTags('reports')
@Controller('reports')
export class ReportsController {
  constructor(private readonly database: DatabaseService) {}

  private filters(input: FilterInput) {
    return resolveFilters(this.database.pool, pick(input));
  }

  @Get('hours')
  @ApiOperation({ summary: 'Confirmed and pending minutes for a validated filter' })
  async hours(@Query() raw: unknown) {
    const { filters } = await this.filters(parseInput(filterOnly, raw));
    return getHoursReport(this.database.pool, filters);
  }

  @Get('period')
  @ApiOperation({ summary: 'Resolve a named period (this quarter, previous financial year ...) to dates' })
  async period(@Query() raw: unknown) {
    const { period } = await this.filters(parseInput(filterOnly, raw));
    return period;
  }

  @Get('overview')
  @ApiOperation({
    summary: 'Headline totals, pending badge, previous-period comparison and unallocated pending count',
  })
  async overview(@Query() raw: unknown) {
    const { filters, period } = await this.filters(parseInput(filterOnly, raw));
    return { period, ...(await overview(this.database.pool, filters)) };
  }

  @Get('breakdown')
  @ApiOperation({ summary: 'Confirmed and pending hours grouped by client, employee or category' })
  async breakdown(@Query() raw: unknown) {
    const input = parseInput(groupedQuery, raw);
    const { filters } = await this.filters(input);
    return breakdown(this.database.pool, filters, input.groupBy);
  }

  @Get('trend')
  @ApiOperation({ summary: 'Confirmed and pending minutes per day, week or month; empty buckets are zero' })
  async trend(@Query() raw: unknown) {
    const input = parseInput(trendQuery, raw);
    const { filters } = await this.filters(input);
    return trend(this.database.pool, filters, input.bucket);
  }

  @Get('entries')
  @ApiOperation({ summary: 'Drill-down: the entries behind a figure, with source email and matching totals' })
  async entries(@Query() raw: unknown) {
    const input = parseInput(entriesQuery, raw);
    const cursor = input.cursor ? decodeEntriesCursor(input.cursor) : undefined;
    if (cursor === null) throw new BadRequestException('Invalid cursor');
    const { filters, period } = await this.filters(input);
    return {
      period,
      ...(await entries(this.database.pool, filters, { status: input.status, limit: input.limit, cursor })),
    };
  }

  @Get('entries.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="timesight-entries.csv"')
  @ApiOperation({ summary: 'Export the filtered entries as CSV' })
  async entriesCsv(@Query() raw: unknown) {
    const input = parseInput(csvQuery, raw);
    const { filters } = await this.filters(input);
    return entriesCsv(this.database.pool, filters, input.status);
  }

  @Get('missing-days')
  @ApiOperation({ summary: 'Working days (Monday to Saturday) on which an active employee has no entries' })
  async missingDays(@Query() raw: unknown) {
    const { filters } = await this.filters(parseInput(filterOnly, raw));
    return missingDays(this.database.pool, filters);
  }
}
