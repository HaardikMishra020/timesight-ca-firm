/**
 * Provider-neutral AI seam. A provider adapter turns one structured request into one JSON value;
 * everything else (routing, timeouts, retries, validation, usage logging) lives in the gateway so
 * every adapter gets the same guarantees. No adapter may execute SQL or tools on the model's behalf.
 */
export type AiTask = RoutableTask | 'connection_test';
/** Tasks an Admin can route to a connection, and what each needs from the model (PRD B-5). */
export const ROUTABLE_TASKS = [
  'text_extraction',
  'layout_mapping',
  'client_matching',
  'category_classification',
  'qa_planning',
  'qa_answer',
  'summary',
] as const;
export type RoutableTask = (typeof ROUTABLE_TASKS)[number];
export type AiCapability = 'structured_output';

export type AiRequest = {
  task: AiTask;
  model: string;
  promptVersion: string;
  /** Fixed instructions. Untrusted content never goes here. */
  system: string;
  /** Untrusted content (email text, sheet cells), already wrapped and delimited by the prompt. */
  input: string;
  schemaName: string;
  /** JSON Schema the provider should constrain output to; the gateway still validates with zod. */
  jsonSchema: Record<string, unknown>;
  maxOutputTokens: number;
};

export type AiResponse = {
  /** Parsed JSON, or the raw text when the provider could not parse it (the gateway rejects it). */
  output: unknown;
  model: string;
  usage: { inputTokens: number | null; outputTokens: number | null; costUsd?: number | null };
};

export interface AiProvider {
  readonly type: string;
  readonly capabilities: ReadonlySet<AiCapability>;
  complete(request: AiRequest, signal: AbortSignal): Promise<AiResponse>;
}

/** Built from an `ai_connections` row. The key is decrypted only for the call and never logged. */
export type AiConnectionCredentials = { apiKey: string | null; baseUrl: string | null };
export type AiProviderFactory = (credentials: AiConnectionCredentials) => AiProvider;

/** Registry of adapters by `ai_connections.provider_type`. Empty until a provider is approved. */
export const AI_PROVIDER_FACTORIES = Symbol('AI_PROVIDER_FACTORIES');
export type AiProviderFactories = ReadonlyMap<string, AiProviderFactory>;

export type AiErrorCode =
  'AI_TIMEOUT' | 'AI_RATE_LIMITED' | 'AI_UNAVAILABLE' | 'AI_AUTH_FAILED' | 'AI_REQUEST_REJECTED' | 'AI_OUTPUT_INVALID';

const RETRYABLE: ReadonlySet<AiErrorCode> = new Set(['AI_TIMEOUT', 'AI_RATE_LIMITED', 'AI_UNAVAILABLE']);

/** Adapters throw this with a stable code; messages never carry prompts, keys or output. */
export class AiProviderError extends Error {
  constructor(readonly code: AiErrorCode) {
    super(code);
  }
  get retryable() {
    return RETRYABLE.has(this.code);
  }
}
