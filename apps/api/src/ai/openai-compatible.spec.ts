import {
  GROQ_BASE_URL,
  OLLAMA_BASE_URL,
  OpenAiCompatibleProvider,
  groqProvider,
  ollamaProvider,
  openAiCompatibleProvider,
} from './openai-compatible';
import { AiProviderError, type AiRequest } from './provider';

const request: AiRequest = {
  task: 'summary',
  model: 'openai/gpt-oss-20b',
  promptVersion: 'test-v1',
  system: 'Summarise.',
  input: '<data>rows</data>',
  schemaName: 'summary',
  jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
  maxOutputTokens: 20,
};
const KEY = 'gsk_test_key_value_123';

type Call = { url: string; init: RequestInit; body: Record<string, unknown> };

function fakeFetch(...responses: Array<{ status: number; body?: unknown } | Error>) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    const next = responses.shift()!;
    if (next instanceof Error) throw next;
    return new Response(next.body === undefined ? '' : JSON.stringify(next.body), { status: next.status });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const ok = (content: string) => ({
  status: 200,
  body: {
    model: 'openai/gpt-oss-20b',
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 12, completion_tokens: 5 },
  },
});

const groq = (impl: typeof fetch) =>
  new OpenAiCompatibleProvider(
    { apiKey: KEY, baseUrl: null },
    {
      type: 'groq',
      defaultBaseUrl: GROQ_BASE_URL,
      minCompletionTokens: 1024,
      extraFields: () => ({ reasoning_effort: 'low' }),
      fetchImpl: impl,
    },
  );

describe('OpenAI-compatible adapter', () => {
  test('sends a schema-constrained chat request to Groq and parses the JSON answer', async () => {
    const { impl, calls } = fakeFetch(ok('{"ok":true}'));
    const response = await groq(impl).complete(request, new AbortController().signal);
    expect(response).toEqual({
      output: { ok: true },
      model: 'openai/gpt-oss-20b',
      usage: { inputTokens: 12, outputTokens: 5 },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.body).toMatchObject({
      model: 'openai/gpt-oss-20b',
      response_format: { type: 'json_schema', json_schema: { name: 'summary', strict: false } },
      temperature: 0,
      max_completion_tokens: 1024,
      reasoning_effort: 'low',
    });
    // Untrusted input stays in the user message; the schema is restated in the system message.
    const messages = calls[0]!.body.messages as Array<{ role: string; content: string }>;
    expect(messages[1]).toEqual({ role: 'user', content: '<data>rows</data>' });
    expect(messages[0]!.content).toContain('"required":["ok"]');
  });

  test('falls back once to JSON-object mode when the model rejects schema mode', async () => {
    const { impl, calls } = fakeFetch(
      { status: 400, body: { error: { message: 'unsupported' } } },
      ok('```json\n{"ok":true}\n```'),
    );
    const response = await groq(impl).complete(request, new AbortController().signal);
    expect(response.output).toEqual({ ok: true });
    expect(calls.map((call) => (call.body.response_format as { type: string }).type)).toEqual([
      'json_schema',
      'json_object',
    ]);
  });

  test.each([
    [401, 'AI_AUTH_FAILED'],
    [403, 'AI_AUTH_FAILED'],
    [429, 'AI_RATE_LIMITED'],
    [503, 'AI_UNAVAILABLE'],
    [404, 'AI_REQUEST_REJECTED'],
  ])('maps HTTP %i to %s without the response body', async (status, code) => {
    const { impl } = fakeFetch({ status, body: { error: { message: `secret ${KEY}` } } });
    const error = await groq(impl)
      .complete(request, new AbortController().signal)
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(AiProviderError);
    expect((error as AiProviderError).code).toBe(code);
    expect((error as Error).message).not.toContain(KEY);
  });

  test('a network failure is unavailable, an aborted call is a timeout', async () => {
    const network = fakeFetch(new TypeError('fetch failed'));
    await expect(groq(network.impl).complete(request, new AbortController().signal)).rejects.toMatchObject({
      code: 'AI_UNAVAILABLE',
    });
    const controller = new AbortController();
    controller.abort();
    const aborted = fakeFetch(new Error('aborted'));
    await expect(groq(aborted.impl).complete(request, controller.signal)).rejects.toMatchObject({ code: 'AI_TIMEOUT' });
  });

  test('non-JSON text is returned raw for the gateway to reject; empty content is invalid output', async () => {
    const text = fakeFetch(ok('Sure! Here is the summary.'));
    await expect(groq(text.impl).complete(request, new AbortController().signal)).resolves.toMatchObject({
      output: 'Sure! Here is the summary.',
    });
    const empty = fakeFetch(ok(''));
    await expect(groq(empty.impl).complete(request, new AbortController().signal)).rejects.toMatchObject({
      code: 'AI_OUTPUT_INVALID',
    });
  });

  test('refuses to call without a key or without any base URL', async () => {
    const { impl, calls } = fakeFetch();
    const noKey = new OpenAiCompatibleProvider(
      { apiKey: null, baseUrl: null },
      { type: 'groq', defaultBaseUrl: GROQ_BASE_URL, fetchImpl: impl },
    );
    await expect(noKey.complete(request, new AbortController().signal)).rejects.toMatchObject({
      code: 'AI_AUTH_FAILED',
    });
    const noUrl = new OpenAiCompatibleProvider(
      { apiKey: KEY, baseUrl: null },
      { type: 'openai_compatible', fetchImpl: impl },
    );
    await expect(noUrl.complete(request, new AbortController().signal)).rejects.toMatchObject({
      code: 'AI_REQUEST_REJECTED',
    });
    expect(calls).toHaveLength(0);
  });

  test('the registered Groq factory reports structured output', () => {
    const provider = groqProvider({ apiKey: KEY, baseUrl: null });
    expect(provider.type).toBe('groq');
    expect([...provider.capabilities]).toEqual(['structured_output']);
  });

  test('local Ollama needs no key: it calls localhost and sends no Authorization header', async () => {
    const { impl, calls } = fakeFetch(ok('{"ok":true}'));
    const local = new OpenAiCompatibleProvider(
      { apiKey: null, baseUrl: null },
      { type: 'ollama', defaultBaseUrl: OLLAMA_BASE_URL, keyOptional: true, fetchImpl: impl },
    );
    await expect(local.complete(request, new AbortController().signal)).resolves.toMatchObject({
      output: { ok: true },
    });
    expect(calls[0]!.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(Object.keys(calls[0]!.init.headers as Record<string, string>)).toEqual(['content-type']);

    // A key, when an Admin sets one (for a protected remote Ollama), is still sent.
    const keyed = fakeFetch(ok('{"ok":true}'));
    await new OpenAiCompatibleProvider(
      { apiKey: KEY, baseUrl: 'http://localhost:11434/v1' },
      { type: 'ollama', keyOptional: true, fetchImpl: keyed.impl },
    ).complete(request, new AbortController().signal);
    expect((keyed.calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
  });

  test('a generic OpenAI-compatible server needs a key unless it runs on this machine', async () => {
    const local = openAiCompatibleProvider({ apiKey: null, baseUrl: 'http://127.0.0.1:8100/v1' });
    const remote = openAiCompatibleProvider({ apiKey: null, baseUrl: 'https://llm.example.com/v1' });
    // The remote one is refused before any call; the local one gets as far as the network.
    await expect(remote.complete(request, new AbortController().signal)).rejects.toMatchObject({
      code: 'AI_AUTH_FAILED',
    });
    await expect(local.complete(request, AbortSignal.abort())).rejects.toMatchObject({ code: 'AI_TIMEOUT' });
  });

  test("the sidecar's LangGraph reply (with its extra graph field) parses like any other", async () => {
    const { impl, calls } = fakeFetch({
      status: 200,
      body: {
        model: 'timesight-extract-graph',
        choices: [{ index: 0, message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1400, completion_tokens: 300, total_tokens: 1700 },
        graph: { trace: ['extract', 'check', 'repair', 'check'], repairs: 1, open_problems: 0 },
      },
    });
    const sidecar = new OpenAiCompatibleProvider(
      { apiKey: null, baseUrl: 'http://127.0.0.1:8100/v1' },
      { type: 'openai_compatible', keyOptional: true, fetchImpl: impl },
    );
    await expect(
      sidecar.complete({ ...request, model: 'timesight-extract-graph' }, new AbortController().signal),
    ).resolves.toEqual({
      output: { ok: true },
      model: 'timesight-extract-graph',
      usage: { inputTokens: 1400, outputTokens: 300 },
    });
    expect(calls[0]!.url).toBe('http://127.0.0.1:8100/v1/chat/completions');
  });

  test('the registered Ollama factory defaults to this machine', async () => {
    const provider = ollamaProvider({ apiKey: null, baseUrl: null });
    expect(provider.type).toBe('ollama');
    expect([...provider.capabilities]).toEqual(['structured_output']);
  });
});
