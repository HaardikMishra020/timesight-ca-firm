import { createHmac, timingSafeEqual } from 'node:crypto';

type Session = { userId: string; expiresAt: number };

export function signSession(userId: string, secret: string, now = Date.now()): string {
  if (secret.length < 32) throw new Error('Session secret too short');
  const payload = Buffer.from(
    JSON.stringify({ userId, expiresAt: now + 8 * 60 * 60 * 1000 } satisfies Session),
  ).toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

export function verifySession(token: string | undefined, secret: string, now = Date.now()): Session | null {
  if (!token || secret.length < 32) return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra) return null;
  const expected = createHmac('sha256', secret).update(payload).digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<Session>;
    if (
      typeof parsed.userId !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(parsed.userId) ||
      typeof parsed.expiresAt !== 'number' ||
      parsed.expiresAt <= now
    )
      return null;
    return { userId: parsed.userId, expiresAt: parsed.expiresAt };
  } catch {
    return null;
  }
}
