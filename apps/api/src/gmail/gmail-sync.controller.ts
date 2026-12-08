import { Controller, Get, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequireRole } from '../auth/auth.decorator';
import { GmailSyncService } from './gmail-sync.service';

@ApiTags('gmail')
@Controller('gmail')
@RequireRole('admin')
export class GmailSyncController {
  constructor(private readonly sync: GmailSyncService) {}

  @Post('sync')
  @ApiOperation({ summary: 'Discover new Gmail messages now; the worker processes the queued jobs' })
  syncNow() {
    return this.sync.discover();
  }

  @Get('health')
  @ApiOperation({ summary: 'Ingestion health: connection state, job counts, failure codes and email states' })
  health() {
    return this.sync.health();
  }
}
