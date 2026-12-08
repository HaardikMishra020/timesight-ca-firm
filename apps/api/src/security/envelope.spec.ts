import { randomBytes } from 'node:crypto';
import { EnvelopeError, EnvelopeService, EnvironmentKeyProvider } from './envelope';

const keyA = randomBytes(32).toString('base64');
const keyB = randomBytes(32).toString('base64');

function service(active: string | undefined, keys: Record<string, string> | string = { a: keyA, b: keyB }) {
  return new EnvelopeService(
    new EnvironmentKeyProvider({
      ACTIVE_KEY_ID: active,
      ENCRYPTION_KEYS_JSON: typeof keys === 'string' ? keys : JSON.stringify(keys),
    }),
  );
}

describe('EnvelopeService', () => {
  const envelope = service('a');

  test('round-trips text and records the active key ID', () => {
    const sealed = envelope.encrypt('refresh-token-value', 'gmail:owner@example.test');
    expect(sealed.keyId).toBe('a');
    expect(sealed.ciphertext.includes(Buffer.from('refresh-token-value'))).toBe(false);
    expect(envelope.decrypt(sealed.ciphertext, 'a', 'gmail:owner@example.test').toString()).toBe('refresh-token-value');
  });

  test('uses a fresh nonce for every encryption', () => {
    const one = envelope.encrypt('same', 'p').ciphertext;
    const two = envelope.encrypt('same', 'p').ciphertext;
    expect(one.equals(two)).toBe(false);
  });

  test('fails closed when the purpose differs, so ciphertext cannot move between rows', () => {
    const sealed = envelope.encrypt('ABCDE1234F', 'client-pan:1');
    expect(() => envelope.decrypt(sealed.ciphertext, 'a', 'client-pan:2')).toThrow(EnvelopeError);
  });

  test('fails closed on a tampered tag, body or version byte', () => {
    const { ciphertext } = envelope.encrypt('value', 'p');
    for (const index of [20, ciphertext.length - 1]) {
      const copy = Buffer.from(ciphertext);
      copy[index] = copy[index]! ^ 1;
      expect(() => envelope.decrypt(copy, 'a', 'p')).toThrow('ENVELOPE_UNREADABLE');
    }
    const badVersion = Buffer.from(ciphertext);
    badVersion[0] = 2;
    expect(() => envelope.decrypt(badVersion, 'a', 'p')).toThrow('ENVELOPE_INVALID');
    expect(() => envelope.decrypt(ciphertext.subarray(0, 10), 'a', 'p')).toThrow('ENVELOPE_INVALID');
  });

  test('fails closed with the wrong or an unknown key ID', () => {
    const { ciphertext } = envelope.encrypt('value', 'p');
    expect(() => envelope.decrypt(ciphertext, 'b', 'p')).toThrow('ENVELOPE_UNREADABLE');
    expect(() => envelope.decrypt(ciphertext, 'missing', 'p')).toThrow('KEY_UNAVAILABLE');
  });

  test('refuses to encrypt without a valid active key', () => {
    expect(() => service(undefined).encrypt('v', 'p')).toThrow('KEY_NOT_CONFIGURED');
    expect(() => service('a', { a: randomBytes(16).toString('base64') }).encrypt('v', 'p')).toThrow('KEY_UNAVAILABLE');
    expect(() => service('a', 'not json').encrypt('v', 'p')).toThrow('KEY_UNAVAILABLE');
    expect(() => service('c').encrypt('v', 'p')).toThrow('KEY_UNAVAILABLE');
  });

  test('rotates to the active key and leaves current values alone', () => {
    const old = envelope.encrypt('secret', 'p');
    const rotating = service('b');
    const rotated = rotating.rotate(old.ciphertext, old.keyId, 'p');
    expect(rotated?.keyId).toBe('b');
    expect(rotating.decrypt(rotated!.ciphertext, 'b', 'p').toString()).toBe('secret');
    expect(rotating.rotate(rotated!.ciphertext, 'b', 'p')).toBeNull();
  });

  test('error messages never contain plaintext or key material', () => {
    const { ciphertext } = envelope.encrypt('top-secret-value', 'p');
    try {
      envelope.decrypt(ciphertext, 'a', 'other');
      throw new Error('expected failure');
    } catch (error) {
      const text = `${(error as Error).message} ${(error as Error).stack}`;
      expect(text).not.toContain('top-secret-value');
      expect(text).not.toContain(keyA);
    }
  });
});
