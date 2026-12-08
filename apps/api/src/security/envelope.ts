import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';

export type EncryptedValue = { ciphertext: Buffer; keyId: string };

/** Raised for every key or envelope failure. Messages never include key material or plaintext. */
export class EnvelopeError extends Error {
  constructor(readonly code: 'KEY_NOT_CONFIGURED' | 'KEY_UNAVAILABLE' | 'ENVELOPE_INVALID' | 'ENVELOPE_UNREADABLE') {
    super(code);
    this.name = 'EnvelopeError';
  }
}

/**
 * Supplies 256-bit data keys by ID. This is the KMS seam: the environment provider below serves
 * local and single-host deployments; a cloud KMS provider implements the same interface once the
 * hosting choice is made (see docs/ENGINEERING_PLAN.md, external inputs).
 */
export interface KeyProvider {
  activeKeyId(): string;
  key(id: string): Buffer;
}

export const KEY_PROVIDER = Symbol('KEY_PROVIDER');

export class EnvironmentKeyProvider implements KeyProvider {
  constructor(private readonly environment: NodeJS.ProcessEnv = process.env) {}

  activeKeyId(): string {
    const id = this.environment.ACTIVE_KEY_ID;
    if (!id) throw new EnvelopeError('KEY_NOT_CONFIGURED');
    this.key(id);
    return id;
  }

  key(id: string): Buffer {
    let keys: unknown;
    try {
      keys = JSON.parse(this.environment.ENCRYPTION_KEYS_JSON ?? '{}');
    } catch {
      throw new EnvelopeError('KEY_UNAVAILABLE');
    }
    const encoded = keys && typeof keys === 'object' ? (keys as Record<string, unknown>)[id] : undefined;
    if (typeof encoded !== 'string') throw new EnvelopeError('KEY_UNAVAILABLE');
    const key = Buffer.from(encoded, 'base64');
    if (key.length !== 32) throw new EnvelopeError('KEY_UNAVAILABLE');
    return key;
  }
}

const VERSION = 1;
const HEADER = 1 + 12 + 16;

/**
 * AES-256-GCM envelope: `version | 12-byte nonce | 16-byte tag | ciphertext`. The key ID is
 * stored in the row's `*_key_id` column, and `purpose` is bound as additional authenticated data
 * so a ciphertext cannot be moved to another column or row.
 */
@Injectable()
export class EnvelopeService {
  constructor(@Inject(KEY_PROVIDER) private readonly keys: KeyProvider) {}

  activeKeyId(): string {
    return this.keys.activeKeyId();
  }

  encrypt(value: string | Buffer, purpose: string): EncryptedValue {
    const keyId = this.keys.activeKeyId();
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keys.key(keyId), nonce);
    cipher.setAAD(Buffer.from(purpose, 'utf8'));
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
    return { ciphertext: Buffer.concat([Buffer.from([VERSION]), nonce, cipher.getAuthTag(), encrypted]), keyId };
  }

  decrypt(ciphertext: Buffer, keyId: string, purpose: string): Buffer {
    if (ciphertext.length < HEADER || ciphertext[0] !== VERSION) throw new EnvelopeError('ENVELOPE_INVALID');
    const key = this.keys.key(keyId);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, ciphertext.subarray(1, 13));
      decipher.setAAD(Buffer.from(purpose, 'utf8'));
      decipher.setAuthTag(ciphertext.subarray(13, HEADER));
      return Buffer.concat([decipher.update(ciphertext.subarray(HEADER)), decipher.final()]);
    } catch {
      throw new EnvelopeError('ENVELOPE_UNREADABLE');
    }
  }

  /** Re-encrypts under the active key. Returns null when the value already uses it. */
  rotate(ciphertext: Buffer, keyId: string, purpose: string): EncryptedValue | null {
    if (keyId === this.keys.activeKeyId()) return null;
    return this.encrypt(this.decrypt(ciphertext, keyId, purpose), purpose);
  }
}

/** Associated-data labels, one per encrypted column. Changing one makes existing rows unreadable. */
export const purposes = {
  gmailRefreshToken: (googleAccount: string) => `gmail:${googleAccount.toLowerCase()}`,
  clientPan: (clientId: string) => `client-pan:${clientId}`,
  clientGstin: (clientId: string) => `client-gstin:${clientId}`,
  aiApiKey: (connectionId: string) => `ai-key:${connectionId}`,
  object: (key: string) => `object:${key}`,
};
