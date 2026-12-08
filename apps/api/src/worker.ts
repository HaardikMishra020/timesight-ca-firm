import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { GmailSyncService } from './gmail/gmail-sync.service';
import { EmailProcessingService } from './ingestion/email-processor';
import { DatabaseService } from './database/database.module';
import { runObjectDeletions } from './storage/object-cleanup';
import { ObjectStore } from './storage/object-store';
import { loadConfig } from './config';

async function main() {
  loadConfig();
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const sync = app.get(GmailSyncService);
  const emails = app.get(EmailProcessingService);
  const database = app.get(DatabaseService);
  const objects = app.get(ObjectStore);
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
      // Owed object deletions (deleted emails, replaced attachments); failures retry with backoff.
      while ((await runObjectDeletions(database.pool, objects, { limit: 50 })).deleted === 50) {
        /* keep going while full batches succeed */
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
