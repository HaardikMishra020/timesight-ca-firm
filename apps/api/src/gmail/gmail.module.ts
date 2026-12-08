import { Module } from '@nestjs/common';
import { GmailConnectionController } from './gmail-connection.controller';
import { GmailConnectionService } from './gmail-connection.service';
import { GmailSyncService } from './gmail-sync.service';
import { GmailSyncController } from './gmail-sync.controller';

@Module({
  controllers: [GmailConnectionController, GmailSyncController],
  providers: [GmailConnectionService, GmailSyncService],
})
export class GmailModule {}
