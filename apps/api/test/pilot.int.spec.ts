import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { AiGateway } from '../src/ai/ai-gateway';
import type { AiProviderFactory } from '../src/ai/provider';
import type { DatabaseService } from '../src/database/database.module';
import { normalizeClientName } from '../src/domain/client-name';
import { evaluateEntries, evaluateQuestions, goldenSchema, type QaAnswer } from '../src/pilot/golden';
import { pilotMetrics } from '../src/pilot/metrics';
import type { QaPlan } from '../src/qa/plan';
import { QaService } from '../src/qa/qa.service';
import { EnvelopeService, EnvironmentKeyProvider } from '../src/security/envelope';
import { RecordedAi } from './fakes/recorded-ai';

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration('pilot metrics and golden-set evaluation on PostgreSQL', () => {
  const tag = randomBytes(4).toString('hex');
  const ids = {
    admin: randomUUID(),
    gmail: randomUUID(),
    employee: randomUUID(),
    alpha: randomUUID(),
    alphaDuplicate: randomUUID(),
    audit: randomUUID(),
    inWindow: randomUUID(),
    outside: randomUUID(),
    run: randomUUID(),
    outsideRun: randomUUID(),
  };
  const names = { alpha: `Alpha ${tag} Traders`, audit: `Audit ${tag}`, employee: `Pilot ${tag}` };
  const entry = {
    auto: randomUUID(),
    corrected: randomUUID(),
    reviewed: randomUUID(),
    pending: randomUUID(),
    discarded: randomUUID(),
    superseded: randomUUID(),
  };
  let pool: Pool;
  let qa: QaService;

  async function insertEntry(
    id: string,
    emailId: string,
    run: string,
    ref: string,
    fields: { status: string; source?: 'auto' | 'admin'; client?: string; minutes?: number; date?: string },
  ) {
    const confirmed = fields.status === 'confirmed';
    await pool.query(
      `INSERT INTO time_entries(id,email_id,extraction_run_id,employee_id,client_id,category_id,description,minutes,
         work_date,status,confirmation_source,confirmed_by_id,confirmed_at,source_ref)
       VALUES ($1,$2,$3,$4,$5,$6,'pilot line',$7,$8,$9,$10,$11,$12,$13)`,
      [
        id,
        emailId,
        run,
        ids.employee,
        fields.client ?? ids.alpha,
        ids.audit,
        fields.minutes ?? 60,
        fields.date ?? '2026-11-03',
        fields.status,
        confirmed ? fields.source : null,
        confirmed && fields.source === 'admin' ? ids.admin : null,
        confirmed ? new Date() : null,
        ref,
      ],
    );
  }
  const audit = (entryId: string, action: string) =>
    pool.query(
      `INSERT INTO entry_audit_log(id,entry_id,changed_by_id,actor_type,action,before_json,after_json)
       VALUES ($1,$2,$3,'user',$4,'{}','{}')`,
      [randomUUID(), entryId, ids.admin, action],
    );

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const envelope = new EnvelopeService(
      new EnvironmentKeyProvider({
        ACTIVE_KEY_ID: 'k1',
        ENCRYPTION_KEYS_JSON: JSON.stringify({ k1: randomBytes(32).toString('base64') }),
      }),
    );
    const factories = new Map<string, AiProviderFactory>([['recorded', () => new RecordedAi()]]);
    const database = { pool } as DatabaseService;
    qa = new QaService(database, new AiGateway(database, envelope, factories, { timeoutMs: 500, retries: 0 }));

    await pool.query('INSERT INTO app_users(id,email) VALUES ($1,$2)', [ids.admin, `${ids.admin}@example.test`]);
    await pool.query("INSERT INTO app_user_roles(user_id,role) VALUES ($1,'admin')", [ids.admin]);
    await pool.query('INSERT INTO employees(id,name,email) VALUES ($1,$2,$3)', [
      ids.employee,
      names.employee,
      `${ids.employee}@example.test`,
    ]);
    await pool.query('INSERT INTO clients(id,canonical_name) VALUES ($1,$2),($3,$4)', [
      ids.alpha,
      names.alpha,
      ids.alphaDuplicate,
      `${names.alpha} duplicate`,
    ]);
    await pool.query(
      `INSERT INTO client_aliases(id,client_id,alias_text,normalized_text,source) VALUES ($1,$2,$3,$4,'seed')`,
      [randomUUID(), ids.alpha, names.alpha, normalizeClientName(names.alpha)],
    );
    await pool.query(`INSERT INTO categories(id,name,description) VALUES ($1,$2,'fixture')`, [ids.audit, names.audit]);
    await pool.query(
      `INSERT INTO gmail_connections(id,google_account,connected_at,connection_start_at,status)
       VALUES ($1,$2,now(),now(),'disconnected')`,
      [ids.gmail, `${ids.gmail}@example.test`],
    );
    // One email inside November 2026 (firm time), one just outside it.
    for (const [email, run, sent] of [
      [ids.inWindow, ids.run, '2026-11-03T05:00:00Z'],
      [ids.outside, ids.outsideRun, '2026-11-30T19:00:00Z'],
    ] as const) {
      await pool.query(
        `INSERT INTO emails(id,gmail_connection_id,gmail_message_id,employee_id,sent_at,raw_object_key,status)
         VALUES ($1,$2,$3,$4,$5,$6,'processed')`,
        [email, ids.gmail, `pilot-${email}`, ids.employee, sent, `synthetic://${email}`],
      );
      await pool.query("INSERT INTO extraction_runs(id,email_id,run_number,status) VALUES ($1,$2,1,'completed')", [
        run,
        email,
      ]);
    }
    await insertEntry(entry.auto, ids.inWindow, ids.run, 'r1', { status: 'confirmed', source: 'auto', minutes: 90 });
    // Auto-confirmed, then an Admin corrected it: the edit makes the source 'admin'.
    await insertEntry(entry.corrected, ids.inWindow, ids.run, 'r2', { status: 'confirmed', source: 'admin' });
    await audit(entry.corrected, 'entry_edit');
    await insertEntry(entry.reviewed, ids.inWindow, ids.run, 'r3', {
      status: 'confirmed',
      source: 'admin',
      client: ids.alphaDuplicate,
      minutes: 30,
    });
    await audit(entry.reviewed, 'review_confirm');
    await insertEntry(entry.pending, ids.inWindow, ids.run, 'r4', { status: 'needs_review' });
    await pool.query("INSERT INTO review_reasons(id,entry_id,code) VALUES ($1,$2,'client_unknown')", [
      randomUUID(),
      entry.pending,
    ]);
    await insertEntry(entry.discarded, ids.inWindow, ids.run, 'r5', { status: 'needs_review' });
    await pool.query("UPDATE time_entries SET status='discarded' WHERE id=$1", [entry.discarded]);
    await audit(entry.discarded, 'review_discard');
    await insertEntry(entry.superseded, ids.inWindow, ids.run, 'r6', { status: 'needs_review' });
    await pool.query("UPDATE time_entries SET status='superseded' WHERE id=$1", [entry.superseded]);
    await insertEntry(randomUUID(), ids.outside, ids.outsideRun, 'r1', { status: 'confirmed', source: 'auto' });
    // The duplicate is merged after the fact; evaluation must resolve it to the survivor.
    await pool.query('UPDATE clients SET merged_into_id=$1 WHERE id=$2', [ids.alpha, ids.alphaDuplicate]);
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query('DELETE FROM qa_log WHERE asked_by_id=$1', [ids.admin]);
    await pool.query('DELETE FROM emails WHERE id=ANY($1::uuid[])', [[ids.inWindow, ids.outside]]);
    await pool.query('DELETE FROM gmail_connections WHERE id=$1', [ids.gmail]);
    await pool.query('DELETE FROM categories WHERE id=$1', [ids.audit]);
    await pool.query('UPDATE clients SET merged_into_id=NULL WHERE id=$1', [ids.alphaDuplicate]);
    await pool.query('DELETE FROM client_aliases WHERE client_id=$1', [ids.alpha]);
    await pool.query('DELETE FROM clients WHERE id=ANY($1::uuid[])', [[ids.alpha, ids.alphaDuplicate]]);
    await pool.query('DELETE FROM employees WHERE id=$1', [ids.employee]);
    await pool.query('DELETE FROM app_user_roles WHERE user_id=$1', [ids.admin]);
    await pool.query('DELETE FROM app_users WHERE id=$1', [ids.admin]);
    await pool.end();
  });

  test('auto-accept, review and observed error rates for emails sent in the window', async () => {
    const metrics = await pilotMetrics(pool, { from: '2026-11-01', toExclusive: '2026-12-01' });
    expect(metrics.emails).toEqual({ processed: 1 });
    expect(metrics.entries).toEqual({
      extracted: 5,
      autoConfirmed: 1,
      reviewConfirmed: 1,
      pending: 1,
      discarded: 1,
      superseded: 1,
      correctedAfterAuto: 1,
    });
    // Two of five lines were auto-confirmed (one later corrected): 40% auto-accept, 50% of those wrong.
    expect(metrics.rates).toEqual({ autoAccept: 0.4, review: 0.6, observedError: 0.5 });
    expect(metrics.reviewReasons).toEqual([{ code: 'client_unknown', count: 1 }]);
  });

  test('labelled entries: field accuracy, merged clients resolved, unseen errors listed', async () => {
    const message = `pilot-${ids.inWindow}`;
    const golden = goldenSchema.parse({
      entries: [
        {
          gmailMessageId: message,
          sourceRef: 'r1',
          client: names.alpha,
          category: names.audit,
          minutes: 60,
          workDate: '2026-11-03',
        },
        {
          gmailMessageId: message,
          sourceRef: 'r3',
          client: names.alpha.toUpperCase(),
          category: names.audit,
          minutes: 30,
          workDate: '2026-11-03',
        },
        {
          gmailMessageId: message,
          sourceRef: 'r6',
          client: names.alpha,
          category: names.audit,
          minutes: 60,
          workDate: '2026-11-03',
        },
      ],
    });
    const result = await evaluateEntries(pool, golden.entries);
    expect(result).toMatchObject({
      labelled: 3,
      found: 2,
      missing: [`${message}#r6`],
      fieldAccuracy: { client: 1, category: 1, minutes: 0.5, workDate: 1 },
      allFieldsCorrect: 0.5,
      autoConfirmedWrong: [`${message}#r1`],
      mismatches: [{ ref: `${message}#r1`, fields: ['minutes'], status: 'confirmed' }],
    });
  });

  test('labelled questions run through validated Q&A; unplanned ones skip without AI', async () => {
    const plan = (extra: Partial<QaPlan>): QaPlan => ({
      kind: 'query',
      metric: 'total_hours',
      group_by: null,
      client: names.alpha,
      employee: null,
      category: null,
      other_filters: [],
      status: 'confirmed',
      period: {
        type: 'range',
        preset: null,
        year: null,
        month: null,
        quarter: null,
        from: '2026-11-01',
        to_inclusive: '2026-11-30',
      },
      ...extra,
    });
    const golden = goldenSchema.parse({
      questions: [
        { question: 'Hours for Alpha in November?', plan: plan({}), expected: 3.5 },
        { question: 'Entries for Alpha in November?', plan: plan({ metric: 'entry_count' }), expected: 3 },
        {
          question: 'Hours by category in November',
          plan: plan({ group_by: 'category' }),
          expectedRows: { [names.audit]: 3.5 },
        },
        { question: 'Wrong label on purpose', plan: plan({}), expected: 2 },
        { question: 'How many hours did Alpha log?', expected: 3.5 },
      ],
    });
    const result = await evaluateQuestions(
      golden.questions,
      (question, p) => qa.ask(ids.admin, { question, plan: p }, new Date('2026-12-08T06:00:00Z')) as Promise<QaAnswer>,
    );
    // Alpha's confirmed November lines: 90 + 60 minutes in one email and 60 in the other = 3.5 h in 3
    // entries. The 30-minute line stays on the flagged duplicate (a real merge would move it).
    expect(result).toMatchObject({
      asked: 5,
      matched: 3,
      skipped: [{ question: 'How many hours did Alpha log?', status: 'unavailable' }],
      wrong: [{ question: 'Wrong label on purpose', expected: 2, actual: 3.5 }],
      accuracy: 0.75,
    });
  });
});
