import { z } from 'zod';

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  DATABASE_URL: z.url().startsWith('postgres://').optional(),
  FIRM_TIMEZONE: z.string().default('Asia/Kolkata'),
  FINANCIAL_YEAR_START_MONTH: z.coerce.number().int().min(1).max(12).default(4),
  CONFIDENCE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.85),
  FRONTEND_ORIGIN: z.url().default('http://localhost:3000'),
  DEMO_MODE: z.enum(['true', 'false']).default('false'),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REDIRECT_URI: z.url().optional(),
  GOOGLE_GMAIL_REDIRECT_URI: z.url().optional(),
  SESSION_SECRET: z.string().min(32).optional(),
  ACTIVE_KEY_ID: z.string().optional(),
  ENCRYPTION_KEYS_JSON: z.string().optional(),
  OBJECT_STORE_DIR: z.string().optional(),
});

export type AppConfig = z.infer<typeof configSchema>;

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): AppConfig {
  const config = configSchema.parse(environment);
  try {
    new Intl.DateTimeFormat('en', { timeZone: config.FIRM_TIMEZONE });
  } catch {
    throw new Error(`Invalid FIRM_TIMEZONE: ${config.FIRM_TIMEZONE}`);
  }
  if (config.NODE_ENV === 'production' && !config.DATABASE_URL) {
    throw new Error('DATABASE_URL is required in production');
  }
  if (config.NODE_ENV === 'production' && config.DEMO_MODE === 'true') {
    throw new Error('DEMO_MODE cannot be enabled in production');
  }
  if (config.DEMO_MODE === 'true' && !config.SESSION_SECRET) {
    throw new Error('SESSION_SECRET is required for demo mode');
  }
  if (
    config.NODE_ENV === 'production' &&
    (!config.GOOGLE_CLIENT_ID || !config.GOOGLE_CLIENT_SECRET || !config.GOOGLE_REDIRECT_URI || !config.SESSION_SECRET)
  ) {
    throw new Error('Google OAuth and session credentials are required in production');
  }
  if (config.NODE_ENV === 'production' && (!config.ACTIVE_KEY_ID || !config.ENCRYPTION_KEYS_JSON)) {
    throw new Error('Encryption key configuration is required in production');
  }
  if (config.NODE_ENV === 'production' && !config.OBJECT_STORE_DIR) {
    throw new Error('Object storage is required in production');
  }
  return config;
}
