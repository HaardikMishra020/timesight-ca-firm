import { BadRequestException, Body, Controller, Get, Put, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AuthenticatedRequest } from '../auth/auth.guard';
import { RequireRole } from '../auth/auth.decorator';
import { DatabaseService } from '../database/database.module';
import { parseInput } from '../http/parse';

const settingsPatch = z
  .object({
    financialYearStartMonth: z.number().int().min(1).max(12),
    timezone: z.string().min(1).max(100),
    confidenceThreshold: z.number().min(0).max(1),
  })
  .strict();

function verifyTimezone(timezone: string) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
  } catch {
    throw new BadRequestException('Invalid timezone');
  }
}

@ApiTags('settings')
@Controller('settings/firm')
export class SettingsController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  @ApiOperation({ summary: 'Firm reporting settings' })
  async get() {
    const result = await this.database.pool.query(`SELECT financial_year_start_month,
      timezone,confidence_threshold FROM firm_settings WHERE id = true`);
    return result.rows[0];
  }

  @Put()
  @RequireRole('admin')
  @ApiOperation({ summary: 'Update firm reporting settings with audit history' })
  async update(@Body() raw: unknown, @Req() request: AuthenticatedRequest) {
    const patch = parseInput(settingsPatch, raw);
    verifyTimezone(patch.timezone);
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      const before = await client.query(`SELECT financial_year_start_month,timezone,
        confidence_threshold FROM firm_settings WHERE id = true FOR UPDATE`);
      const after = await client.query(
        `UPDATE firm_settings
        SET financial_year_start_month = $1, timezone = $2, confidence_threshold = $3,
            updated_at = now() WHERE id = true
        RETURNING financial_year_start_month,timezone,confidence_threshold`,
        [patch.financialYearStartMonth, patch.timezone, patch.confidenceThreshold],
      );
      await client.query(
        `INSERT INTO entity_audit_log
        (id,entity_type,entity_id,action,actor_type,changed_by_id,before_json,after_json)
        VALUES ($1,'firm_settings',$2,'update','user',$3,$4,$5)`,
        [
          randomUUID(),
          '00000000-0000-0000-0000-000000000001',
          request.user!.id,
          JSON.stringify(before.rows[0]),
          JSON.stringify(after.rows[0]),
        ],
      );
      await client.query('COMMIT');
      return after.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
