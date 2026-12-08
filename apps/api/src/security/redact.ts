const SENSITIVE_WORDS = new Set([
  'token',
  'secret',
  'password',
  'passphrase',
  'ciphertext',
  'apikey',
  'authorization',
  'cookie',
  'pan',
  'gstin',
  'raw',
  'body',
  'credential',
  'credentials',
]);

/** Splits camelCase and snake/kebab keys into words so `companyName` is not mistaken for `pan`. */
function isSensitiveKey(key: string) {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return words.some((word, index) => SENSITIVE_WORDS.has(word) || (word === 'api' && words[index + 1] === 'key'));
}

export const REDACTED = '[REDACTED]';

/**
 * Returns a copy safe for audit JSON or logs: values under sensitive keys and any Buffer are
 * replaced. Use it as a guard around metadata, not as permission to pass secrets in.
 */
export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > 8) return REDACTED;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, depth + 1));
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        isSensitiveKey(key) && typeof item !== 'boolean' ? REDACTED : redactSecrets(item, depth + 1),
      ]),
    );
  }
  return value;
}
