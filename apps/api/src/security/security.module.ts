import { Global, Module } from '@nestjs/common';
import { EnvelopeService, EnvironmentKeyProvider, KEY_PROVIDER } from './envelope';

@Global()
@Module({
  providers: [{ provide: KEY_PROVIDER, useFactory: () => new EnvironmentKeyProvider() }, EnvelopeService],
  exports: [EnvelopeService],
})
export class SecurityModule {}
