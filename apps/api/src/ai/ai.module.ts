import { Global, Module } from '@nestjs/common';
import { AiController } from './ai.controller';
import { AiGateway } from './ai-gateway';
import { AI_PROVIDER_FACTORIES, type AiProviderFactories } from './provider';

/**
 * No vendor adapter is registered until the firm approves a provider (T16). Until then every AI
 * task reports `AI_NOT_CONFIGURED`/`AI_PROVIDER_UNSUPPORTED` and the deterministic paths still run.
 */
const factories: AiProviderFactories = new Map();

@Global()
@Module({
  controllers: [AiController],
  providers: [{ provide: AI_PROVIDER_FACTORIES, useValue: factories }, AiGateway],
  exports: [AiGateway],
})
export class AiModule {}
