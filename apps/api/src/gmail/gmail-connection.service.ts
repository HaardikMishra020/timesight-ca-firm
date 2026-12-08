import { ConflictException, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual, randomUUID } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { DatabaseService } from '../database/database.module';
import { EnvelopeService } from '../security/envelope';

type Flow = { state: string; actorId: string; expiresAt: number };

@Injectable()
export class GmailConnectionService {
  constructor(
    private readonly database: DatabaseService,
    private readonly envelope: EnvelopeService,
  ) {}

  private oauth() {
    const { GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret, GOOGLE_GMAIL_REDIRECT_URI: redirect } = process.env;
    if (!id || !secret || !redirect || !process.env.SESSION_SECRET) {
      throw new ServiceUnavailableException('Gmail connection is not configured');
    }
    return new OAuth2Client(id, secret, redirect);
  }

  private sign(flow: Flow) {
    const payload = Buffer.from(JSON.stringify(flow)).toString('base64url');
    const mac = createHmac('sha256', process.env.SESSION_SECRET!).update(payload).digest('base64url');
    return `${payload}.${mac}`;
  }

  private verify(cookie: string | undefined, state: string, actorId: string) {
    const [payload, signature, extra] = cookie?.split('.') ?? [];
    if (!payload || !signature || extra || !process.env.SESSION_SECRET)
      throw new UnauthorizedException('Invalid Gmail grant');
    const expected = createHmac('sha256', process.env.SESSION_SECRET).update(payload).digest();
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new UnauthorizedException('Invalid Gmail grant');
    }
    let flow: Flow;
    try {
      flow = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Flow;
    } catch {
      throw new UnauthorizedException('Invalid Gmail grant');
    }
    if (flow.state !== state || flow.actorId !== actorId || flow.expiresAt < Date.now()) {
      throw new UnauthorizedException('Invalid Gmail grant');
    }
  }

  begin(actorId: string) {
    const client = this.oauth();
    const flow = { state: randomBytes(32).toString('base64url'), actorId, expiresAt: Date.now() + 600_000 };
    return {
      url: client.generateAuthUrl({
        access_type: 'offline',
        prompt: 'consent',
        state: flow.state,
        scope: ['https://www.googleapis.com/auth/gmail.readonly'],
      }),
      cookie: this.sign(flow),
    };
  }

  async complete(code: string, state: string, cookie: string | undefined, actorId: string) {
    this.verify(cookie, state, actorId);
    const client = this.oauth();
    const { tokens } = await client.getToken(code);
    if (!tokens.access_token) throw new UnauthorizedException('Gmail grant did not include access');
    const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    if (!response.ok) throw new UnauthorizedException('Gmail profile could not be verified');
    const profile = (await response.json()) as { emailAddress?: string };
    const account = profile.emailAddress?.toLowerCase();
    if (!account) throw new UnauthorizedException('Gmail profile lacks an email address');
    const connection = await this.database.pool.connect();
    try {
      await connection.query('BEGIN');
      const existing = await connection.query<{
        id: string;
        google_account: string;
        refresh_token_ciphertext: Buffer | null;
      }>(
        'SELECT id,google_account,refresh_token_ciphertext FROM gmail_connections ORDER BY created_at LIMIT 1 FOR UPDATE',
      );
      if (existing.rowCount && existing.rows[0]!.google_account.toLowerCase() !== account) {
        throw new ConflictException('A different Gmail account is already configured');
      }
      if (!tokens.refresh_token && !existing.rows[0]?.refresh_token_ciphertext) {
        throw new UnauthorizedException('Gmail grant did not include offline access');
      }
      const sealed = tokens.refresh_token ? this.envelope.encrypt(tokens.refresh_token, `gmail:${account}`) : null;
      const id = existing.rows[0]?.id ?? randomUUID();
      await connection.query(
        `INSERT INTO gmail_connections(id,google_account,refresh_token_ciphertext,refresh_token_key_id,
          connected_at,connection_start_at,status) VALUES ($1,$2,$3,$4,now(),now(),'connected')
         ON CONFLICT(id) DO UPDATE SET refresh_token_ciphertext=COALESCE(EXCLUDED.refresh_token_ciphertext,gmail_connections.refresh_token_ciphertext),
          refresh_token_key_id=COALESCE(EXCLUDED.refresh_token_key_id,gmail_connections.refresh_token_key_id),
          connected_at=now(),status='connected',updated_at=now()`,
        [id, account, sealed?.ciphertext ?? null, sealed?.keyId ?? null],
      );
      await connection.query('COMMIT');
      return { id, googleAccount: account, status: 'connected' };
    } catch (error) {
      await connection.query('ROLLBACK');
      throw error;
    } finally {
      connection.release();
    }
  }

  async status() {
    const result = await this.database.pool.query(
      `SELECT id,google_account AS "googleAccount",status,connected_at AS "connectedAt",
        connection_start_at AS "connectionStartAt",last_sync_at AS "lastSyncAt" FROM gmail_connections
       ORDER BY created_at LIMIT 1`,
    );
    return result.rows[0] ?? { status: 'disconnected' };
  }

  async disconnect(actorId: string) {
    const result = await this.database.pool.query<{ id: string }>(
      `UPDATE gmail_connections SET refresh_token_ciphertext=NULL,refresh_token_key_id=NULL,
        status='disconnected',history_id=NULL,updated_at=now() WHERE status <> 'disconnected' RETURNING id`,
    );
    if (result.rows[0]) {
      await this.database.pool.query(
        `INSERT INTO entity_audit_log(id,entity_type,entity_id,action,actor_type,changed_by_id)
         VALUES ($1,'gmail_connection',$2,'disconnect','user',$3)`,
        [randomUUID(), result.rows[0].id, actorId],
      );
    }
    return { status: 'disconnected' };
  }
}
