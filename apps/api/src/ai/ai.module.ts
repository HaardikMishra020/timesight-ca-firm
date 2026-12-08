import { Global, Module } from '@nestjs/common';
import { AiController } from './ai.controller';
import { AiGateway } from './ai-gateway';
import { groqProvider, openAiCompatibleProvider } from './openai-compatible';
import { AI_PROVIDER_FACTORIES, type AiProviderFactories } from './provider';

/**
 * Installed adapters. Groq and generic OpenAI-compatible services share one Chat Completions
 * adapter; other provider types report `AI_PROVIDER_UNSUPPORTED` until an adapter is added, and
 * the deterministic paths still run without any AI.
 */
const factories: AiProviderFactories = new Map([
  ['groq', groqProvider],
  ['openai_compatible', openAiCompatibleProvider],
]);

@Global()
@Module({
  controllers: [AiController],
  providers: [{ provide: AI_PROVIDER_FACTORIES, useValue: factories }, AiGateway],
  exports: [AiGateway],
})
export class AiModule {}
