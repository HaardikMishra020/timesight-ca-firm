import {
  AiProviderError,
  type AiCapability,
  type AiProvider,
  type AiRequest,
  type AiResponse,
} from '../../src/ai/provider';

export type RecordedStep =
  | { output: unknown; inputTokens?: number; outputTokens?: number; costUsd?: number }
  | { error: AiProviderError['code'] }
  | { hang: true }
  /** Answers from the request, for prompts whose content (such as candidate order) depends on data. */
  | { respond: (request: AiRequest) => unknown };

/**
 * Recorded-response AI adapter. Tests script each call's result; requests are kept so a test can
 * check what was sent (task, prompt version, model) and count calls.
 */
export class RecordedAi implements AiProvider {
  readonly type: string;
  readonly capabilities: ReadonlySet<AiCapability>;
  steps: RecordedStep[] = [];
  requests: AiRequest[] = [];

  constructor(options: { type?: string; capabilities?: AiCapability[] } = {}) {
    this.type = options.type ?? 'recorded';
    this.capabilities = new Set(options.capabilities ?? ['structured_output']);
  }

  script(...steps: RecordedStep[]) {
    this.steps.push(...steps);
    return this;
  }

  complete(request: AiRequest, signal: AbortSignal): Promise<AiResponse> {
    this.requests.push(request);
    const step = this.steps.shift();
    if (!step) return Promise.reject(new AiProviderError('AI_UNAVAILABLE'));
    if ('hang' in step) {
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(new AiProviderError('AI_TIMEOUT')), { once: true }),
      );
    }
    if ('error' in step) return Promise.reject(new AiProviderError(step.error));
    const output = 'respond' in step ? step.respond(request) : step.output;
    const counts: { inputTokens?: number; outputTokens?: number; costUsd?: number } = 'respond' in step ? {} : step;
    return Promise.resolve({
      output,
      model: request.model,
      usage: {
        inputTokens: counts.inputTokens ?? 100,
        outputTokens: counts.outputTokens ?? 50,
        costUsd: counts.costUsd,
      },
    });
  }
}
