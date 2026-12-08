import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { GmailSyncService } from './gmail/gmail-sync.service';
import { EmailProcessingService } from './ingestion/email-processor';
import { loadConfig } from './config';

async function main() {
  loadConfig();
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const sync = app.get(GmailSyncService);
  const emails = app.get(EmailProcessingService);
  const discover = async () => {
    try {
      await sync.discover();
    } catch {
      process.stderr.write('Gmail discovery failed\n');
    }
  };
  const drainJobs = async () => {
    try {
      await sync.sweep();
      while (await sync.processOne()) {
        /* drain ready Gmail jobs */
      }
      while (await emails.processOne()) {
        /* drain queued emails into extraction runs */
      }
    } catch {
      process.stderr.write('Gmail worker iteration failed\n');
    }
  };
  await discover();
  await drainJobs();
  setInterval(() => void discover(), 10 * 60_000);
  setInterval(() => void drainJobs(), 30_000);
}

main().catch(() => {
  process.stderr.write('Gmail worker could not start\n');
  process.exitCode = 1;
});
