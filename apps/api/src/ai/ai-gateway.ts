import { Inject, Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { DatabaseService } from '../database/database.module';
import { EnvelopeService, purposes } from '../security/envelope';
import {
  AI_PROVIDER_FACTORIES,
  AiProviderError,
  type AiErrorCode,
  type AiProvider,
  type AiProviderFactories,
  type AiTask,
} from './provider';

export const AI_GATEWAY_OPTIONS = Symbol('AI_GATEWAY_OPTIONS');
export type AiGatewayOptions = { timeoutMs: number; retries: number; backoffMs: number };
const DEFAULT_OPTIONS: AiGatewayOptions = { timeoutMs: 60_000, retries: 2, backoffMs: 1_000 };

/** One provider attempt. Written to `ai_usage_log` with the extraction run that caused it. */
export type AiUsageRecord = {
  task: AiTask;
  connectionId: string;
  providerType: string;
  model: string;
  promptVersion: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  latencyMs: number;
  status: 'succeeded' | 'failed' | 'invalid_output';
  errorCode: string | null;
};

export type AiCallSpec<T> = {
  task: AiTask;
  promptVersion: string;
  system: string;
  input: string;
  schemaName: string;
  schema: z.ZodType<T>;
  maxOutputTokens: number;
};

export type AiUnavailableCode =
  | 'AI_NOT_CONFIGURED'
  | 'AI_PROVIDER_UNSUPPORTED'
  | 'AI_CAPABILITY_MISSING'
  | 'AI_KEY_UNAVAILABLE'
  | 'AI_BUDGET_EXCEEDED'
  | 'AI_PAUSED';

export type AiCallResult<T> =
  | { status: 'ok'; data: T; providerType: string; model: string; promptVersion: string }
  | { status: 'unavailable'; code: AiUnavailableCode };

/** Every configured route failed. `retryable` says whether a later attempt may succeed. */
export class AiGatewayError extends Error {
  constructor(
    readonly code: AiErrorCode,
    readonly retryable: boolean,
  ) {
    super(code);
  }
}

type Target = { connectionId: string; model: string | null };
type Ready = { connectionId: string; model: string; provider: AiProvider };

const RETRY_CODES: ReadonlySet<AiErrorCode> = new Set([
  'AI_TIMEOUT',
  'AI_RATE_LIMITED',
  'AI_UNAVAILABLE',
  'AI_OUTPUT_INVALID',
]);

/**
 * Routes a structured AI task to the configured connection (with optional fallback), enforces the
 * capability gate, budget hard stop, timeout and bounded retries, and validates output with a
 * strict schema. The model's output is data: it never runs SQL and never supplies arithmetic.
 */
@Injectable()
export class AiGateway {
  private readonly options: AiGatewayOptions;

  constructor(
    private readonly database: DatabaseService,
    private readonly envelope: EnvelopeService,
    @Inject(AI_PROVIDER_FACTORIES) private readonly factories: AiProviderFactories,
    @Optional() @Inject(AI_GATEWAY_OPTIONS) options?: Partial<AiGatewayOptions>,
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  private get pool(): Pool {
    return this.database.pool;
  }

  async call<T>(spec: AiCallSpec<T>, usage: AiUsageRecord[]): Promise<AiCallResult<T>> {
    const resolved = await this.resolve(spec.task);
    if ('code' in resolved) return { status: 'unavailable', code: resolved.code };
    const jsonSchema = z.toJSONSchema(spec.schema) as Record<string, unknown>;
    let last: AiErrorCode = 'AI_UNAVAILABLE';
    for (const target of resolved.targets) {
      for (let attempt = 0; attempt <= this.options.retries; attempt++) {
        if (attempt > 0) await sleep(this.options.backoffMs * 2 ** (attempt - 1));
        const started = Date.now();
        const record = (fields: Partial<AiUsageRecord> & Pick<AiUsageRecord, 'status'>) =>
          usage.push({
            task: spec.task,
            connectionId: target.connectionId,
            providerType: target.provider.type,
            model: target.model,
            promptVersion: spec.promptVersion,
            inputTokens: null,
            outputTokens: null,
            costUsd: null,
            latencyMs: Date.now() - started,
            errorCode: null,
            ...fields,
          });
        try {
          const response = await this.withTimeout((signal) =>
            target.provider.complete(
              {
                task: spec.task,
                model: target.model,
                promptVersion: spec.promptVersion,
                system: spec.system,
                input: spec.input,
                schemaName: spec.schemaName,
                jsonSchema,
                maxOutputTokens: spec.maxOutputTokens,
              },
              signal,
            ),
          );
          const parsed = spec.schema.safeParse(asJson(response.output));
          const tokens = {
            model: response.model || target.model,
            inputTokens: safeCount(response.usage?.inputTokens),
            outputTokens: safeCount(response.usage?.outputTokens),
            costUsd: safeCost(response.usage?.costUsd),
          };
          if (parsed.success) {
            record({ ...tokens, status: 'succeeded' });
            return {
              status: 'ok',
              data: parsed.data,
              providerType: target.provider.type,
              model: tokens.model,
              promptVersion: spec.promptVersion,
            };
          }
          record({ ...tokens, status: 'invalid_output', errorCode: 'AI_OUTPUT_INVALID' });
          last = 'AI_OUTPUT_INVALID';
        } catch (error) {
          last = error instanceof AiProviderError ? error.code : 'AI_UNAVAILABLE';
          record({ status: 'failed', errorCode: last });
          // Auth and rejected requests will not improve on retry; try the fallback route instead.
          if (!RETRY_CODES.has(last)) break;
        }
      }
    }
    // Malformed output after retries is a property of this input, not a transient fault.
    throw new AiGatewayError(last, last !== 'AI_OUTPUT_INVALID' && RETRY_CODES.has(last));
  }

  private async withTimeout<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new AiProviderError('AI_TIMEOUT'));
      }, this.options.timeoutMs);
    });
    try {
      return await Promise.race([run(controller.signal), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async resolve(task: AiTask): Promise<{ targets: Ready[] } | { code: AiUnavailableCode }> {
    const settings = await this.pool.query<{
      routing_mode: 'single' | 'per_task';
      single_connection_id: string | null;
      single_model: string | null;
      budget_daily_usd: string | null;
      budget_monthly_usd: string | null;
      hard_stop: boolean;
      paused?: boolean;
    }>(
      `SELECT routing_mode,single_connection_id,single_model,budget_daily_usd,budget_monthly_usd,hard_stop,
         (paused_at IS NOT NULL AND (paused_until IS NULL OR paused_until > now())) AS paused
       FROM ai_settings WHERE id=true`,
    );
    const config = settings.rows[0];
    if (!config) return { code: 'AI_NOT_CONFIGURED' };
    // Paused after a rejected key or an outage: no call until an Admin fixes it or the pause ends.
    if (config.paused) return { code: 'AI_PAUSED' };
    const targets: Target[] = [];
    if (config.routing_mode === 'per_task') {
      const route = await this.pool.query<{
        connection_id: string;
        model: string;
        fallback_connection_id: string | null;
        fallback_model: string | null;
      }>('SELECT connection_id,model,fallback_connection_id,fallback_model FROM ai_task_routes WHERE task=$1', [task]);
      const row = route.rows[0];
      if (row) {
        targets.push({ connectionId: row.connection_id, model: row.model });
        if (row.fallback_connection_id) {
          targets.push({ connectionId: row.fallback_connection_id, model: row.fallback_model });
        }
      }
    } else if (config.single_connection_id) {
      targets.push({ connectionId: config.single_connection_id, model: config.single_model });
    }
    if (!targets.length) return { code: 'AI_NOT_CONFIGURED' };
    if (config.hard_stop && (config.budget_daily_usd !== null || config.budget_monthly_usd !== null)) {
      if (await this.overBudget(config.budget_daily_usd, config.budget_monthly_usd)) {
        return { code: 'AI_BUDGET_EXCEEDED' };
      }
    }
    const ready: Ready[] = [];
    let firstProblem: AiUnavailableCode = 'AI_NOT_CONFIGURED';
    const note = (code: AiUnavailableCode) => {
      if (!ready.length && firstProblem === 'AI_NOT_CONFIGURED') firstProblem = code;
    };
    for (const target of targets) {
      const connection = await this.pool.query<{
        id: string;
        provider_type: string;
        api_key_ciphertext: Buffer | null;
        api_key_key_id: string | null;
        base_url: string | null;
        default_model: string | null;
      }>(
        `SELECT id,provider_type,api_key_ciphertext,api_key_key_id,base_url,default_model FROM ai_connections
         WHERE id=$1 AND status='active' AND deleted_at IS NULL`,
        [target.connectionId],
      );
      const row = connection.rows[0];
      const model = target.model ?? row?.default_model ?? null;
      if (!row || !model) continue;
      const factory = this.factories.get(row.provider_type);
      if (!factory) {
        note('AI_PROVIDER_UNSUPPORTED');
        continue;
      }
      let apiKey: string | null = null;
      if (row.api_key_ciphertext && row.api_key_key_id) {
        try {
          apiKey = this.envelope
            .decrypt(row.api_key_ciphertext, row.api_key_key_id, purposes.aiApiKey(row.id))
            .toString('utf8');
        } catch {
          note('AI_KEY_UNAVAILABLE');
          continue;
        }
      }
      const provider = factory({ apiKey, baseUrl: row.base_url });
      if (!provider.capabilities.has('structured_output')) {
        note('AI_CAPABILITY_MISSING');
        continue;
      }
      ready.push({ connectionId: row.id, model, provider });
    }
    return ready.length ? { targets: ready } : { code: firstProblem };
  }

  private async overBudget(daily: string | null, monthly: string | null) {
    const spent = await this.pool.query<{ day: string; month: string }>(
      `WITH bounds AS (
         SELECT date_trunc('day', now() AT TIME ZONE f.timezone) AT TIME ZONE f.timezone AS day_start,
                date_trunc('month', now() AT TIME ZONE f.timezone) AT TIME ZONE f.timezone AS month_start
         FROM firm_settings f WHERE f.id=true)
       SELECT COALESCE(SUM(u.estimated_cost_usd) FILTER (WHERE u.created_at >= b.day_start),0)::text AS day,
              COALESCE(SUM(u.estimated_cost_usd),0)::text AS month
       FROM bounds b LEFT JOIN ai_usage_log u ON u.created_at >= b.month_start
       GROUP BY b.day_start`,
    );
    const row = spent.rows[0];
    if (!row) return false;
    return (
      (daily !== null && Number(row.day) >= Number(daily)) || (monthly !== null && Number(row.month) >= Number(monthly))
    );
  }
}

/**
 * Persists usage rows inside the caller's transaction, linked to the extraction run. When the
 * provider reports no cost, it is estimated from the Admin's price table for that model.
 */
export async function writeUsage(client: Pick<PoolClient, 'query'>, records: AiUsageRecord[], runId: string | null) {
  for (const record of records) {
    await client.query(
      `INSERT INTO ai_usage_log(id,task,connection_id,provider_type_snapshot,extraction_run_id,model,prompt_version,
         input_tokens,output_tokens,estimated_cost_usd,latency_ms,status,error_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,
         COALESCE($10::numeric,(SELECT round((COALESCE($8::integer,0)*p.input_usd_per_million
             + COALESCE($9::integer,0)*p.output_usd_per_million)/1000000, 6)
           FROM ai_model_prices p WHERE p.provider_type=$4 AND p.model=$6)),
         $11,$12,$13)`,
      [
        randomUUID(),
        record.task,
        record.connectionId,
        record.providerType,
        runId,
        record.model,
        record.promptVersion,
        record.inputTokens,
        record.outputTokens,
        record.costUsd,
        record.latencyMs,
        record.status,
        record.errorCode,
      ],
    );
  }
}

function asJson(output: unknown) {
  if (typeof output !== 'string') return output;
  try {
    return JSON.parse(output) as unknown;
  } catch {
    return undefined;
  }
}

function safeCount(value: number | null | undefined) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value < 2 ** 31 ? value : null;
}

function safeCost(value: number | null | undefined) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 1e6 ? value : null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
