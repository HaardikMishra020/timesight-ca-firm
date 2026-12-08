import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { Pool } from 'pg';
import { AppModule } from './app.module';
import { loadConfig } from './config';
import { configurePgTypes } from './database/pg-types';
import { evaluateEntries, evaluateQuestions, goldenSchema, type QaAnswer } from './pilot/golden';
import { pilotMetrics } from './pilot/metrics';
import { QaService } from './qa/qa.service';

/**
 * Pilot commands (T20). Output is JSON counts and line references only, never email content.
 *   node dist/pilot-cli.js metrics --from 2026-12-01 --to 2027-01-01
 *   node dist/pilot-cli.js eval --labels ../golden/labels.json [--user admin@firm.example]
 */
function option(name: string) {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const config = loadConfig();
  if (!config.DATABASE_URL) throw new Error('DATABASE_URL is required');
  configurePgTypes();
  const command = process.argv[2];
  const pool = new Pool({ connectionString: config.DATABASE_URL });
  try {
    if (command === 'metrics') {
      const from = option('from');
      const toExclusive = option('to');
      if (!from || !toExclusive || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(toExclusive))
        throw new Error('Usage: metrics --from YYYY-MM-DD --to YYYY-MM-DD (exclusive)');
      process.stdout.write(`${JSON.stringify(await pilotMetrics(pool, { from, toExclusive }), null, 2)}\n`);
      return;
    }
    if (command === 'eval') {
      const file = option('labels');
      if (!file) throw new Error('Usage: eval --labels <file.json> [--user <admin email>]');
      const golden = goldenSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
      const entries = await evaluateEntries(pool, golden.entries);
      let questions = null;
      if (golden.questions.length) {
        const user = await pool.query<{ id: string }>(
          `SELECT u.id FROM app_users u JOIN app_user_roles r ON r.user_id=u.id AND r.role='admin'
           WHERE u.active AND ($1::text IS NULL OR u.email=$1) ORDER BY u.created_at LIMIT 1`,
          [option('user') ?? null],
        );
        if (!user.rows[0]) throw new Error('No active Admin to log the questions under');
        const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
        try {
          const qa = app.get(QaService);
          questions = await evaluateQuestions(
            golden.questions,
            (question, plan) => qa.ask(user.rows[0]!.id, { question, plan }) as Promise<QaAnswer>,
          );
        } finally {
          await app.close();
        }
      }
      process.stdout.write(`${JSON.stringify({ entries, questions }, null, 2)}\n`);
      return;
    }
    throw new Error('Commands: metrics, eval');
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  // Messages are usage or validation errors; label values are never echoed.
  process.stderr.write(`${error instanceof Error ? error.message.split('\n')[0] : 'Pilot command failed'}\n`);
  process.exitCode = 1;
});
