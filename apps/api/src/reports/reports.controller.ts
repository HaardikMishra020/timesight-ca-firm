import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { DatabaseService } from '../database/database.module';
import { parseInput } from '../http/parse';
import { getHoursReport } from './hours-report';
import { compileGroupedHoursQuery } from '../domain/report-query';

const reportQuery = z
  .object({
    from: z.iso.date(),
    toExclusive: z.iso.date(),
    clientId: z.uuid().optional(),
    employeeId: z.uuid().optional(),
    categoryId: z.uuid().optional(),
  })
  .strict()
  .refine((input) => input.from < input.toExclusive, 'from must precede toExclusive');
const groupedQuery = z
  .object({
    from: z.iso.date(),
    toExclusive: z.iso.date(),
    groupBy: z.enum(['client', 'employee', 'category']),
    clientId: z.uuid().optional(),
    employeeId: z.uuid().optional(),
    categoryId: z.uuid().optional(),
  })
  .strict()
  .refine((input) => input.from < input.toExclusive, 'from must precede toExclusive');

@ApiTags('reports')
@Controller('reports')
export class ReportsController {
  constructor(private readonly database: DatabaseService) {}

  @Get('hours')
  @ApiOperation({ summary: 'Confirmed and pending minutes for a validated filter' })
  async hours(@Query() raw: unknown) {
    const filters = parseInput(reportQuery, raw);
    return getHoursReport(this.database.pool, filters);
  }

  @Get('breakdown')
  @ApiOperation({ summary: 'Confirmed hours grouped by a fixed dimension' })
  async breakdown(@Query() raw: unknown) {
    const { groupBy, ...filters } = parseInput(groupedQuery, raw);
    const query = compileGroupedHoursQuery(filters, groupBy);
    const result = await this.database.pool.query(query.sql, query.values);
    return result.rows.map((row) => ({ ...row, minutes: Number(row.minutes), entry_count: Number(row.entry_count) }));
  }
}
