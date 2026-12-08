import { Global, Module } from '@nestjs/common';
import { EnvelopeService } from '../security/envelope';
import { LocalObjectStore, ObjectStore } from './object-store';

@Global()
@Module({
  providers: [
    {
      provide: ObjectStore,
      inject: [EnvelopeService],
      useFactory: (envelope: EnvelopeService) => new LocalObjectStore(envelope, process.env.OBJECT_STORE_DIR),
    },
  ],
  exports: [ObjectStore],
})
export class StorageModule {}
