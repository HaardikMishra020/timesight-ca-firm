import { Module } from '@nestjs/common';
import { EmailProcessingService } from './email-processor';

@Module({ providers: [EmailProcessingService], exports: [EmailProcessingService] })
export class IngestionModule {}
