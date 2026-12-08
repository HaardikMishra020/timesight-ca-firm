import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Injectable } from '@nestjs/common';
import { EnvelopeService, purposes } from '../security/envelope';

export type StorageErrorCode =
  | 'STORAGE_NOT_CONFIGURED'
  | 'STORAGE_UNSUPPORTED_TYPE'
  | 'STORAGE_TOO_LARGE'
  | 'STORAGE_INVALID_KEY'
  | 'STORAGE_NOT_FOUND'
  | 'STORAGE_CORRUPT'
  | 'STORAGE_UNAVAILABLE';

export class StorageError extends Error {
  constructor(readonly code: StorageErrorCode) {
    super(code);
    this.name = 'StorageError';
  }
}

export type StoredObject = { key: string; sha256: Buffer; size: number };

/** Raw MIME may carry attachments; Gmail's own limit with encoding overhead is about 35 MiB. */
export const STORAGE_LIMITS: Record<string, number> = {
  'message/rfc822': 35 * 1024 * 1024,
  'text/plain': 10 * 1024 * 1024,
  'text/csv': 10 * 1024 * 1024,
  'application/vnd.ms-excel': 10 * 1024 * 1024,
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 10 * 1024 * 1024,
};

const KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** True for keys this store issued; synthetic fixture keys such as `synthetic://...` are not objects. */
export const isObjectKey = (key: string) => KEY_PATTERN.test(key);

/**
 * Storage for raw Gmail MIME and attachments. Implementations must encrypt at rest, validate
 * keys, and raise {@link StorageError} codes only. The deployment store (for example S3 or GCS)
 * implements this class once hosting is chosen; {@link LocalObjectStore} serves one host.
 */
export abstract class ObjectStore {
  abstract put(bytes: Buffer, mimeType: string): Promise<StoredObject>;
  abstract get(key: string): Promise<Buffer>;
  /** Idempotent: deleting a missing object succeeds. */
  abstract delete(key: string): Promise<void>;

  protected check(bytes: Buffer, mimeType: string) {
    const limit = STORAGE_LIMITS[mimeType];
    if (limit === undefined) throw new StorageError('STORAGE_UNSUPPORTED_TYPE');
    if (bytes.length === 0 || bytes.length > limit) throw new StorageError('STORAGE_TOO_LARGE');
  }

  protected validKey(key: string) {
    if (!KEY_PATTERN.test(key)) throw new StorageError('STORAGE_INVALID_KEY');
    return key;
  }
}

/** Encrypted files under OBJECT_STORE_DIR: `<keyId>\n<envelope>`, mode 0600, never overwritten. */
@Injectable()
export class LocalObjectStore extends ObjectStore {
  constructor(
    private readonly envelope: EnvelopeService,
    private readonly rootDirectory: string | undefined = process.env.OBJECT_STORE_DIR,
  ) {
    super();
  }

  private path(key: string) {
    if (!this.rootDirectory) throw new StorageError('STORAGE_NOT_CONFIGURED');
    return join(this.rootDirectory, key.slice(0, 2), key);
  }

  async put(bytes: Buffer, mimeType: string) {
    this.check(bytes, mimeType);
    const key = randomUUID();
    const filename = this.path(key);
    const sealed = this.envelope.encrypt(bytes, purposes.object(key));
    try {
      await mkdir(join(filename, '..'), { recursive: true, mode: 0o700 });
      await writeFile(filename, Buffer.concat([Buffer.from(`${sealed.keyId}\n`), sealed.ciphertext]), {
        flag: 'wx',
        mode: 0o600,
      });
    } catch {
      throw new StorageError('STORAGE_UNAVAILABLE');
    }
    return { key, sha256: createHash('sha256').update(bytes).digest(), size: bytes.length };
  }

  async get(key: string) {
    const filename = this.path(this.validKey(key));
    let stored: Buffer;
    try {
      stored = await readFile(filename);
    } catch (error) {
      throw new StorageError(isMissing(error) ? 'STORAGE_NOT_FOUND' : 'STORAGE_UNAVAILABLE');
    }
    const separator = stored.indexOf(10);
    if (separator < 1 || separator > 100) throw new StorageError('STORAGE_CORRUPT');
    try {
      return this.envelope.decrypt(
        stored.subarray(separator + 1),
        stored.subarray(0, separator).toString(),
        purposes.object(key),
      );
    } catch {
      throw new StorageError('STORAGE_CORRUPT');
    }
  }

  async delete(key: string) {
    const filename = this.path(this.validKey(key));
    try {
      await unlink(filename);
    } catch (error) {
      if (!isMissing(error)) throw new StorageError('STORAGE_UNAVAILABLE');
    }
  }
}

function isMissing(error: unknown) {
  return (error as { code?: string } | null)?.code === 'ENOENT';
}
