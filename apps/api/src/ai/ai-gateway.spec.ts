import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { RecordedAi } from '../../test/fakes/recorded-ai';
import type { DatabaseService } from '../database/database.module';
import { EnvelopeService, EnvironmentKeyProvider, purposes } from '../security/envelope';
import { AiGateway, AiGatewayError, type AiCallSpec, type AiUsageRecord } from './ai-gateway';
import type { AiProviderFactory } from './provider';

const envelope = new EnvelopeService(
  new EnvironmentKeyProvider({
    ACTIVE_KEY_ID: 'k1',
    ENCRYPTION_KEYS_JSON: JSON.stringify({ k1: randomBytes(32).toString('base64') }),
  }),
);

type Connection = { id: string; provider_type: string; default_model: string | null; key?: string };
type World = {
  settings?: Record<string, unknown>;
  route?: Record<string, unknown>;
  connections: Connection[];
  spent?: { day: string; month: string };
};

/** Answers the gateway's few queries from an in-memory configuration. */
function database(world: World) {
  const query = (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM ai_settings')) return { rows: world.settings ? [world.settings] : [] };
    if (sql.includes('FROM ai_task_routes')) return { rows: world.route ? [world.route] : [] };
    if (sql.includes('WITH bounds')) return { rows: [world.spent ?? { day: '0', month: '0' }] };
    if (sql.includes('FROM ai_connections')) {
      const found = world.connections.find((connection) => connection.id === params[0]);
      if (!found) return { rows: [] };
      const sealed = found.key ? envelope.encrypt(found.key, purposes.aiApiKey(found.id)) : null;
      return {
        rows: [
          {
            id: found.id,
            provider_type: found.provider_type,
            api_key_ciphertext: sealed?.ciphertext ?? null,
            api_key_key_id: sealed?.keyId ?? null,
            base_url: null,
            default_model: found.default_model,
          },
        ],
      };
    }
    throw new Error(`unexpected query: ${sql}`);
  };
  return {
    pool: { query: (sql: string, params?: unknown[]) => Promise.resolve(query(sql, params)) },
  } as unknown as DatabaseService;
}

const single = (connectionId = 'c1') => ({
  routing_mode: 'single',
  single_connection_id: connectionId,
  single_model: 'model-a',
  budget_daily_usd: null,
  budget_monthly_usd: null,
  hard_stop: false,
});

const spec: AiCallSpec<{ total: number }> = {
  task: 'text_extraction',
  promptVersion: 'test-v1',
  system: 'system',
  input: 'input',
  schemaName: 'test',
  schema: z.object({ total: z.number() }).strict(),
  maxOutputTokens: 100,
};

function gateway(world: World, providers: Record<string, AiProviderFactory>, options = {}) {
  return new AiGateway(database(world), envelope, new Map(Object.entries(providers)), {
    timeoutMs: 1_000,
    retries: 2,
    backoffMs: 0,
    ...options,
  });
}

describe('AI gateway', () => {
  test('reports not configured when no settings or route exist', async () => {
    const usage: AiUsageRecord[] = [];
    await expect(gateway({ connections: [] }, {}).call(spec, usage)).resolves.toEqual({
      status: 'unavailable',
      code: 'AI_NOT_CONFIGURED',
    });
    expect(usage).toEqual([]);
  });

  test('a connection with no registered adapter is unsupported, not called', async () => {
    const world = { settings: single(), connections: [{ id: 'c1', provider_type: 'unknown', default_model: null }] };
    await expect(gateway(world, {}).call(spec, [])).resolves.toMatchObject({ code: 'AI_PROVIDER_UNSUPPORTED' });
  });

  test('the capability gate blocks providers without structured output', async () => {
    const world = { settings: single(), connections: [{ id: 'c1', provider_type: 'plain', default_model: null }] };
    const provider = new RecordedAi({ type: 'plain', capabilities: [] });
    await expect(gateway(world, { plain: () => provider }).call(spec, [])).resolves.toMatchObject({
      code: 'AI_CAPABILITY_MISSING',
    });
    expect(provider.requests).toEqual([]);
  });

  test('valid output is returned with model, prompt version and token usage', async () => {
    const world = {
      settings: single(),
      connections: [{ id: 'c1', provider_type: 'recorded', default_model: null, key: 'sk-test' }],
    };
    let credentials: unknown;
    const provider = new RecordedAi().script({
      output: '{"total":3}',
      inputTokens: 11,
      outputTokens: 7,
      costUsd: 0.002,
    });
    const usage: AiUsageRecord[] = [];
    const result = await gateway(world, {
      recorded: (given) => {
        credentials = given;
        return provider;
      },
    }).call(spec, usage);
    expect(result).toEqual({
      status: 'ok',
      data: { total: 3 },
      providerType: 'recorded',
      model: 'model-a',
      promptVersion: 'test-v1',
    });
    expect(credentials).toEqual({ apiKey: 'sk-test', baseUrl: null });
    expect(provider.requests[0]).toMatchObject({
      model: 'model-a',
      jsonSchema: expect.objectContaining({ type: 'object' }),
    });
    expect(usage).toEqual([
      expect.objectContaining({
        connectionId: 'c1',
        status: 'succeeded',
        inputTokens: 11,
        outputTokens: 7,
        costUsd: 0.002,
      }),
    ]);
  });

  test('malformed output is retried, then fails permanently with every attempt logged', async () => {
    const world = { settings: single(), connections: [{ id: 'c1', provider_type: 'recorded', default_model: null }] };
    const provider = new RecordedAi().script(
      { output: 'not json' },
      { output: { total: 'three' } },
      { output: { total: 3, sql: 'DROP TABLE x' } },
    );
    const usage: AiUsageRecord[] = [];
    const error = await gateway(world, { recorded: () => provider })
      .call(spec, usage)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AiGatewayError);
    expect(error).toMatchObject({ code: 'AI_OUTPUT_INVALID', retryable: false });
    expect(usage.map((record) => record.status)).toEqual(['invalid_output', 'invalid_output', 'invalid_output']);
  });

  test('a provider timeout is retryable and each attempt is logged', async () => {
    const world = { settings: single(), connections: [{ id: 'c1', provider_type: 'recorded', default_model: null }] };
    const provider = new RecordedAi().script({ hang: true }, { hang: true });
    const usage: AiUsageRecord[] = [];
    const error = await gateway(world, { recorded: () => provider }, { timeoutMs: 20, retries: 1 })
      .call(spec, usage)
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'AI_TIMEOUT', retryable: true });
    expect(usage.map((record) => record.errorCode)).toEqual(['AI_TIMEOUT', 'AI_TIMEOUT']);
  });

  test('a transient failure recovers on retry', async () => {
    const world = { settings: single(), connections: [{ id: 'c1', provider_type: 'recorded', default_model: null }] };
    const provider = new RecordedAi().script({ error: 'AI_RATE_LIMITED' }, { output: { total: 1 } });
    const usage: AiUsageRecord[] = [];
    await expect(gateway(world, { recorded: () => provider }).call(spec, usage)).resolves.toMatchObject({
      status: 'ok',
    });
    expect(usage.map((record) => record.status)).toEqual(['failed', 'succeeded']);
  });

  test('an auth failure is not retried and the per-task fallback route is used', async () => {
    const world = {
      settings: { ...single(), routing_mode: 'per_task', single_connection_id: null },
      route: { connection_id: 'c1', model: 'primary', fallback_connection_id: 'c2', fallback_model: null },
      connections: [
        { id: 'c1', provider_type: 'first', default_model: null },
        { id: 'c2', provider_type: 'second', default_model: 'backup' },
      ],
    };
    const first = new RecordedAi({ type: 'first' }).script({ error: 'AI_AUTH_FAILED' });
    const second = new RecordedAi({ type: 'second' }).script({ output: { total: 2 } });
    const usage: AiUsageRecord[] = [];
    const result = await gateway(world, { first: () => first, second: () => second }).call(spec, usage);
    expect(result).toMatchObject({ status: 'ok', providerType: 'second', model: 'backup' });
    expect(first.requests).toHaveLength(1);
    expect(usage.map((record) => [record.connectionId, record.status])).toEqual([
      ['c1', 'failed'],
      ['c2', 'succeeded'],
    ]);
  });

  test('the budget hard stop blocks calls once the daily budget is spent', async () => {
    const world = {
      settings: { ...single(), budget_daily_usd: '1.0000', hard_stop: true },
      connections: [{ id: 'c1', provider_type: 'recorded', default_model: null }],
      spent: { day: '1.000000', month: '1.000000' },
    };
    const provider = new RecordedAi().script({ output: { total: 1 } });
    await expect(gateway(world, { recorded: () => provider }).call(spec, [])).resolves.toMatchObject({
      code: 'AI_BUDGET_EXCEEDED',
    });
    expect(provider.requests).toEqual([]);
  });
});
