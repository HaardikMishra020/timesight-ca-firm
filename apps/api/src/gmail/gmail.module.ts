import { Module } from '@nestjs/common';
import { GMAIL_API, GoogleGmailApi } from './gmail-api';
import { GmailConnectionController } from './gmail-connection.controller';
import { GmailConnectionService } from './gmail-connection.service';
import { GmailSyncController } from './gmail-sync.controller';
import { GmailSyncService } from './gmail-sync.service';

@Module({
  controllers: [GmailConnectionController, GmailSyncController],
  providers: [{ provide: GMAIL_API, useClass: GoogleGmailApi }, GmailConnectionService, GmailSyncService],
})
export class GmailModule {}
