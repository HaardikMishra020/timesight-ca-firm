import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';
import { DatabaseModule } from './database/database.module';
import { AuthModule } from './auth/auth.module';
import { ReportsModule } from './reports/reports.module';
import { ReviewModule } from './review/review.module';
import { EmailsModule } from './emails/emails.module';
import { AdminModule } from './admin/admin.module';
import { SettingsModule } from './settings/settings.module';
import { ReferenceController } from './reference.controller';
import { DemoController } from './demo.controller';
import { SecurityModule } from './security/security.module';
import { GmailModule } from './gmail/gmail.module';
import { StorageModule } from './storage/storage.module';
import { IngestionModule } from './ingestion/ingestion.module';
import { AiModule } from './ai/ai.module';
import { QaModule } from './qa/qa.module';
import { SummariesModule } from './summaries/summaries.module';

@Module({
  imports: [
    DatabaseModule,
    SecurityModule,
    StorageModule,
    AuthModule,
    GmailModule,
    AiModule,
    IngestionModule,
    ReportsModule,
    QaModule,
    SummariesModule,
    ReviewModule,
    EmailsModule,
    AdminModule,
    SettingsModule,
  ],
  controllers: [HealthController, ReferenceController, DemoController],
})
export class AppModule {}
