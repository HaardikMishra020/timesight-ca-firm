import {
  ConflictException,
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { DatabaseService } from '../database/database.module';
import { EnvelopeService, purposes } from '../security/envelope';
import { GMAIL_API, GmailApi, GmailApiError } from './gmail-api';
import { PERMANENT_JOB_ERRORS } from './gmail-sync.service';

type Flow = { state: string; actorId: string; expiresAt: number };
type ExistingConnection = {
  id: string;
  google_account: string;
  refresh_token_ciphertext: Buffer | null;
  refresh_token_key_id: string | null;
  status: string;
};

/**
 * The read-only Gmail grant, separate from Google sign-in. Reconnecting keeps the history cursor
 * and connection start, so sync resumes from the last sync point; tokens are never returned.
 */
@Injectable()
export class GmailConnectionService {
  constructor(
    private readonly database: DatabaseService,
    private readonly envelope: EnvelopeService,
    @Inject(GMAIL_API) private readonly api: GmailApi,
  ) {}

  private secret() {
    const secret = process.env.SESSION_SECRET;
    if (!secret) throw new ServiceUnavailableException('Gmail connection is not configured');
    return secret;
  }

  private sign(flow: Flow) {
    const payload = Buffer.from(JSON.stringify(flow)).toString('base64url');
    return `${payload}.${createHmac('sha256', this.secret()).update(payload).digest('base64url')}`;
  }

  private verify(cookie: string | undefined, state: string | undefined, actorId: string) {
    const invalid = () => new UnauthorizedException('Invalid Gmail grant');
    const [payload, signature, extra] = cookie?.split('.') ?? [];
    if (!payload || !signature || extra || !state) throw invalid();
    const expected = createHmac('sha256', this.secret()).update(payload).digest();
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw invalid();
    let flow: Flow;
    try {
      flow = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Flow;
    } catch {
      throw invalid();
    }
    if (flow.state !== state || flow.actorId !== actorId || !(flow.expiresAt > Date.now())) throw invalid();
  }

  /** Google opens on the signed-in Admin's own account; they can still pick the firm mailbox. */
  async begin(actorId: string) {
    const flow = { state: randomBytes(32).toString('base64url'), actorId, expiresAt: Date.now() + 600_000 };
    const cookie = this.sign(flow);
    const actor = await this.database.pool.query<{ email: string }>('SELECT email FROM app_users WHERE id=$1', [
      actorId,
    ]);
    try {
      return { url: this.api.authorizationUrl(flow.state, actor.rows[0]?.email), cookie };
    } catch (error) {
      throw toHttp(error);
    }
  }

  async complete(code: string | undefined, state: string | undefined, cookie: string | undefined, actorId: string) {
    this.verify(cookie, state, actorId);
    if (!code) throw new UnauthorizedException('Invalid Gmail grant');
    let tokens: { accessToken: string; refreshToken?: string };
    let account: string;
    try {
      tokens = await this.api.exchangeCode(code);
      account = (await this.api.profile(tokens.accessToken)).emailAddress;
    } catch (error) {
      throw toHttp(error);
    }
    const connection = await this.database.pool.connect();
    try {
      await connection.query('BEGIN');
      const existing = (
        await connection.query<ExistingConnection>(
          `SELECT id,google_account,refresh_token_ciphertext,refresh_token_key_id,status
           FROM gmail_connections ORDER BY created_at LIMIT 1 FOR UPDATE`,
        )
      ).rows[0];
      if (existing && existing.google_account.toLowerCase() !== account) {
        throw new ConflictException('A different Gmail account is already configured');
      }
      if (!tokens.refreshToken && !existing?.refresh_token_ciphertext) {
        throw new UnauthorizedException('Gmail grant did not include offline access');
      }
      const sealed = tokens.refreshToken
        ? this.envelope.encrypt(tokens.refreshToken, purposes.gmailRefreshToken(account))
        : null;
      const id = existing?.id ?? randomUUID();
      if (existing) {
        await connection.query(
          `UPDATE gmail_connections SET
             refresh_token_ciphertext=COALESCE($2,refresh_token_ciphertext),
             refresh_token_key_id=COALESCE($3,refresh_token_key_id),
             connected_at=now(),status='connected',updated_at=now()
           WHERE id=$1`,
          [id, sealed?.ciphertext ?? null, sealed?.keyId ?? null],
        );
        await connection.query(
          `UPDATE gmail_message_jobs SET state='ready',attempts=0,available_at=now(),locked_at=NULL,updated_at=now()
           WHERE connection_id=$1 AND state='failed' AND NOT (last_error_code = ANY($2::text[]))`,
          [id, PERMANENT_JOB_ERRORS],
        );
      } else {
        await connection.query(
          `INSERT INTO gmail_connections(id,google_account,refresh_token_ciphertext,refresh_token_key_id,
             connected_at,connection_start_at,status)
           VALUES ($1,$2,$3,$4,now(),now(),'connected')`,
          [id, account, sealed!.ciphertext, sealed!.keyId],
        );
      }
      await connection.query(
        `INSERT INTO entity_audit_log(id,entity_type,entity_id,action,actor_type,changed_by_id,before_json,after_json)
         VALUES ($1,'gmail_connection',$2,$3,'user',$4,$5,$6)`,
        [
          randomUUID(),
          id,
          existing ? 'reconnect' : 'connect',
          actorId,
          existing ? JSON.stringify({ status: existing.status }) : null,
          JSON.stringify({ googleAccount: account, status: 'connected' }),
        ],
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

  /** Wipes the stored token and keeps the history cursor so a later reconnect resumes. */
  async disconnect(actorId: string) {
    const connection = await this.database.pool.connect();
    let revoke: string | undefined;
    try {
      await connection.query('BEGIN');
      const existing = (
        await connection.query<ExistingConnection>(
          `SELECT id,google_account,refresh_token_ciphertext,refresh_token_key_id,status
           FROM gmail_connections WHERE status <> 'disconnected' ORDER BY created_at LIMIT 1 FOR UPDATE`,
        )
      ).rows[0];
      if (existing) {
        if (existing.refresh_token_ciphertext && existing.refresh_token_key_id) {
          try {
            revoke = this.envelope
              .decrypt(
                existing.refresh_token_ciphertext,
                existing.refresh_token_key_id,
                purposes.gmailRefreshToken(existing.google_account),
              )
              .toString('utf8');
          } catch {
            revoke = undefined;
          }
        }
        await connection.query(
          `UPDATE gmail_connections SET refresh_token_ciphertext=NULL,refresh_token_key_id=NULL,
             status='disconnected',updated_at=now() WHERE id=$1`,
          [existing.id],
        );
        await connection.query(
          `INSERT INTO entity_audit_log(id,entity_type,entity_id,action,actor_type,changed_by_id,before_json,after_json)
           VALUES ($1,'gmail_connection',$2,'disconnect','user',$3,$4,$5)`,
          [
            randomUUID(),
            existing.id,
            actorId,
            JSON.stringify({ status: existing.status }),
            JSON.stringify({ status: 'disconnected' }),
          ],
        );
      }
      await connection.query('COMMIT');
    } catch (error) {
      await connection.query('ROLLBACK');
      throw error;
    } finally {
      connection.release();
    }
    if (revoke) await this.api.revoke(revoke);
    return { status: 'disconnected' };
  }
}

function toHttp(error: unknown) {
  if (!(error instanceof GmailApiError)) return error;
  if (error.code === 'GMAIL_NOT_CONFIGURED')
    return new ServiceUnavailableException('Gmail connection is not configured');
  if (error.code === 'GMAIL_UNAVAILABLE') return new ServiceUnavailableException('Gmail is unavailable; try again');
  return new UnauthorizedException('Gmail grant could not be verified');
}
