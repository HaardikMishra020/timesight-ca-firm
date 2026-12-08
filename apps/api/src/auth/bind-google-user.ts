import type { Pool } from 'pg';
import { UnauthorizedException } from '@nestjs/common';

export type GoogleIdentity = { sub: string; email: string; emailVerified: boolean };

/** Only an allow-listed, verified email may bind to an immutable Google subject. */
export async function bindGoogleUser(pool: Pool, identity: GoogleIdentity): Promise<string> {
  if (!identity.emailVerified || !identity.sub || !identity.email)
    throw new UnauthorizedException('Unverified Google identity');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query<{ id: string; google_sub: string | null }>(
      'SELECT id,google_sub FROM app_users WHERE lower(email) = lower($1) AND active = true FOR UPDATE',
      [identity.email],
    );
    if (found.rowCount !== 1) throw new UnauthorizedException('Account is not allow-listed');
    const user = found.rows[0]!;
    if (user.google_sub && user.google_sub !== identity.sub)
      throw new UnauthorizedException('Google account does not match');
    if (!user.google_sub) {
      await client.query('UPDATE app_users SET google_sub = $2, updated_at = now() WHERE id = $1', [
        user.id,
        identity.sub,
      ]);
    }
    await client.query('COMMIT');
    return user.id;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
