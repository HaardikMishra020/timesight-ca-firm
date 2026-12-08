import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { AiGateway, writeUsage } from '../src/ai/ai-gateway';
import { AiConnections, ConnectionError } from '../src/ai/connections';
import { AiProviderError, type AiProviderFactory } from '../src/ai/provider';
import type { DatabaseService } from '../src/database/database.module';
import { EmailProcessingService } from '../src/ingestion/email-processor';
import { EnvelopeService, EnvironmentKeyProvider, purposes } from '../src/security/envelope';
import { LocalObjectStore } from '../src/storage/object-store';
import { RecordedAi } from './fakes/recorded-ai';
import { mimeMessage } from './fixtures/timesheets';

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration('BYOK AI connections, routing, budget and pause on PostgreSQL (recorded provider)', () => {
  const envelope = new EnvelopeService(
    new EnvironmentKeyProvider({
      ACTIVE_KEY_ID: 'k1',
      ENCRYPTION_KEYS_JSON: JSON.stringify({ k1: randomBytes(32).toString('base64') }),
    }),
  );
  const GOOD = `sk-good-${randomBytes(12).toString('hex')}`;
  const BAD = `sk-bad-${randomBytes(12).toString('hex')}`;
  const ids = { admin: randomUUID(), employee: randomUUID(), gmail: randomUUID() };
  const sender = `${ids.employee}@example.test`;
  /** Calls made by the processor and gateway go to this provider once the key is accepted. */
  const pipeline = new RecordedAi();
  /** Keys the recorded provider accepts; anything else is rejected as the real APIs would. */
  const accepted = new Set([GOOD]);
  const recorded: AiProviderFactory = ({ apiKey }) => {
    if (apiKey && accepted.has(apiKey)) return pipeline;
    const rejecting = new RecordedAi();
    rejecting.complete = () => Promise.reject(new AiProviderError('AI_AUTH_FAILED'));
    return rejecting;
  };
  const factories = new Map<string, AiProviderFactory>([
    ['recorded', recorded],
    ['plain', () => new RecordedAi({ type: 'plain', capabilities: [] }).script({ output: { ok: true } })],
  ]);
  let pool: Pool;
  let directory: string;
  let connections: AiConnections;
  let gateway: AiGateway;
  let processor: EmailProcessingService;

  const responses: unknown[] = [];
  const keep = <T>(value: T) => {
    responses.push(value);
    return value;
  };
  const okOnce = () => pipeline.script({ output: { ok: true } });
  const drain = async () => {
    const outcomes = [];
    for (let outcome = await processor.processOne(); outcome; outcome = await processor.processOne()) {
      outcomes.push(outcome);
    }
    return outcomes;
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const existing = await pool.query('SELECT 1 FROM ai_settings');
    if (existing.rowCount) throw new Error('timesight_test must have no ai_settings row before this suite');
    directory = await mkdtemp(join(tmpdir(), 'timesight-ai-config-'));
    const database = { pool } as DatabaseService;
    connections = new AiConnections(pool, envelope, factories, 1_000);
    gateway = new AiGateway(database, envelope, factories, { timeoutMs: 1_000, retries: 1, backoffMs: 0 });
    processor = new EmailProcessingService(database, new LocalObjectStore(envelope, directory), gateway);
    await pool.query('INSERT INTO app_users(id,email) VALUES ($1,$2)', [ids.admin, `${ids.admin}@example.test`]);
    await pool.query("INSERT INTO app_user_roles(user_id,role) VALUES ($1,'admin')", [ids.admin]);
    await pool.query('INSERT INTO employees(id,name,email) VALUES ($1,$2,$3)', [ids.employee, 'Fixture', sender]);
    await pool.query(
      `INSERT INTO gmail_connections(id,google_account,connected_at,connection_start_at,status)
       VALUES ($1,$2,now(),now(),'disconnected')`,
      [ids.gmail, `${ids.gmail}@example.test`],
    );
  });

  afterAll(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
    if (pool) {
      // No key appears in any response; audit and usage rows carry not even the last four characters.
      const audit = await pool.query(
        "SELECT before_json,after_json FROM entity_audit_log WHERE entity_type LIKE 'ai_%'",
      );
      const usage = await pool.query('SELECT * FROM ai_usage_log');
      const stored = JSON.stringify(audit.rows) + JSON.stringify(usage.rows);
      const leaks = [
        ...[GOOD, BAD].filter((key) => (JSON.stringify(responses) + stored).includes(key)),
        ...[GOOD, BAD].filter((key) => stored.includes(key.slice(-4))).map((key) => `last4:${key.slice(0, 7)}`),
      ];
      await pool.query('DELETE FROM emails WHERE employee_id=$1', [ids.employee]);
      await pool.query('DELETE FROM ai_usage_log');
      await pool.query('DELETE FROM ai_task_routes');
      await pool.query('DELETE FROM ai_settings');
      await pool.query('DELETE FROM ai_model_prices');
      await pool.query('DELETE FROM ai_connections WHERE created_by_id=$1', [ids.admin]);
      await pool.query("DELETE FROM entity_audit_log WHERE entity_type LIKE 'ai_%'");
      await pool.query('DELETE FROM gmail_connections WHERE id=$1', [ids.gmail]);
      await pool.query('DELETE FROM employees WHERE id=$1', [ids.employee]);
      await pool.query('DELETE FROM app_user_roles WHERE user_id=$1', [ids.admin]);
      await pool.query('DELETE FROM app_users WHERE id=$1', [ids.admin]);
      await pool.end();
      expect(leaks).toEqual([]);
    }
  });

  let primary: string;
  let backup: string;

  test('a saved key is encrypted, shown as its last four characters, tested and logged in usage', async () => {
    okOnce();
    const created = keep(
      await connections.create(ids.admin, {
        providerType: 'recorded',
        displayName: 'Primary',
        apiKey: GOOD,
        defaultModel: 'model-a',
      }),
    );
    primary = created.id;
    expect(created).toMatchObject({
      keyLast4: GOOD.slice(-4),
      status: 'active',
      lastTestStatus: 'passed',
      capabilities: ['structured_output'],
      test: { status: 'passed', errorCode: null },
    });
    const stored = await pool.query<{ api_key_ciphertext: Buffer; api_key_key_id: string }>(
      'SELECT api_key_ciphertext,api_key_key_id FROM ai_connections WHERE id=$1',
      [primary],
    );
    const row = stored.rows[0]!;
    expect(row.api_key_ciphertext.toString('utf8')).not.toContain(GOOD);
    expect(envelope.decrypt(row.api_key_ciphertext, row.api_key_key_id, purposes.aiApiKey(primary)).toString()).toBe(
      GOOD,
    );
    const usage = await pool.query(
      'SELECT task,provider_type_snapshot,extraction_run_id,status FROM ai_usage_log WHERE connection_id=$1',
      [primary],
    );
    expect(usage.rows).toEqual([
      { task: 'connection_test', provider_type_snapshot: 'recorded', extraction_run_id: null, status: 'succeeded' },
    ]);
    const request = pipeline.requests.at(-1)!;
    expect(request.input).toBe('ping');
  });

  test('an invalid key fails its test with a clear code and cannot be routed until replaced', async () => {
    const created = keep(
      await connections.create(ids.admin, {
        providerType: 'recorded',
        displayName: 'Backup',
        apiKey: BAD,
        defaultModel: 'model-b',
      }),
    );
    backup = created.id;
    expect(created).toMatchObject({ status: 'invalid', test: { status: 'failed', errorCode: 'AI_AUTH_FAILED' } });
    const single = { routingMode: 'single' as const, singleConnectionId: backup, singleModel: null };
    const budget = { budgetDailyUsd: null, budgetMonthlyUsd: null, hardStop: false };
    await expect(connections.saveSettings(ids.admin, { ...single, ...budget })).rejects.toEqual(
      new ConnectionError('CONNECTION_NOT_READY'),
    );
    await expect(
      connections.saveRoute(ids.admin, 'text_extraction', {
        connectionId: backup,
        model: 'model-b',
        fallbackConnectionId: null,
        fallbackModel: null,
      }),
    ).rejects.toEqual(new ConnectionError('CONNECTION_NOT_READY'));

    accepted.add(BAD.replace('bad', 'fixed'));
    okOnce();
    const replaced = keep(await connections.update(ids.admin, backup, { apiKey: BAD.replace('bad', 'fixed') }));
    expect(replaced).toMatchObject({ status: 'active', keyLast4: BAD.slice(-4), test: { status: 'passed' } });
    const audit = await pool.query<{ after_json: Record<string, unknown> }>(
      "SELECT after_json FROM entity_audit_log WHERE entity_id=$1 AND action='update'",
      [backup],
    );
    expect(audit.rows[0]!.after_json).toMatchObject({ keyReplaced: true, hasKey: true });
  });

  test('capability gating, unknown types, missing adapters and unsafe base URLs are refused', async () => {
    const plain = keep(
      await connections.create(ids.admin, { providerType: 'plain', displayName: 'Plain', defaultModel: 'm' }),
    );
    expect(plain).toMatchObject({ status: 'invalid', test: { status: 'failed', errorCode: 'AI_REQUEST_REJECTED' } });
    const unsupported = keep(
      await connections.create(ids.admin, { providerType: 'openai', displayName: 'No adapter', apiKey: BAD }),
    );
    expect(unsupported.test).toMatchObject({ status: 'failed', errorCode: 'AI_PROVIDER_UNSUPPORTED' });
    const unkeyed = new AiConnections(pool, new EnvelopeService(new EnvironmentKeyProvider({})), factories);
    await expect(
      unkeyed.create(ids.admin, { providerType: 'recorded', displayName: 'No encryption', apiKey: GOOD }),
    ).rejects.toEqual(new ConnectionError('ENCRYPTION_NOT_CONFIGURED'));
    await expect(connections.create(ids.admin, { providerType: 'made-up', displayName: 'x' })).rejects.toEqual(
      new ConnectionError('PROVIDER_TYPE_UNKNOWN'),
    );
    for (const baseUrl of ['http://models.example.test', 'https://user:pw@example.test', 'ftp://example.test']) {
      await expect(
        connections.create(ids.admin, { providerType: 'openai', displayName: 'x', baseUrl }),
      ).rejects.toEqual(new ConnectionError('INVALID_BASE_URL'));
    }
    const local = await connections.create(ids.admin, {
      providerType: 'openai_compatible',
      displayName: 'Self-hosted',
      baseUrl: 'http://localhost:11434/v1/',
    });
    expect(local.baseUrl).toBe('http://localhost:11434/v1');
    await connections.remove(ids.admin, local.id);
    await connections.remove(ids.admin, unsupported.id);
    await connections.remove(ids.admin, plain.id);
  });

  test('per-task routing sends a task to its connection and falls back when the primary fails', async () => {
    await connections.saveSettings(ids.admin, {
      routingMode: 'per_task',
      singleConnectionId: null,
      singleModel: null,
      budgetDailyUsd: null,
      budgetMonthlyUsd: null,
      hardStop: false,
    });
    await expect(
      connections.saveRoute(ids.admin, 'text_extraction', {
        connectionId: primary,
        model: 'model-a',
        fallbackConnectionId: primary,
        fallbackModel: null,
      }),
    ).rejects.toEqual(new ConnectionError('FALLBACK_SAME_AS_PRIMARY'));
    const settings = keep(
      await connections.saveRoute(ids.admin, 'text_extraction', {
        connectionId: primary,
        model: 'model-a',
        fallbackConnectionId: backup,
        fallbackModel: 'model-b',
      }),
    );
    expect(settings.routes).toEqual([
      {
        task: 'text_extraction',
        connectionId: primary,
        model: 'model-a',
        fallbackConnectionId: backup,
        fallbackModel: 'model-b',
      },
    ]);
    pipeline.script({ error: 'AI_REQUEST_REJECTED' }, { output: { entries: [] } });
    const usage: Parameters<typeof writeUsage>[1] = [];
    const { z } = await import('zod');
    const result = await gateway.call(
      {
        task: 'text_extraction',
        promptVersion: 'test',
        system: 's',
        input: 'i',
        schemaName: 'x',
        schema: z.object({ entries: z.array(z.unknown()) }),
        maxOutputTokens: 10,
      },
      usage,
    );
    expect(result).toMatchObject({ status: 'ok', model: 'model-b' });
    expect(usage.map((record) => [record.connectionId, record.model, record.status])).toEqual([
      [primary, 'model-a', 'failed'],
      [backup, 'model-b', 'succeeded'],
    ]);
    expect((await connections.list()).find((c) => c.id === backup)!.usedBy).toEqual(['text_extraction:fallback']);
    await connections.removeRoute(ids.admin, 'text_extraction');
  });

  test('cost is estimated from the price table and the budget hard stop blocks calls', async () => {
    await connections.savePrice(ids.admin, {
      providerType: 'recorded',
      model: 'model-a',
      inputUsdPerMillion: 3,
      outputUsdPerMillion: 15,
    });
    const client = await pool.connect();
    try {
      await writeUsage(
        client,
        [
          {
            task: 'text_extraction',
            connectionId: primary,
            providerType: 'recorded',
            model: 'model-a',
            promptVersion: 'p',
            inputTokens: 1_000_000,
            outputTokens: 100_000,
            costUsd: null,
            latencyMs: 5,
            status: 'succeeded',
            errorCode: null,
          },
        ],
        null,
      );
    } finally {
      client.release();
    }
    const cost = await pool.query<{ cost: string }>(
      "SELECT estimated_cost_usd::text AS cost FROM ai_usage_log WHERE prompt_version='p'",
    );
    expect(cost.rows[0]!.cost).toBe('4.500000');

    await connections.saveSettings(ids.admin, {
      routingMode: 'single',
      singleConnectionId: primary,
      singleModel: null,
      budgetDailyUsd: 4,
      budgetMonthlyUsd: null,
      hardStop: true,
    });
    const status = keep(await connections.status());
    expect(status.budget).toMatchObject({ daySpentUsd: 4.5, dailyLimitUsd: 4, hardStop: true, alert: 'exceeded' });
    const calls = pipeline.requests.length;
    const id = randomUUID();
    await queueProse(id, 'Sharma 2h GST filing');
    expect(await drain()).toEqual([
      expect.objectContaining({ emailId: id, status: 'held', issues: ['ai_budget_exceeded'] }),
    ]);
    expect(pipeline.requests).toHaveLength(calls);
    const usage = keep(
      await connections.usage({
        from: new Date(Date.now() - 86_400_000),
        toExclusive: new Date(Date.now() + 86_400_000),
      }),
    );
    expect(usage.find((row: Record<string, unknown>) => row.task === 'text_extraction')).toMatchObject({
      providerType: 'recorded',
      estimatedCostUsd: 4.5,
    });
    await pool.query("DELETE FROM ai_usage_log WHERE prompt_version='p'");
    await pool.query('DELETE FROM emails WHERE id=$1', [id]);
    await connections.saveSettings(ids.admin, {
      routingMode: 'single',
      singleConnectionId: primary,
      singleModel: null,
      budgetDailyUsd: null,
      budgetMonthlyUsd: null,
      hardStop: false,
    });
  });

  async function queueProse(id: string, body: string) {
    const store = new LocalObjectStore(envelope, directory);
    const object = await store.put(mimeMessage({ from: sender, body }), 'message/rfc822');
    await pool.query(
      `INSERT INTO emails(id,gmail_connection_id,gmail_message_id,employee_id,sent_at,subject,raw_object_key,
         raw_sha256,raw_size_bytes,status)
       VALUES ($1,$2,$3,$4,'2026-11-20T06:30:00Z','Timesheet',$5,$6,$7,'queued')`,
      [id, ids.gmail, `msg-${id}`, ids.employee, object.key, object.sha256, object.size],
    );
  }

  test('a rejected key pauses AI and keeps emails queued until a working key is saved', async () => {
    accepted.delete(GOOD); // the provider revokes the key
    const id = randomUUID();
    await queueProse(id, 'Sharma Traders 2h GST filing');
    expect(await drain()).toEqual([expect.objectContaining({ emailId: id, status: 'held', issues: ['ai_paused'] })]);
    const email = await pool.query('SELECT status,status_reason,processing_attempts FROM emails WHERE id=$1', [id]);
    expect(email.rows[0]).toEqual({ status: 'queued', status_reason: 'ai_paused', processing_attempts: 0 });
    const status = keep(await connections.status());
    expect(status.paused).toMatchObject({ reason: 'AI_AUTH_FAILED', until: null });
    expect(status.brokenConnections).toEqual([
      { id: primary, displayName: 'Primary', status: 'invalid', lastErrorCode: 'AI_AUTH_FAILED', usedBy: ['single'] },
    ]);
    expect(status.heldEmails).toEqual({ ai_paused: 1 });
    await expect(connections.resume(ids.admin)).rejects.toEqual(new ConnectionError('NO_WORKING_CONNECTION'));
    expect(
      (await pool.query("SELECT 1 FROM entity_audit_log WHERE entity_id=$1 AND action='key_rejected'", [primary]))
        .rowCount,
    ).toBe(1);

    // Saving a working key passes its test, resumes AI and releases the held email.
    const fixed = `sk-new-${randomBytes(12).toString('hex')}`;
    accepted.add(fixed);
    okOnce();
    keep(await connections.update(ids.admin, primary, { apiKey: fixed }));
    expect((await connections.status()).paused).toBeNull();
    pipeline.script({ output: { entries: [] } });
    expect(await drain()).toEqual([expect.objectContaining({ emailId: id })]);
    expect((await pool.query('SELECT status FROM emails WHERE id=$1', [id])).rows[0].status).not.toBe('queued');
  });

  test('deleting a connection is refused while routed, then wipes the stored key', async () => {
    await expect(connections.remove(ids.admin, primary)).rejects.toEqual(new ConnectionError('CONNECTION_IN_USE'));
    keep(await connections.remove(ids.admin, backup));
    const row = await pool.query(
      'SELECT status,deleted_at IS NOT NULL AS deleted,api_key_ciphertext,api_key_key_id,key_last4 FROM ai_connections WHERE id=$1',
      [backup],
    );
    expect(row.rows[0]).toEqual({
      status: 'deleted',
      deleted: true,
      api_key_ciphertext: null,
      api_key_key_id: null,
      key_last4: null,
    });
    // Usage history keeps the connection link and the provider snapshot.
    const usage = await pool.query('SELECT provider_type_snapshot FROM ai_usage_log WHERE connection_id=$1', [backup]);
    expect(usage.rowCount).toBeGreaterThan(0);
    expect((await connections.list()).map((c) => c.id)).not.toContain(backup);
  });
});
