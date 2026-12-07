import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';
import { DatabaseModule } from './database/database.module';
import { AuthModule } from './auth/auth.module';
import { ReportsModule } from './reports/reports.module';
import { ReviewModule } from './review/review.module';
import { SettingsModule } from './settings/settings.module';

@Module({ imports: [DatabaseModule, AuthModule, ReportsModule, ReviewModule, SettingsModule], controllers: [HealthController] })
export class AppModule {}

