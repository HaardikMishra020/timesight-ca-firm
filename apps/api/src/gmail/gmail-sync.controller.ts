import { Controller, Post } from '@nestjs/common';
import { RequireRole } from '../auth/auth.decorator';
import { GmailSyncService } from './gmail-sync.service';

@Controller('gmail')
@RequireRole('admin')
export class GmailSyncController {
  constructor(private readonly sync: GmailSyncService) {}
  @Post('sync')
  syncNow() {
    return this.sync.discover();
  }
}
