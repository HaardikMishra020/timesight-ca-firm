import { Global, Module } from '@nestjs/common';
import { EnvelopeService, EnvironmentKeyProvider } from './envelope';

@Global()
@Module({ providers: [EnvironmentKeyProvider, EnvelopeService], exports: [EnvelopeService] })
export class SecurityModule {}
