import { BadRequestException, Body, Controller, ForbiddenException, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { RequireRole } from './auth/auth.decorator';
import { DatabaseService } from './database/database.module';
import { parseInput } from './http/parse';
import { persistSyntheticEmail } from './ingestion/persist-synthetic';

const sampleSchema = z.object({ employeeId: z.uuid(), body: z.string().trim().min(1).max(10000) }).strict();

@ApiTags('demo')
@Controller('demo')
@RequireRole('admin')
export class DemoController {
  constructor(private readonly database: DatabaseService) {}

  @Post('messages')
  @ApiOperation({ summary: 'Process synthetic pipe-delimited sample lines in local demo mode only' })
  async create(@Body() raw: unknown) {
    if (process.env.NODE_ENV === 'production' || process.env.DEMO_MODE !== 'true') {
      throw new ForbiddenException('Demo ingestion is disabled');
    }
    const input = parseInput(sampleSchema, raw);
    const [connection, employee] = await Promise.all([
      this.database.pool.query<{ id: string }>(
        "SELECT id FROM gmail_connections WHERE google_account = 'synthetic@example.test'",
      ),
      this.database.pool.query<{ email: string }>('SELECT email FROM employees WHERE id = $1 AND active = true', [
        input.employeeId,
      ]),
    ]);
    if (connection.rowCount !== 1 || employee.rowCount !== 1) {
      throw new BadRequestException('Run the demo seed and choose an active employee');
    }
    return persistSyntheticEmail(this.database.pool, {
      connectionId: connection.rows[0]!.id,
      gmailMessageId: `sample-${randomUUID()}`,
      sender: employee.rows[0]!.email,
      sentAt: new Date(),
      subject: 'Synthetic sample timesheet',
      body: input.body,
    });
  }
}
