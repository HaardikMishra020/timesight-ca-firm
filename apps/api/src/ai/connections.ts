import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { EnvelopeError, EnvelopeService, purposes } from '../security/envelope';
import { withTransaction } from '../review/review-actions';
import { writeUsage, type AiUsageRecord } from './ai-gateway';
import { resumeAi } from './pause';
import {
  AiProviderError,
  ROUTABLE_TASKS,
  type AiCapability,
  type AiErrorCode,
  type AiProviderFactories,
  type RoutableTask,
} from './provider';

/** Provider types an Admin may configure. A type works only once its adapter is registered. */
export const PROVIDER_TYPES = [
  'openai',
  'anthropic',
  'gemini',
  'azure_openai',
  'mistral',
  'groq',
  'ollama',
  'openai_compatible',
] as const;
export type ProviderType = (typeof PROVIDER_TYPES)[number];

/** What each routable task needs from a model (PRD B-5). */
export const TASK_REQUIREMENTS: Record<RoutableTask, AiCapability[]> = {
  text_extraction: ['structured_output'],
  layout_mapping: ['structured_output'],
  client_matching: ['structured_output'],
  category_classification: ['structured_output'],
  qa_planning: ['structured_output'],
  qa_answer: ['structured_output'],
  summary: ['structured_output'],
};

export type ConnectionErrorCode =
  | 'NOT_FOUND'
  | 'ENCRYPTION_NOT_CONFIGURED'
  | 'PROVIDER_TYPE_UNKNOWN'
  | 'INVALID_BASE_URL'
  | 'CONNECTION_IN_USE'
  | 'CONNECTION_NOT_READY'
  | 'CAPABILITY_MISSING'
  | 'FALLBACK_SAME_AS_PRIMARY'
  | 'MODEL_REQUIRED'
  | 'NO_WORKING_CONNECTION';

export class ConnectionError extends Error {
  constructor(readonly code: ConnectionErrorCode) {
    super(code);
  }
}

export type TestResult = {
  status: 'passed' | 'failed';
  errorCode: AiErrorCode | 'AI_PROVIDER_UNSUPPORTED' | 'AI_KEY_UNAVAILABLE' | 'MODEL_REQUIRED' | null;
  capabilities: AiCapability[];
};

type Row = {
  id: string;
  provider_type: string;
  display_name: string;
  key_last4: string | null;
  base_url: string | null;
  default_model: string | null;
  status: string;
  last_tested_at: Date | null;
  last_test_status: string | null;
  last_error_code: string | null;
  capabilities: string[];
  created_at: Date;
};

const COLUMNS = `id,provider_type,display_name,key_last4,base_url,default_model,status,last_tested_at,
  last_test_status,last_error_code,capabilities,created_at`;

/** The only shape that leaves the server: last four characters of the key at most, never the key. */
function view(row: Row, usedBy: string[] = []) {
  return {
    id: row.id,
    providerType: row.provider_type,
    displayName: row.display_name,
    keyLast4: row.key_last4,
    baseUrl: row.base_url,
    defaultModel: row.default_model,
    status: row.status,
    lastTestedAt: row.last_tested_at,
    lastTestStatus: row.last_test_status,
    lastErrorCode: row.last_error_code,
    capabilities: row.capabilities,
    usedBy,
  };
}

/** Self-hosted endpoints may use http on this machine only; anything remote must be https. */
export function validBaseUrl(value: string | null | undefined) {
  if (value === null || value === undefined || value === '') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConnectionError('INVALID_BASE_URL');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash) throw new ConnectionError('INVALID_BASE_URL');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new ConnectionError('INVALID_BASE_URL');
  return url.toString().replace(/\/$/, '');
}

async function audit(
  db: Pick<PoolClient, 'query'>,
  adminUserId: string,
  entityType: string,
  entityId: string,
  action: string,
  before: unknown,
  after: unknown,
) {
  await db.query(
    `INSERT INTO entity_audit_log(id,entity_type,entity_id,action,actor_type,changed_by_id,before_json,after_json)
     VALUES ($1,$2,$3,$4,'user',$5,$6,$7)`,
    [
      randomUUID(),
      entityType,
      entityId,
      action,
      adminUserId,
      before === null ? null : JSON.stringify(before),
      after === null ? null : JSON.stringify(after),
    ],
  );
}

/** Configuration audit: names, URLs, models, statuses and codes; never the key or its digits. */
const auditable = (row: Row | undefined) =>
  row && {
    providerType: row.provider_type,
    displayName: row.display_name,
    baseUrl: row.base_url,
    defaultModel: row.default_model,
    status: row.status,
    hasKey: row.key_last4 !== null,
  };

/**
 * BYOK connection management (PRD 6.8). Keys are envelope-encrypted under a purpose bound to the
 * connection ID, shown back only as the last four characters, and decrypted only to make a call.
 */
export class AiConnections {
  constructor(
    private readonly pool: Pool,
    private readonly envelope: EnvelopeService,
    private readonly factories: AiProviderFactories,
    private readonly testTimeoutMs = 20_000,
  ) {}

  async list() {
    const rows = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM ai_connections WHERE deleted_at IS NULL ORDER BY created_at,id`,
    );
    const usage = await this.usedBy();
    return rows.rows.map((row) => view(row, usage.get(row.id) ?? []));
  }

  /** Where each connection is routed: `single`, a task name, or `<task>:fallback`. */
  private async usedBy(db: Pick<PoolClient, 'query'> = this.pool) {
    const result = await db.query<{ connection_id: string; use: string }>(
      `SELECT single_connection_id AS connection_id,'single' AS use FROM ai_settings
         WHERE id=true AND routing_mode='single' AND single_connection_id IS NOT NULL
       UNION ALL SELECT connection_id,task FROM ai_task_routes
       UNION ALL SELECT fallback_connection_id,task||':fallback' FROM ai_task_routes WHERE fallback_connection_id IS NOT NULL`,
    );
    const map = new Map<string, string[]>();
    for (const row of result.rows) map.set(row.connection_id, [...(map.get(row.connection_id) ?? []), row.use]);
    return map;
  }

  /** Saves a connection, then tests it; it is routable only once a test has passed. */
  async create(
    adminUserId: string,
    input: { providerType: string; displayName: string; apiKey?: string; baseUrl?: string; defaultModel?: string },
  ) {
    if (
      !(PROVIDER_TYPES as readonly string[]).includes(input.providerType) &&
      !this.factories.has(input.providerType)
    ) {
      throw new ConnectionError('PROVIDER_TYPE_UNKNOWN');
    }
    const baseUrl = validBaseUrl(input.baseUrl);
    const id = randomUUID();
    const sealed = input.apiKey ? this.seal(input.apiKey, id) : null;
    await withTransaction(this.pool, async (client) => {
      await client.query(
        `INSERT INTO ai_connections(id,provider_type,display_name,api_key_ciphertext,api_key_key_id,key_last4,
           base_url,default_model,status,created_by_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'invalid',$9)`,
        [
          id,
          input.providerType,
          input.displayName,
          sealed?.ciphertext ?? null,
          sealed?.keyId ?? null,
          input.apiKey ? input.apiKey.slice(-4) : null,
          baseUrl,
          input.defaultModel ?? null,
          adminUserId,
        ],
      );
      const created = await client.query<Row>(`SELECT ${COLUMNS} FROM ai_connections WHERE id=$1`, [id]);
      await audit(client, adminUserId, 'ai_connection', id, 'create', null, auditable(created.rows[0]));
    });
    return this.test(adminUserId, id);
  }

  /** Renames, re-points or replaces the key. Any change that affects calls is tested again. */
  async update(
    adminUserId: string,
    id: string,
    patch: {
      displayName?: string;
      apiKey?: string;
      baseUrl?: string | null;
      defaultModel?: string | null;
      paused?: boolean;
    },
  ) {
    const retest = await withTransaction(this.pool, async (client) => {
      const before = await this.locked(client, id);
      const baseUrl = patch.baseUrl === undefined ? before.base_url : validBaseUrl(patch.baseUrl);
      const sealed = patch.apiKey ? this.seal(patch.apiKey, id) : null;
      const status = patch.paused === true ? 'paused' : patch.paused === false ? 'invalid' : before.status;
      await client.query(
        `UPDATE ai_connections SET display_name=COALESCE($2,display_name),
           api_key_ciphertext=COALESCE($3,api_key_ciphertext),api_key_key_id=COALESCE($4,api_key_key_id),
           key_last4=COALESCE($5,key_last4),base_url=$6,default_model=CASE WHEN $7 THEN $8 ELSE default_model END,
           status=$9,updated_at=now() WHERE id=$1`,
        [
          id,
          patch.displayName ?? null,
          sealed?.ciphertext ?? null,
          sealed?.keyId ?? null,
          patch.apiKey ? patch.apiKey.slice(-4) : null,
          baseUrl,
          patch.defaultModel !== undefined,
          patch.defaultModel ?? null,
          status,
        ],
      );
      const after = await client.query<Row>(`SELECT ${COLUMNS} FROM ai_connections WHERE id=$1`, [id]);
      const changes = { ...auditable(after.rows[0]), keyReplaced: Boolean(patch.apiKey) };
      await audit(client, adminUserId, 'ai_connection', id, 'update', auditable(before), changes);
      return (
        patch.paused !== true &&
        (Boolean(patch.apiKey) ||
          patch.baseUrl !== undefined ||
          patch.defaultModel !== undefined ||
          patch.paused === false)
      );
    });
    if (retest) return this.test(adminUserId, id);
    return this.get(id);
  }

  /** Encrypts a key; without a configured data key nothing is stored and the Admin is told why. */
  private seal(apiKey: string, id: string) {
    try {
      return this.envelope.encrypt(apiKey, purposes.aiApiKey(id));
    } catch (error) {
      if (error instanceof EnvelopeError) throw new ConnectionError('ENCRYPTION_NOT_CONFIGURED');
      throw error;
    }
  }

  async get(id: string) {
    const row = await this.pool.query<Row>(`SELECT ${COLUMNS} FROM ai_connections WHERE id=$1 AND deleted_at IS NULL`, [
      id,
    ]);
    if (!row.rows[0]) throw new ConnectionError('NOT_FOUND');
    return { ...view(row.rows[0], (await this.usedBy()).get(id) ?? []), test: null as TestResult | null };
  }

  private async locked(client: PoolClient, id: string) {
    const row = await client.query<Row>(
      `SELECT ${COLUMNS} FROM ai_connections WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`,
      [id],
    );
    if (!row.rows[0]) throw new ConnectionError('NOT_FOUND');
    return row.rows[0];
  }

  /**
   * Test connection (PRD B-4): one minimal structured call with the stored key. Passing makes
   * the connection routable and, if AI work was paused, resumes it; failing marks it invalid.
   * The call is logged in usage like any other, so its cost counts against the budget.
   */
  async test(adminUserId: string, id: string) {
    const row = await this.pool.query<Row & { api_key_ciphertext: Buffer | null; api_key_key_id: string | null }>(
      `SELECT ${COLUMNS},api_key_ciphertext,api_key_key_id FROM ai_connections WHERE id=$1 AND deleted_at IS NULL`,
      [id],
    );
    const connection = row.rows[0];
    if (!connection) throw new ConnectionError('NOT_FOUND');
    if (connection.status === 'paused') throw new ConnectionError('CONNECTION_NOT_READY');
    const usage: AiUsageRecord[] = [];
    const result = await this.probe(connection, usage);
    await withTransaction(this.pool, async (client) => {
      await client.query(
        `UPDATE ai_connections SET status=$2,last_tested_at=now(),last_test_status=$3,last_error_code=$4,
           capabilities=$5,updated_at=now() WHERE id=$1`,
        [id, result.status === 'passed' ? 'active' : 'invalid', result.status, result.errorCode, result.capabilities],
      );
      await writeUsage(client, usage, null);
      await audit(client, adminUserId, 'ai_connection', id, 'test', null, {
        status: result.status,
        errorCode: result.errorCode,
        capabilities: result.capabilities,
      });
      if (result.status === 'passed' && (await this.usedBy(client)).has(id)) await resumeAi(client);
    });
    return { ...(await this.get(id)), test: result };
  }

  private async probe(
    connection: Row & { api_key_ciphertext: Buffer | null; api_key_key_id: string | null },
    usage: AiUsageRecord[],
  ): Promise<TestResult> {
    const factory = this.factories.get(connection.provider_type);
    if (!factory) return { status: 'failed', errorCode: 'AI_PROVIDER_UNSUPPORTED', capabilities: [] };
    const model = connection.default_model;
    if (!model) return { status: 'failed', errorCode: 'MODEL_REQUIRED', capabilities: [] };
    let apiKey: string | null = null;
    if (connection.api_key_ciphertext && connection.api_key_key_id) {
      try {
        apiKey = this.envelope
          .decrypt(connection.api_key_ciphertext, connection.api_key_key_id, purposes.aiApiKey(connection.id))
          .toString('utf8');
      } catch {
        return { status: 'failed', errorCode: 'AI_KEY_UNAVAILABLE', capabilities: [] };
      }
    }
    const provider = factory({ apiKey, baseUrl: connection.base_url });
    const capabilities = [...provider.capabilities];
    const controller = new AbortController();
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const record = (fields: Partial<AiUsageRecord> & Pick<AiUsageRecord, 'status'>) =>
      usage.push({
        task: 'connection_test',
        connectionId: connection.id,
        providerType: provider.type,
        model,
        promptVersion: 'connection-test-v1',
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
        latencyMs: Date.now() - started,
        errorCode: null,
        ...fields,
      });
    try {
      const response = await Promise.race([
        provider.complete(
          {
            task: 'connection_test',
            model,
            promptVersion: 'connection-test-v1',
            system: 'Connection test. Reply with the JSON object {"ok": true} and nothing else.',
            input: 'ping',
            schemaName: 'connection_test',
            jsonSchema: {
              type: 'object',
              properties: { ok: { type: 'boolean' } },
              required: ['ok'],
              additionalProperties: false,
            },
            maxOutputTokens: 20,
          },
          controller.signal,
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new AiProviderError('AI_TIMEOUT'));
          }, this.testTimeoutMs);
        }),
      ]);
      const output = typeof response.output === 'string' ? safeJson(response.output) : response.output;
      const ok = Boolean(output && typeof output === 'object' && (output as { ok?: unknown }).ok === true);
      record({
        status: ok ? 'succeeded' : 'invalid_output',
        errorCode: ok ? null : 'AI_OUTPUT_INVALID',
        model: response.model || model,
        inputTokens: response.usage?.inputTokens ?? null,
        outputTokens: response.usage?.outputTokens ?? null,
        costUsd: response.usage?.costUsd ?? null,
      });
      if (!ok) return { status: 'failed', errorCode: 'AI_OUTPUT_INVALID', capabilities };
      if (!capabilities.includes('structured_output')) {
        return { status: 'failed', errorCode: 'AI_REQUEST_REJECTED', capabilities };
      }
      return { status: 'passed', errorCode: null, capabilities };
    } catch (error) {
      const code = error instanceof AiProviderError ? error.code : 'AI_UNAVAILABLE';
      record({ status: 'failed', errorCode: code });
      return { status: 'failed', errorCode: code, capabilities };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Soft delete: the row stays for usage history, the ciphertext and key digits are wiped. */
  async remove(adminUserId: string, id: string) {
    return withTransaction(this.pool, async (client) => {
      await client.query('SELECT 1 FROM ai_settings WHERE id=true FOR UPDATE');
      const before = await this.locked(client, id);
      const used = (await this.usedBy(client)).get(id);
      if (used?.length) throw new ConnectionError('CONNECTION_IN_USE');
      await client.query(
        `UPDATE ai_connections SET status='deleted',deleted_at=now(),api_key_ciphertext=NULL,api_key_key_id=NULL,
           key_last4=NULL,updated_at=now() WHERE id=$1`,
        [id],
      );
      await client.query('UPDATE ai_settings SET single_connection_id=NULL WHERE id=true AND single_connection_id=$1', [
        id,
      ]);
      await audit(client, adminUserId, 'ai_connection', id, 'delete', auditable(before), { status: 'deleted' });
      return { id, deleted: true };
    });
  }

  /** A connection may serve a task only if its last test passed and it has what the task needs. */
  private async eligible(client: PoolClient, id: string, tasks: readonly RoutableTask[]) {
    const row = await client.query<Row>(
      `SELECT ${COLUMNS} FROM ai_connections WHERE id=$1 AND deleted_at IS NULL FOR SHARE`,
      [id],
    );
    const connection = row.rows[0];
    if (!connection) throw new ConnectionError('NOT_FOUND');
    if (connection.status !== 'active' || connection.last_test_status !== 'passed') {
      throw new ConnectionError('CONNECTION_NOT_READY');
    }
    for (const task of tasks) {
      if (!TASK_REQUIREMENTS[task].every((need) => connection.capabilities.includes(need))) {
        throw new ConnectionError('CAPABILITY_MISSING');
      }
    }
    return connection;
  }

  async settings() {
    const result = await this.pool.query(
      `SELECT routing_mode AS "routingMode",single_connection_id AS "singleConnectionId",single_model AS "singleModel",
         budget_daily_usd::float8 AS "budgetDailyUsd",budget_monthly_usd::float8 AS "budgetMonthlyUsd",hard_stop AS "hardStop"
       FROM ai_settings WHERE id=true`,
    );
    const routes = await this.pool.query(
      `SELECT task,connection_id AS "connectionId",model,fallback_connection_id AS "fallbackConnectionId",
         fallback_model AS "fallbackModel" FROM ai_task_routes ORDER BY task`,
    );
    return {
      ...(result.rows[0] ?? {
        routingMode: 'single',
        singleConnectionId: null,
        singleModel: null,
        budgetDailyUsd: null,
        budgetMonthlyUsd: null,
        hardStop: false,
      }),
      routes: routes.rows,
      tasks: ROUTABLE_TASKS,
    };
  }

  async saveSettings(
    adminUserId: string,
    input: {
      routingMode: 'single' | 'per_task';
      singleConnectionId: string | null;
      singleModel: string | null;
      budgetDailyUsd: number | null;
      budgetMonthlyUsd: number | null;
      hardStop: boolean;
    },
  ) {
    await withTransaction(this.pool, async (client) => {
      const before = await client.query('SELECT * FROM ai_settings WHERE id=true FOR UPDATE');
      if (input.routingMode === 'single' && input.singleConnectionId) {
        const connection = await this.eligible(client, input.singleConnectionId, ROUTABLE_TASKS);
        if (!input.singleModel && !connection.default_model) throw new ConnectionError('MODEL_REQUIRED');
      }
      await client.query(
        `INSERT INTO ai_settings(id,routing_mode,single_connection_id,single_model,budget_daily_usd,budget_monthly_usd,hard_stop)
         VALUES (true,$1,$2,$3,$4,$5,$6)
         ON CONFLICT(id) DO UPDATE SET routing_mode=$1,single_connection_id=$2,single_model=$3,budget_daily_usd=$4,
           budget_monthly_usd=$5,hard_stop=$6,updated_at=now()`,
        [
          input.routingMode,
          input.singleConnectionId,
          input.singleModel,
          input.budgetDailyUsd,
          input.budgetMonthlyUsd,
          input.hardStop,
        ],
      );
      const row = before.rows[0] as Record<string, unknown> | undefined;
      await audit(
        client,
        adminUserId,
        'ai_settings',
        '00000000-0000-0000-0000-000000000002',
        'update',
        row
          ? {
              routingMode: row.routing_mode,
              singleConnectionId: row.single_connection_id,
              singleModel: row.single_model,
              budgetDailyUsd: row.budget_daily_usd,
              budgetMonthlyUsd: row.budget_monthly_usd,
              hardStop: row.hard_stop,
            }
          : null,
        input,
      );
    });
    return this.settings();
  }

  async saveRoute(
    adminUserId: string,
    task: RoutableTask,
    input: { connectionId: string; model: string; fallbackConnectionId: string | null; fallbackModel: string | null },
  ) {
    if (input.fallbackConnectionId && input.fallbackConnectionId === input.connectionId) {
      if (!input.fallbackModel || input.fallbackModel === input.model) {
        throw new ConnectionError('FALLBACK_SAME_AS_PRIMARY');
      }
    }
    await withTransaction(this.pool, async (client) => {
      await this.eligible(client, input.connectionId, [task]);
      if (input.fallbackConnectionId) {
        const fallback = await this.eligible(client, input.fallbackConnectionId, [task]);
        if (!input.fallbackModel && !fallback.default_model) throw new ConnectionError('MODEL_REQUIRED');
      }
      const before = await client.query('SELECT * FROM ai_task_routes WHERE task=$1 FOR UPDATE', [task]);
      await client.query(
        `INSERT INTO ai_task_routes(id,task,connection_id,model,fallback_connection_id,fallback_model)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT(task) DO UPDATE SET connection_id=$3,model=$4,fallback_connection_id=$5,fallback_model=$6,updated_at=now()`,
        [randomUUID(), task, input.connectionId, input.model, input.fallbackConnectionId, input.fallbackModel],
      );
      const row = before.rows[0] as Record<string, unknown> | undefined;
      await audit(
        client,
        adminUserId,
        'ai_task_route',
        (row?.id as string | undefined) ??
          (await client.query<{ id: string }>('SELECT id FROM ai_task_routes WHERE task=$1', [task])).rows[0]!.id,
        'update',
        row
          ? {
              connectionId: row.connection_id,
              model: row.model,
              fallbackConnectionId: row.fallback_connection_id,
              fallbackModel: row.fallback_model,
            }
          : null,
        { task, ...input },
      );
    });
    return this.settings();
  }

  async removeRoute(adminUserId: string, task: RoutableTask) {
    await withTransaction(this.pool, async (client) => {
      const removed = await client.query<{ id: string }>('DELETE FROM ai_task_routes WHERE task=$1 RETURNING id', [
        task,
      ]);
      if (!removed.rows[0]) throw new ConnectionError('NOT_FOUND');
      await audit(client, adminUserId, 'ai_task_route', removed.rows[0].id, 'delete', { task }, null);
    });
    return this.settings();
  }

  async prices() {
    const result = await this.pool.query(
      `SELECT provider_type AS "providerType",model,input_usd_per_million::float8 AS "inputUsdPerMillion",
         output_usd_per_million::float8 AS "outputUsdPerMillion",updated_at AS "updatedAt"
       FROM ai_model_prices ORDER BY provider_type,model`,
    );
    return result.rows;
  }

  async savePrice(
    adminUserId: string,
    input: { providerType: string; model: string; inputUsdPerMillion: number; outputUsdPerMillion: number },
  ) {
    await withTransaction(this.pool, async (client) => {
      await client.query(
        `INSERT INTO ai_model_prices(provider_type,model,input_usd_per_million,output_usd_per_million,updated_by_id)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT(provider_type,model) DO UPDATE SET input_usd_per_million=$3,output_usd_per_million=$4,
           updated_by_id=$5,updated_at=now()`,
        [input.providerType, input.model, input.inputUsdPerMillion, input.outputUsdPerMillion, adminUserId],
      );
      await audit(client, adminUserId, 'ai_model_price', randomUUID(), 'upsert', null, input);
    });
    return this.prices();
  }

  async removePrice(adminUserId: string, providerType: string, model: string) {
    await withTransaction(this.pool, async (client) => {
      const removed = await client.query('DELETE FROM ai_model_prices WHERE provider_type=$1 AND model=$2', [
        providerType,
        model,
      ]);
      if (!removed.rowCount) throw new ConnectionError('NOT_FOUND');
      await audit(client, adminUserId, 'ai_model_price', randomUUID(), 'delete', { providerType, model }, null);
    });
    return this.prices();
  }

  /** Usage page (PRD B-6): calls, outcomes, tokens and estimated cost per task, provider and model. */
  async usage(range: { from: Date; toExclusive: Date }) {
    const result = await this.pool.query(
      `SELECT u.task,u.provider_type_snapshot AS "providerType",u.model,c.display_name AS "connectionName",
         count(*)::int AS calls,count(*) FILTER (WHERE u.status='succeeded')::int AS succeeded,
         count(*) FILTER (WHERE u.status<>'succeeded')::int AS failed,
         COALESCE(sum(u.input_tokens),0)::bigint::text AS "inputTokens",
         COALESCE(sum(u.output_tokens),0)::bigint::text AS "outputTokens",
         COALESCE(sum(u.estimated_cost_usd),0)::float8 AS "estimatedCostUsd",
         count(*) FILTER (WHERE u.estimated_cost_usd IS NULL)::int AS "unpricedCalls",
         round(avg(u.latency_ms))::int AS "avgLatencyMs"
       FROM ai_usage_log u LEFT JOIN ai_connections c ON c.id=u.connection_id
       WHERE u.created_at >= $1 AND u.created_at < $2
       GROUP BY u.task,u.provider_type_snapshot,u.model,c.display_name
       ORDER BY "estimatedCostUsd" DESC,calls DESC`,
      [range.from, range.toExclusive],
    );
    return result.rows.map((row: Record<string, unknown>) => ({
      ...row,
      inputTokens: Number(row.inputTokens),
      outputTokens: Number(row.outputTokens),
    }));
  }

  /**
   * Banner state (PRD B-8, B-7): whether AI work is paused and why, budget spend against limits
   * in the firm's day and month, connections in routing that are not working, and how many
   * emails are waiting because of it.
   */
  async status() {
    const settings = await this.pool.query<{
      paused_at: Date | null;
      paused_until: Date | null;
      paused_reason: string | null;
      active: boolean;
      budget_daily_usd: string | null;
      budget_monthly_usd: string | null;
      hard_stop: boolean;
    }>(
      `SELECT paused_at,paused_until,paused_reason,
         (paused_at IS NOT NULL AND (paused_until IS NULL OR paused_until > now())) AS active,
         budget_daily_usd,budget_monthly_usd,hard_stop FROM ai_settings WHERE id=true`,
    );
    const spend = await this.pool.query<{ day: string; month: string }>(
      `WITH bounds AS (
         SELECT date_trunc('day', now() AT TIME ZONE f.timezone) AT TIME ZONE f.timezone AS day_start,
                date_trunc('month', now() AT TIME ZONE f.timezone) AT TIME ZONE f.timezone AS month_start
         FROM firm_settings f WHERE f.id=true)
       SELECT COALESCE(SUM(u.estimated_cost_usd) FILTER (WHERE u.created_at >= b.day_start),0)::text AS day,
              COALESCE(SUM(u.estimated_cost_usd),0)::text AS month
       FROM bounds b LEFT JOIN ai_usage_log u ON u.created_at >= b.month_start GROUP BY b.day_start`,
    );
    const held = await this.pool.query<{ reason: string; count: number }>(
      `SELECT status_reason AS reason,count(*)::int AS count FROM emails
       WHERE status='queued' AND status_reason IN ('ai_paused','ai_budget_exceeded') GROUP BY status_reason`,
    );
    const used = await this.usedBy();
    const broken = used.size
      ? await this.pool.query<{ id: string; display_name: string; status: string; last_error_code: string | null }>(
          `SELECT id,display_name,status,last_error_code FROM ai_connections
           WHERE id = ANY($1::uuid[]) AND status<>'active'`,
          [[...used.keys()]],
        )
      : { rows: [] };
    const config = settings.rows[0];
    const day = Number(spend.rows[0]?.day ?? 0);
    const month = Number(spend.rows[0]?.month ?? 0);
    const daily = config?.budget_daily_usd === null || !config ? null : Number(config.budget_daily_usd);
    const monthly = config?.budget_monthly_usd === null || !config ? null : Number(config.budget_monthly_usd);
    const ratio = Math.max(daily ? day / daily : 0, monthly ? month / monthly : 0);
    return {
      configured: used.size > 0,
      paused: config?.active
        ? { since: config.paused_at, until: config.paused_until, reason: config.paused_reason }
        : null,
      budget: {
        daySpentUsd: day,
        monthSpentUsd: month,
        dailyLimitUsd: daily,
        monthlyLimitUsd: monthly,
        hardStop: config?.hard_stop ?? false,
        alert: ratio >= 1 ? 'exceeded' : ratio >= 0.8 ? 'near' : 'none',
      },
      brokenConnections: broken.rows.map((row) => ({
        id: row.id,
        displayName: row.display_name,
        status: row.status,
        lastErrorCode: row.last_error_code,
        usedBy: used.get(row.id) ?? [],
      })),
      heldEmails: Object.fromEntries(held.rows.map((row) => [row.reason, row.count])),
    };
  }

  /** Admin resume. Refused while nothing in routing works, so held emails are not failed instead. */
  async resume(adminUserId: string) {
    return withTransaction(this.pool, async (client) => {
      const used = await this.usedBy(client);
      const working = used.size
        ? await client.query("SELECT 1 FROM ai_connections WHERE id = ANY($1::uuid[]) AND status='active'", [
            [...used.keys()],
          ])
        : { rowCount: 0 };
      if (!working.rowCount) throw new ConnectionError('NO_WORKING_CONNECTION');
      const released = await resumeAi(client);
      await audit(client, adminUserId, 'ai_settings', '00000000-0000-0000-0000-000000000002', 'resume', null, {
        released,
      });
      return { resumed: true, released };
    });
  }
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}
