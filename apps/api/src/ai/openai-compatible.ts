import {
  AiProviderError,
  type AiCapability,
  type AiConnectionCredentials,
  type AiErrorCode,
  type AiProvider,
  type AiProviderFactory,
  type AiRequest,
  type AiResponse,
} from './provider';

export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
/** Ollama's OpenAI-compatible endpoint on this machine. Data never leaves the server. */
export const OLLAMA_BASE_URL = 'http://localhost:11434/v1';

type Options = {
  type: string;
  /** Used when the connection has no base URL; without either the adapter refuses to call. */
  defaultBaseUrl?: string;
  /** Self-hosted servers such as Ollama need no key; no Authorization header is sent then. */
  keyOptional?: boolean;
  /** Reasoning models spend completion tokens before answering, so tiny budgets would cut them off. */
  minCompletionTokens?: number;
  /** Provider-specific request fields for a model (for example, how much reasoning to do). */
  extraFields?: (model: string) => Record<string, unknown>;
  fetchImpl?: typeof fetch;
};

type ChatResponse = {
  model?: string;
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

const CAPABILITIES: ReadonlySet<AiCapability> = new Set(['structured_output']);

function statusCode(status: number): AiErrorCode {
  if (status === 401 || status === 403) return 'AI_AUTH_FAILED';
  if (status === 429) return 'AI_RATE_LIMITED';
  if (status === 408 || status >= 500) return 'AI_UNAVAILABLE';
  return 'AI_REQUEST_REJECTED';
}

/** Models sometimes wrap JSON in a Markdown fence even in JSON mode. */
function parseContent(content: string): unknown {
  const text = content
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  try {
    return JSON.parse(text);
  } catch {
    return content; // The gateway rejects non-JSON output as AI_OUTPUT_INVALID.
  }
}

/**
 * Adapter for the OpenAI-compatible Chat Completions API (Groq and other compatible services).
 * Asks for JSON Schema output, and falls back once to JSON-object mode when the model rejects
 * schema mode. The gateway validates every answer with zod either way. Error messages carry only
 * a stable code: never the prompt, the key or the provider's response body.
 */
export class OpenAiCompatibleProvider implements AiProvider {
  readonly capabilities = CAPABILITIES;
  readonly type: string;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly credentials: AiConnectionCredentials,
    private readonly options: Options,
  ) {
    this.type = options.type;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async complete(request: AiRequest, signal: AbortSignal): Promise<AiResponse> {
    const base = (this.credentials.baseUrl ?? this.options.defaultBaseUrl)?.replace(/\/$/, '');
    if (!base) throw new AiProviderError('AI_REQUEST_REJECTED');
    if (!this.credentials.apiKey && !this.options.keyOptional) throw new AiProviderError('AI_AUTH_FAILED');
    const schemaFormat = {
      type: 'json_schema',
      json_schema: { name: request.schemaName, schema: request.jsonSchema, strict: false },
    };
    let response = await this.post(base, request, schemaFormat, signal);
    // 400 here usually means the model has no schema mode; JSON-object mode is widely supported.
    if (response.status === 400) response = await this.post(base, request, { type: 'json_object' }, signal);
    if (!response.ok) throw new AiProviderError(statusCode(response.status));
    let body: ChatResponse;
    try {
      body = (await response.json()) as ChatResponse;
    } catch {
      throw new AiProviderError('AI_UNAVAILABLE');
    }
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new AiProviderError('AI_OUTPUT_INVALID');
    return {
      output: parseContent(content),
      model: body.model ?? request.model,
      usage: {
        inputTokens: body.usage?.prompt_tokens ?? null,
        outputTokens: body.usage?.completion_tokens ?? null,
      },
    };
  }

  private async post(base: string, request: AiRequest, format: object, signal: AbortSignal) {
    // The schema is also stated in the instructions: JSON-object mode does not enforce it.
    const system = `${request.system}\n\nRespond with one JSON object only, matching this JSON Schema:\n${JSON.stringify(request.jsonSchema)}`;
    try {
      return await this.fetchImpl(`${base}/chat/completions`, {
        method: 'POST',
        signal,
        headers: {
          ...(this.credentials.apiKey ? { authorization: `Bearer ${this.credentials.apiKey}` } : {}),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: request.model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: request.input },
          ],
          response_format: format,
          temperature: 0,
          max_completion_tokens: Math.max(request.maxOutputTokens, this.options.minCompletionTokens ?? 0),
          ...this.options.extraFields?.(request.model),
        }),
      });
    } catch {
      throw new AiProviderError(signal.aborted ? 'AI_TIMEOUT' : 'AI_UNAVAILABLE');
    }
  }
}

/** Groq: fixed endpoint unless the Admin overrides it. GPT-OSS models reason briefly and hide it. */
export const groqProvider: AiProviderFactory = (credentials) =>
  new OpenAiCompatibleProvider(credentials, {
    type: 'groq',
    defaultBaseUrl: GROQ_BASE_URL,
    minCompletionTokens: 1024,
    extraFields: (model) =>
      model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low', include_reasoning: false } : {},
  });

/**
 * Ollama on this machine (or a URL the Admin gives): open-source models served locally, so email
 * text and answers never leave the server. No key is needed.
 */
export const ollamaProvider: AiProviderFactory = (credentials) =>
  new OpenAiCompatibleProvider(credentials, {
    type: 'ollama',
    defaultBaseUrl: OLLAMA_BASE_URL,
    keyOptional: true,
    minCompletionTokens: 1024,
    // Thinking models (Qwen 3.x and others) otherwise reason at length before answering, filling
    // the context and taking minutes; the answer is a validated JSON object, not an essay.
    // Non-thinking models accept and ignore the field.
    extraFields: () => ({ reasoning_effort: 'none' }),
  });

/** A server on this machine (Ollama, the AI sidecar's LangGraph flow, llama.cpp) needs no key. */
export function isLocalUrl(value: string | null | undefined) {
  if (!value) return false;
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname);
  } catch {
    return false;
  }
}

/** Any other OpenAI-compatible service; the connection must give its base URL. */
export const openAiCompatibleProvider: AiProviderFactory = (credentials) =>
  new OpenAiCompatibleProvider(credentials, {
    type: 'openai_compatible',
    keyOptional: isLocalUrl(credentials.baseUrl),
  });
