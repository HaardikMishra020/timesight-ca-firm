import { Global, Module } from '@nestjs/common';
import { AiController } from './ai.controller';
import { AiGateway } from './ai-gateway';
import { SidecarEmbedder } from './embeddings';
import { groqProvider, ollamaProvider, openAiCompatibleProvider } from './openai-compatible';
import { AI_PROVIDER_FACTORIES, type AiProviderFactories } from './provider';

/**
 * Installed adapters. Groq, local Ollama and generic OpenAI-compatible services share one Chat
 * Completions adapter; other provider types report `AI_PROVIDER_UNSUPPORTED` until an adapter is
 * added, and the deterministic paths still run without any AI.
 */
const factories: AiProviderFactories = new Map([
  ['groq', groqProvider],
  ['ollama', ollamaProvider],
  ['openai_compatible', openAiCompatibleProvider],
]);

@Global()
@Module({
  controllers: [AiController],
  providers: [
    { provide: AI_PROVIDER_FACTORIES, useValue: factories },
    AiGateway,
    // Built from EMBEDDING_SERVICE_URL; its constructor arguments are for tests, not injection.
    { provide: SidecarEmbedder, useFactory: () => new SidecarEmbedder() },
  ],
  exports: [AiGateway, SidecarEmbedder],
})
export class AiModule {}
