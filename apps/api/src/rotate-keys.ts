import { Pool } from 'pg';
import { loadConfig } from './config';
import { EnvelopeService, EnvironmentKeyProvider } from './security/envelope';
import { rotateStoredSecrets } from './security/rotate-secrets';

/**
 * Re-encrypts stored secrets under ACTIVE_KEY_ID. Keep the previous key in ENCRYPTION_KEYS_JSON
 * until this reports success, then remove it.
 */
async function main() {
  const config = loadConfig();
  if (!config.DATABASE_URL) throw Object.assign(new Error('DATABASE_URL is required'), { code: 'NO_DATABASE' });
  const pool = new Pool({ connectionString: config.DATABASE_URL });
  try {
    const result = await rotateStoredSecrets(pool, new EnvelopeService(new EnvironmentKeyProvider()));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  const code = error instanceof Error && 'code' in error ? String(error.code) : 'ROTATION_FAILED';
  process.stderr.write(`Key rotation failed: ${code}\n`);
  process.exitCode = 1;
});
