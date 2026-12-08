import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { AiGateway } from '../src/ai/ai-gateway';
import { resumeAi } from '../src/ai/pause';
import { DEFAULT_CATEGORIES, seedDefaultCategories } from '../src/categories/default-categories';
import { importClients } from '../src/clients/import-clients';
import type { DatabaseService } from '../src/database/database.module';
import { EmailProcessingService } from '../src/ingestion/email-processor';
import { resolveEntry } from '../src/review/resolve-entry';
import { EnvelopeService, EnvironmentKeyProvider, purposes } from '../src/security/envelope';
import { LocalObjectStore } from '../src/storage/object-store';
import { RecordedAi } from './fakes/recorded-ai';
import { mimeMessage, workbook, XLSX_TYPE } from './fixtures/timesheets';

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration('AI extraction, matching and learning on PostgreSQL', () => {
  const envelope = new EnvelopeService(
    new EnvironmentKeyProvider({
      ACTIVE_KEY_ID: 'k1',
      ENCRYPTION_KEYS_JSON: JSON.stringify({ k1: randomBytes(32).toString('base64') }),
    }),
  );
  // A per-run token keeps client names unique in the shared test database.
  const tag = randomBytes(4).toString('hex');
  const ids = {
    employee: randomUUID(),
    gmail: randomUUID(),
    admin: randomUUID(),
    ai: randomUUID(),
    sharma: randomUUID(),
    north: randomUUID(),
    south: randomUUID(),
  };
  const sender = `${ids.employee}@example.test`;
  const createdCategories: string[] = [];
  const categoryIds: Record<string, string> = {};
  const provider = new RecordedAi();
  let pool: Pool;
  let directory: string;
  let processor: EmailProcessingService;

  // Each email gets its own past work day so the 12-hour day-total rule does not couple tests.
  let day = 0;
  async function queue(raw: Buffer) {
    day += 1;
    const sentAt = `2026-11-${String(day).padStart(2, '0')}T06:30:00Z`;
    const store = new LocalObjectStore(envelope, directory);
    const object = await store.put(raw, 'message/rfc822');
    const id = randomUUID();
    await pool.query(
      `INSERT INTO emails(id,gmail_connection_id,gmail_message_id,employee_id,sent_at,subject,raw_object_key,
         raw_sha256,raw_size_bytes,status)
       VALUES ($1,$2,$3,$4,$8,'Timesheet',$5,$6,$7,'queued')`,
      [id, ids.gmail, `msg-${id}`, ids.employee, object.key, object.sha256, object.size, sentAt],
    );
    return id;
  }
  const drain = async () => {
    const outcomes = [];
    for (let outcome = await processor.processOne(); outcome; outcome = await processor.processOne()) {
      outcomes.push(outcome);
    }
    return outcomes;
  };
  const email = async (id: string) =>
    (
      await pool.query<{ status: string; status_reason: string | null }>(
        'SELECT status,status_reason FROM emails WHERE id=$1',
        [id],
      )
    ).rows[0]!;
  const entries = async (emailId: string) =>
    (
      await pool.query<{
        id: string;
        client_id: string | null;
        category_id: string | null;
        minutes: number | null;
        status: string;
        confidence_client: string | null;
        reasons: Array<{ code: string; details: Record<string, unknown> | null }>;
      }>(
        `SELECT e.id,e.client_id,e.category_id,e.minutes,e.status,e.confidence_client::text,
           COALESCE(json_agg(json_build_object('code',r.code,'details',r.details) ORDER BY r.code)
             FILTER (WHERE r.code IS NOT NULL),'[]') AS reasons
         FROM time_entries e LEFT JOIN review_reasons r ON r.entry_id=e.id
         WHERE e.email_id=$1 GROUP BY e.id ORDER BY e.minutes`,
        [emailId],
      )
    ).rows;
  const runs = async (emailId: string) =>
    (
      await pool.query<{
        run_number: number;
        status: string;
        provider: string;
        model: string | null;
        prompt_version: string | null;
        usage: string[];
      }>(
        `SELECT r.run_number,r.status,r.provider,r.model,r.prompt_version,
           COALESCE(array_agg(u.status ORDER BY u.created_at) FILTER (WHERE u.id IS NOT NULL),'{}') AS usage
         FROM extraction_runs r LEFT JOIN ai_usage_log u ON u.extraction_run_id=r.id
         WHERE r.email_id=$1 GROUP BY r.id ORDER BY r.run_number`,
        [emailId],
      )
    ).rows;
  const addClient = async (id: string, name: string, normalized: string) => {
    await pool.query('INSERT INTO clients(id,canonical_name) VALUES ($1,$2)', [id, name]);
    await pool.query(
      `INSERT INTO client_aliases(id,client_id,alias_text,normalized_text,source) VALUES ($1,$2,$3,$4,'seed')`,
      [randomUUID(), id, name, normalized],
    );
  };
  const aiEntry = (client: string, category: string, hours: string, evidence: string) => ({
    client,
    category,
    description: evidence,
    hours_text: hours,
    date_text: null,
    evidence,
    confidence: { client: 0.95, category: 0.9, hours: 0.97 },
  });

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    directory = await mkdtemp(join(tmpdir(), 'timesight-ai-'));
    const database = { pool } as DatabaseService;
    const gateway = new AiGateway(database, envelope, new Map([['recorded', () => provider]]), {
      timeoutMs: 1_000,
      retries: 2,
      backoffMs: 0,
    });
    processor = new EmailProcessingService(database, new LocalObjectStore(envelope, directory), gateway);
    await pool.query('INSERT INTO employees(id,name,email) VALUES ($1,$2,$3)', [ids.employee, 'Fixture', sender]);
    await pool.query(
      `INSERT INTO gmail_connections(id,google_account,connected_at,connection_start_at,status)
       VALUES ($1,$2,now(),now(),'disconnected')`,
      [ids.gmail, `${ids.gmail}@example.test`],
    );
    await pool.query('INSERT INTO app_users(id,email) VALUES ($1,$2)', [ids.admin, `${ids.admin}@example.test`]);
    await pool.query("INSERT INTO app_user_roles(user_id,role) VALUES ($1,'admin')", [ids.admin]);
    await addClient(ids.sharma, `Sharma & Sons ${tag}`, `sharma and sons ${tag}`);
    await addClient(ids.north, `Alpha Traders North ${tag}`, `alpha traders north ${tag}`);
    await addClient(ids.south, `Alpha Traders South ${tag}`, `alpha traders south ${tag}`);
    for (const name of ['GST', 'Income Tax Filing']) {
      const created = await pool.query<{ id: string }>(
        `INSERT INTO categories(id,name,description) VALUES ($1,$2,'fixture') ON CONFLICT(name) DO NOTHING RETURNING id`,
        [randomUUID(), name],
      );
      if (created.rows[0]) createdCategories.push(created.rows[0].id);
      categoryIds[name] = (
        await pool.query<{ id: string }>('SELECT id FROM categories WHERE name=$1', [name])
      ).rows[0]!.id;
    }
    const key = envelope.encrypt('sk-fixture-not-a-real-key', purposes.aiApiKey(ids.ai));
    await pool.query(
      `INSERT INTO ai_connections(id,provider_type,display_name,api_key_ciphertext,api_key_key_id,key_last4,
         default_model,status,created_by_id)
       VALUES ($1,'recorded','Recorded',$2,$3,'-key','model-a','active',$4)`,
      [ids.ai, key.ciphertext, key.keyId, ids.admin],
    );
    await pool.query(
      `INSERT INTO ai_settings(id,routing_mode,single_connection_id) VALUES (true,'single',$1)
       ON CONFLICT(id) DO UPDATE SET routing_mode='single',single_connection_id=$1,single_model=NULL,hard_stop=false`,
      [ids.ai],
    );
  });

  afterAll(async () => {
    if (pool) {
      const clients = [ids.sharma, ids.north, ids.south];
      await pool.query('DELETE FROM emails WHERE employee_id=$1', [ids.employee]);
      await pool.query('DELETE FROM sheet_layout_mappings WHERE employee_id=$1', [ids.employee]);
      await pool.query('DELETE FROM ai_usage_log WHERE connection_id=$1', [ids.ai]);
      await pool.query('DELETE FROM ai_settings WHERE single_connection_id=$1', [ids.ai]);
      await pool.query('DELETE FROM ai_connections WHERE id=$1', [ids.ai]);
      await pool.query('DELETE FROM learning_examples WHERE confirmed_by_id=$1', [ids.admin]);
      const imported = await pool.query<{ id: string }>(
        "SELECT entity_id AS id FROM entity_audit_log WHERE changed_by_id=$1 AND entity_type='client'",
        [ids.admin],
      );
      const allClients = [...clients, ...imported.rows.map((row) => row.id)];
      await pool.query('DELETE FROM client_aliases WHERE client_id = ANY($1::uuid[])', [allClients]);
      await pool.query('DELETE FROM clients WHERE id = ANY($1::uuid[])', [allClients]);
      await pool.query('DELETE FROM categories WHERE id = ANY($1::uuid[])', [createdCategories]);
      await pool.query('DELETE FROM entity_audit_log WHERE changed_by_id=$1', [ids.admin]);
      await pool.query('DELETE FROM gmail_connections WHERE id=$1', [ids.gmail]);
      await pool.query('DELETE FROM employees WHERE id=$1', [ids.employee]);
      await pool.query('DELETE FROM app_user_roles WHERE user_id=$1', [ids.admin]);
      await pool.query('DELETE FROM app_users WHERE id=$1', [ids.admin]);
      await pool.end();
    }
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  test('a prose email is extracted by AI into exact minutes, linked to its run and usage', async () => {
    const body = `Hi sir,\nDid GSTR-3B for Sharma & Sons ${tag} 2h, ITR for Mehta ${tag} 3.5 hrs\nRegards`;
    provider.script({
      output: {
        entries: [
          aiEntry(`Sharma & Sons ${tag}`, 'GST', '2h', `Did GSTR-3B for Sharma & Sons ${tag} 2h`),
          aiEntry(`Mehta ${tag}`, 'Income Tax Filing', '3.5 hrs', `ITR for Mehta ${tag} 3.5 hrs`),
        ],
      },
      inputTokens: 321,
      outputTokens: 88,
    });
    // "Mehta" matches no client well enough, so the AI is shown candidates; it declines them all.
    provider.script({ output: { matches: [{ ref: 'R1', choice: null, confidence: 0.2 }] } });
    const id = await queue(mimeMessage({ from: sender, body }));
    expect(await drain()).toEqual([
      expect.objectContaining({ emailId: id, status: 'partial', entries: 2, pending: 1 }),
    ]);
    const rows = await entries(id);
    expect(rows.map((row) => [row.client_id, row.minutes, row.status])).toEqual([
      [ids.sharma, 120, 'confirmed'],
      [null, 210, 'needs_review'],
    ]);
    expect(rows[1]!.reasons.map((reason) => reason.code)).toEqual(['low_confidence', 'unknown_client']);
    expect(await runs(id)).toEqual([
      expect.objectContaining({
        status: 'completed',
        provider: 'recorded',
        model: 'model-a',
        prompt_version: expect.stringContaining('text-extract-v3'),
        usage: ['succeeded', 'succeeded'],
      }),
    ]);
    const usage = await pool.query(
      'SELECT input_tokens,output_tokens,provider_type_snapshot FROM ai_usage_log WHERE connection_id=$1',
      [ids.ai],
    );
    expect(usage.rows).toEqual([
      { input_tokens: 321, output_tokens: 88, provider_type_snapshot: 'recorded' },
      { input_tokens: 100, output_tokens: 50, provider_type_snapshot: 'recorded' },
    ]);
    const [extraction, matching] = provider.requests.slice(-2);
    expect(extraction!.input).toContain('- GST: ');
    expect(extraction!.system).not.toContain(tag);
    expect(matching!.task).toBe('client_matching');
    expect(matching!.input).toContain(`written "Mehta ${tag}"`);
  });

  test('malformed AI output fails the email with a failed run that keeps every paid attempt', async () => {
    provider.script({ output: { entries: 'none' } }, { output: '{' }, { output: { entries: [], extra: true } });
    const id = await queue(mimeMessage({ from: sender, body: `Sharma & Sons ${tag} worked 2h on GST` }));
    expect((await drain())[0]).toMatchObject({ status: 'failed', issues: ['AI_OUTPUT_INVALID'] });
    expect(await email(id)).toEqual({ status: 'failed', status_reason: 'AI_OUTPUT_INVALID' });
    expect(await runs(id)).toEqual([
      expect.objectContaining({ status: 'failed', usage: ['invalid_output', 'invalid_output', 'invalid_output'] }),
    ]);
    expect(await entries(id)).toEqual([]);
  });

  test('fabricated evidence is rejected rather than trusted', async () => {
    provider.script({ output: { entries: [aiEntry(`Sharma & Sons ${tag}`, 'GST', '4h', 'Audit for Sharma 4h')] } });
    const id = await queue(mimeMessage({ from: sender, body: `Sharma & Sons ${tag} 2h GST` }));
    await drain();
    expect(await email(id)).toEqual({ status: 'failed', status_reason: 'AI_EVIDENCE_MISMATCH' });
    expect(await entries(id)).toEqual([]);
  });

  test('a provider outage pauses AI, keeps emails queued without spending attempts, and costs stay traceable', async () => {
    provider.script({ error: 'AI_UNAVAILABLE' }, { error: 'AI_TIMEOUT' }, { error: 'AI_RATE_LIMITED' });
    const body = `Sharma & Sons ${tag} | ITR filing 1h`;
    const id = await queue(mimeMessage({ from: sender, body }));
    expect((await drain())[0]).toMatchObject({ status: 'held', issues: ['ai_paused'] });
    expect(await email(id)).toEqual({ status: 'queued', status_reason: 'ai_paused' });
    const attempts = await pool.query('SELECT processing_attempts FROM emails WHERE id=$1', [id]);
    expect(attempts.rows[0].processing_attempts).toBe(0);
    const pause = await pool.query<{ reason: string; transient: boolean }>(
      'SELECT paused_reason AS reason,paused_until > now() AS transient FROM ai_settings WHERE id=true',
    );
    expect(pause.rows).toEqual([{ reason: 'AI_RATE_LIMITED', transient: true }]);
    // While paused, another email needing AI waits too, and no call is made.
    const calls = provider.requests.length;
    const second = await queue(mimeMessage({ from: sender, body: `Sharma & Sons ${tag} | GST 2h` }));
    expect((await drain())[0]).toMatchObject({ emailId: second, status: 'held', issues: ['ai_paused'] });
    expect(provider.requests).toHaveLength(calls);
    await pool.query('DELETE FROM emails WHERE id=$1', [second]);

    provider.script({ output: { entries: [aiEntry(`Sharma & Sons ${tag}`, 'Income Tax Filing', '1h', body)] } });
    expect(await resumeAi(pool)).toBe(1);
    expect((await drain())[0]).toMatchObject({ status: 'processed', entries: 1 });
    expect((await runs(id)).map((run) => [run.run_number, run.status, run.usage])).toEqual([
      [1, 'failed', ['failed', 'failed', 'failed']],
      [2, 'completed', ['succeeded']],
    ]);
  });

  test('without a configured provider a prose email fails visibly and no call is made', async () => {
    await pool.query('UPDATE ai_settings SET single_connection_id=NULL WHERE id=true');
    try {
      const calls = provider.requests.length;
      const id = await queue(mimeMessage({ from: sender, body: `Sharma & Sons ${tag} 2h GST` }));
      await drain();
      expect(await email(id)).toEqual({ status: 'failed', status_reason: 'ai_not_configured' });
      expect(provider.requests).toHaveLength(calls);
    } finally {
      await pool.query('UPDATE ai_settings SET single_connection_id=$1 WHERE id=true', [ids.ai]);
    }
  });

  test('an AI layout proposal is used when confident, then cached with zero further calls', async () => {
    const rows = [
      ['Party', 'Work', 'Spent'],
      [`Sharma & Sons ${tag}`, 'GST', 2],
    ];
    const attachment = () => ({ filename: 'odd.xlsx', contentType: XLSX_TYPE, content: workbook({ S: rows }, 'xlsx') });
    provider.script({
      output: { mapping: { headerRow: 0, columns: { client: 0, category: 1, hours: 2 } }, confidence: 0.92 },
    });
    const first = await queue(mimeMessage({ from: sender, body: 'Attached.', attachments: [attachment()] }));
    await drain();
    expect(await email(first)).toMatchObject({ status: 'processed' });
    expect((await entries(first)).map((row) => [row.minutes, row.status])).toEqual([[120, 'confirmed']]);
    expect((await runs(first))[0]).toMatchObject({ provider: 'recorded', prompt_version: 'layout-map-v1' });
    const calls = provider.requests.length;
    const second = await queue(mimeMessage({ from: sender, body: 'Attached.', attachments: [attachment()] }));
    await drain();
    expect(await email(second)).toMatchObject({ status: 'processed' });
    expect(provider.requests).toHaveLength(calls);
    expect((await runs(second))[0]).toMatchObject({ provider: 'deterministic', usage: [] });
  });

  test('a low-confidence layout proposal waits for an Admin and is not asked again', async () => {
    const rows = [
      ['Who', 'What', 'Effort'],
      [`Sharma & Sons ${tag}`, 'GST', 1],
    ];
    const attachment = () => ({ filename: 'x.xlsx', contentType: XLSX_TYPE, content: workbook({ S: rows }, 'xlsx') });
    provider.script({
      output: { mapping: { headerRow: 0, columns: { client: 0, category: 1, hours: 2 } }, confidence: 0.6 },
    });
    const first = await queue(mimeMessage({ from: sender, body: 'Attached.', attachments: [attachment()] }));
    await drain();
    expect(await email(first)).toMatchObject({ status: 'failed', status_reason: 'layout_unrecognized' });
    const stored = await pool.query(
      "SELECT approved,mapping_json FROM sheet_layout_mappings WHERE employee_id=$1 AND mapping_json->'columns'->>'hours'='2' AND approved=false",
      [ids.employee],
    );
    expect(stored.rows).toEqual([
      { approved: false, mapping_json: { headerRow: 0, columns: { client: 0, category: 1, hours: 2 } } },
    ]);
    const calls = provider.requests.length;
    await queue(mimeMessage({ from: sender, body: 'Attached.', attachments: [attachment()] }));
    await drain();
    expect(provider.requests).toHaveLength(calls);
  });

  test('fuzzy, ambiguous and never-seen clients enter review with reasons and suggestions', async () => {
    const id = await queue(
      mimeMessage({
        from: sender,
        body: [
          `Sharmaa & Sonss ${tag} | GST return | 1h`,
          `Alpha Traders ${tag} | Quarterly compliance pack ${tag} | 2h`,
          `Zeta Corp ${tag} | ITR filing | 3h`,
        ].join('\n'),
      }),
    );
    await drain();
    const [fuzzy, ambiguous, unknown] = await entries(id);
    expect(fuzzy).toMatchObject({ client_id: ids.sharma, status: 'needs_review' });
    expect(Number(fuzzy!.confidence_client)).toBeGreaterThanOrEqual(0.6);
    expect(Number(fuzzy!.confidence_client)).toBeLessThan(0.85);
    expect(fuzzy!.reasons).toEqual([
      { code: 'low_confidence', details: expect.objectContaining({ clientMatch: 'fuzzy' }) },
    ]);
    expect(ambiguous).toMatchObject({ client_id: null, category_id: null, status: 'needs_review' });
    const ambiguousReason = ambiguous!.reasons.find((reason) => reason.code === 'ambiguous_client')!;
    expect(
      (ambiguousReason.details!.clientCandidates as Array<{ clientId: string }>)
        .map((candidate) => candidate.clientId)
        .sort(),
    ).toEqual([ids.north, ids.south].sort());
    expect(ambiguous!.reasons.map((reason) => reason.code)).toContain('uncertain_category');
    expect(unknown!.reasons.map((reason) => reason.code)).toEqual(['low_confidence', 'unknown_client']);
  });

  test('an Admin confirmation teaches the alias and category used by the next email', async () => {
    const pending = await pool.query<{ id: string }>(
      `SELECT e.id FROM time_entries e JOIN review_reasons r ON r.entry_id=e.id
       WHERE e.employee_id=$1 AND r.code='ambiguous_client' AND e.status='needs_review'`,
      [ids.employee],
    );
    await resolveEntry(pool, pending.rows[0]!.id, ids.admin, {
      clientId: ids.north,
      categoryId: categoryIds.GST!,
      minutes: 120,
      workDate: '2026-11-20',
    });
    const alias = await pool.query('SELECT client_id,source FROM client_aliases WHERE normalized_text=$1', [
      `alpha traders ${tag}`,
    ]);
    expect(alias.rows).toEqual([{ client_id: ids.north, source: 'learned' }]);
    const id = await queue(
      mimeMessage({ from: sender, body: `Alpha Traders ${tag} | Quarterly compliance pack ${tag} | 1h` }),
    );
    await drain();
    expect(await entries(id)).toEqual([
      expect.objectContaining({ client_id: ids.north, category_id: categoryIds.GST, status: 'confirmed', reasons: [] }),
    ]);
  });

  test('client CSV import creates valid rows, skips invalid ones and never echoes PAN/GSTIN', async () => {
    const pan = 'ABCDE1234F';
    const csvText = [
      'Client Name,Code,PAN,GSTIN',
      `Imported One ${tag},IMP-${tag},${pan.toLowerCase()},`,
      `Imported Bad ${tag},,ABC123,`,
      `Imported One ${tag},,,`,
      `Sharma & Sons ${tag},,,`,
      ',,,',
      `,IMP-X-${tag},,`,
    ].join('\n');
    const summary = await importClients(pool, envelope, ids.admin, Buffer.from(csvText));
    expect(summary).toMatchObject({ created: 1, skipped: 4 });
    expect(summary.rows.map((row) => (row.status === 'created' ? 'created' : row.code))).toEqual([
      'created',
      'INVALID_PAN',
      'DUPLICATE_IN_FILE',
      'DUPLICATE_NAME',
      'NAME_REQUIRED',
    ]);
    expect(JSON.stringify(summary)).not.toContain(pan);
    const created = summary.rows[0] as { clientId: string };
    const stored = await pool.query<{ code: string; pan_ciphertext: Buffer; pan_key_id: string }>(
      'SELECT code,pan_ciphertext,pan_key_id FROM clients WHERE id=$1',
      [created.clientId],
    );
    expect(
      envelope
        .decrypt(stored.rows[0]!.pan_ciphertext, stored.rows[0]!.pan_key_id, purposes.clientPan(created.clientId))
        .toString(),
    ).toBe(pan);
    const audit = await pool.query<{ after_json: unknown }>(
      "SELECT after_json FROM entity_audit_log WHERE entity_id=$1 AND action='import'",
      [created.clientId],
    );
    expect(audit.rows[0]!.after_json).toMatchObject({ panSet: true, gstinSet: false });
    expect(JSON.stringify(audit.rows)).not.toContain(pan);
    await expect(importClients(pool, envelope, randomUUID(), Buffer.from(csvText))).rejects.toMatchObject({
      code: 'ADMIN_REQUIRED',
    });
  });

  test('default categories seed idempotently with descriptions and phrases', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await seedDefaultCategories(client);
      expect((await seedDefaultCategories(client)).created).toBe(0);
      const names = await client.query<{ name: string }>('SELECT name FROM categories WHERE name = ANY($1::text[])', [
        DEFAULT_CATEGORIES.map((category) => category.name),
      ]);
      expect(names.rows).toHaveLength(13);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
