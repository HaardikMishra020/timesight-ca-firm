import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';

export type EncryptedValue = { ciphertext: Buffer; keyId: string };

export interface KeyProvider {
  activeKeyId(): string;
  key(id: string): Buffer;
}

@Injectable()
export class EnvironmentKeyProvider implements KeyProvider {
  activeKeyId(): string {
    const id = process.env.ACTIVE_KEY_ID;
    if (!id) throw new ServiceUnavailableException('Encryption key is not configured');
    return id;
  }

  key(id: string): Buffer {
    try {
      const encoded = (JSON.parse(process.env.ENCRYPTION_KEYS_JSON ?? '{}') as Record<string, string>)[id];
      const key = Buffer.from(encoded ?? '', 'base64');
      if (!encoded || key.length !== 32) throw new Error('Invalid key');
      return key;
    } catch {
      throw new ServiceUnavailableException('Encryption key is unavailable');
    }
  }
}

/** v1 | 12-byte nonce | 16-byte GCM tag | ciphertext. The row's key ID is stored separately. */
@Injectable()
export class EnvelopeService {
  constructor(private readonly keys: EnvironmentKeyProvider) {}

  encrypt(value: string | Buffer, purpose: string): EncryptedValue {
    const keyId = this.keys.activeKeyId();
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keys.key(keyId), nonce);
    cipher.setAAD(Buffer.from(purpose));
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
    return { ciphertext: Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), encrypted]), keyId };
  }

  decrypt(ciphertext: Buffer, keyId: string, purpose: string): Buffer {
    if (ciphertext.length < 29 || ciphertext[0] !== 1) throw new Error('Invalid encrypted envelope');
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.keys.key(keyId), ciphertext.subarray(1, 13));
      decipher.setAAD(Buffer.from(purpose));
      decipher.setAuthTag(ciphertext.subarray(13, 29));
      return Buffer.concat([decipher.update(ciphertext.subarray(29)), decipher.final()]);
    } catch {
      throw new Error('Encrypted envelope could not be opened');
    }
  }

  rotate(ciphertext: Buffer, keyId: string, purpose: string): EncryptedValue {
    return this.encrypt(this.decrypt(ciphertext, keyId, purpose), purpose);
  }
}
