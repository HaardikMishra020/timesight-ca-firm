import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnvelopeService, EnvironmentKeyProvider } from '../security/envelope';
import { LocalObjectStore, STORAGE_LIMITS } from './object-store';

describe('LocalObjectStore', () => {
  const envelope = new EnvelopeService(
    new EnvironmentKeyProvider({
      ACTIVE_KEY_ID: 'k1',
      ENCRYPTION_KEYS_JSON: JSON.stringify({ k1: randomBytes(32).toString('base64') }),
    }),
  );
  let directory: string;
  let store: LocalObjectStore;
  const raw = Buffer.from('From: a@example.test\r\n\r\nPrivate timesheet body');

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'timesight-store-'));
    store = new LocalObjectStore(envelope, directory);
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  const fileFor = (key: string) => join(directory, key.slice(0, 2), key);

  test('stores encrypted bytes with a checksum and reads them back', async () => {
    const stored = await store.put(raw, 'message/rfc822');
    expect(stored.size).toBe(raw.length);
    expect(stored.sha256.equals(createHash('sha256').update(raw).digest())).toBe(true);
    const file = await readFile(fileFor(stored.key));
    expect(file.includes(Buffer.from('Private timesheet body'))).toBe(false);
    expect((await store.get(stored.key)).equals(raw)).toBe(true);
  });

  test('rejects unsupported types, empty and oversized content', async () => {
    await expect(store.put(raw, 'application/pdf')).rejects.toThrow('STORAGE_UNSUPPORTED_TYPE');
    await expect(store.put(Buffer.alloc(0), 'text/plain')).rejects.toThrow('STORAGE_TOO_LARGE');
    await expect(store.put(Buffer.alloc(STORAGE_LIMITS['text/csv']! + 1), 'text/csv')).rejects.toThrow(
      'STORAGE_TOO_LARGE',
    );
  });

  test('rejects path-like keys', async () => {
    await expect(store.get('../../etc/passwd')).rejects.toThrow('STORAGE_INVALID_KEY');
    await expect(store.delete('..')).rejects.toThrow('STORAGE_INVALID_KEY');
  });

  test('reports missing and corrupt objects by code only', async () => {
    const stored = await store.put(raw, 'text/plain');
    await writeFile(fileFor(stored.key), Buffer.from('k1\nnot-an-envelope'));
    await expect(store.get(stored.key)).rejects.toThrow('STORAGE_CORRUPT');
    await store.delete(stored.key);
    await expect(store.get(stored.key)).rejects.toThrow('STORAGE_NOT_FOUND');
  });

  test('a ciphertext moved to another key cannot be opened', async () => {
    const first = await store.put(raw, 'text/plain');
    const second = await store.put(Buffer.from('other'), 'text/plain');
    await writeFile(fileFor(second.key), await readFile(fileFor(first.key)));
    await expect(store.get(second.key)).rejects.toThrow('STORAGE_CORRUPT');
  });

  test('delete is idempotent', async () => {
    const stored = await store.put(raw, 'text/plain');
    await store.delete(stored.key);
    await expect(store.delete(stored.key)).resolves.toBeUndefined();
  });

  test('fails with a retryable code when the store is not configured', async () => {
    await expect(new LocalObjectStore(envelope, undefined).put(raw, 'text/plain')).rejects.toThrow(
      'STORAGE_NOT_CONFIGURED',
    );
  });
});
