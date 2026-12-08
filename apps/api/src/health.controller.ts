import { Controller, Get, HttpException, HttpStatus } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Pool } from 'pg';
import { PublicRoute } from './auth/auth.decorator';

@ApiTags('health')
@Controller('health')
export class HealthController {
  @Get('live')
  @PublicRoute()
  @ApiOperation({ summary: 'Process liveness' })
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  @PublicRoute()
  @ApiOperation({ summary: 'Database readiness' })
  async ready() {
    if (!process.env.DATABASE_URL) throw new HttpException('Database not configured', HttpStatus.SERVICE_UNAVAILABLE);
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 2000 });
    try {
      await pool.query('SELECT 1');
      return { status: 'ok' };
    } catch {
      throw new HttpException('Database unavailable', HttpStatus.SERVICE_UNAVAILABLE);
    } finally {
      await pool.end();
    }
  }
}
