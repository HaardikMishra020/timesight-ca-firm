import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Injectable, PayloadTooLargeException, UnsupportedMediaTypeException } from '@nestjs/common';
import { EnvelopeService } from '../security/envelope';

const LIMIT = 10 * 1024 * 1024;
const TYPES = new Set([
  'message/rfc822',
  'text/plain',
  'text/csv',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

@Injectable()
export class ObjectStore {
  constructor(private readonly envelope: EnvelopeService) {}

  private root() {
    const root = process.env.OBJECT_STORE_DIR;
    if (!root) throw new Error('Object store is not configured');
    return root;
  }

  async put(bytes: Buffer, mimeType: string) {
    if (!TYPES.has(mimeType)) throw new UnsupportedMediaTypeException('Unsupported content type');
    if (bytes.length > LIMIT) throw new PayloadTooLargeException('Content exceeds storage limit');
    const key = randomUUID();
    const sealed = this.envelope.encrypt(bytes, `object:${key}`);
    const directory = join(this.root(), key.slice(0, 2));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const filename = join(directory, key);
    const header = Buffer.from(`${sealed.keyId}\n`);
    await writeFile(filename, Buffer.concat([header, sealed.ciphertext]), { flag: 'wx', mode: 0o600 });
    return { key, sha256: createHash('sha256').update(bytes).digest(), size: bytes.length };
  }

  async get(key: string) {
    if (!/^[0-9a-f-]{36}$/.test(key)) throw new Error('Invalid object key');
    const stored = await readFile(join(this.root(), key.slice(0, 2), key));
    const separator = stored.indexOf(10);
    if (separator < 1 || separator > 100) throw new Error('Invalid stored envelope');
    return this.envelope.decrypt(
      stored.subarray(separator + 1),
      stored.subarray(0, separator).toString(),
      `object:${key}`,
    );
  }

  async delete(key: string) {
    if (!/^[0-9a-f-]{36}$/.test(key)) throw new Error('Invalid object key');
    await unlink(join(this.root(), key.slice(0, 2), key));
  }
}
