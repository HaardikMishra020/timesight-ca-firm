import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { DatabaseService } from '../database/database.module';
import { EnvelopeService } from '../security/envelope';
import { ObjectStore } from '../storage/object-store';

type Connection = {
  id: string;
  google_account: string;
  refresh_token_ciphertext: Buffer;
  refresh_token_key_id: string;
  connection_start_at: Date;
  history_id: string | null;
};
type Job = { id: string; connection_id: string; gmail_message_id: string; attempts: number };

@Injectable()
export class GmailSyncService {
  constructor(
    private readonly database: DatabaseService,
    private readonly envelope: EnvelopeService,
    private readonly objects: ObjectStore,
  ) {}

  private async access(connection: Connection) {
    const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET);
    client.setCredentials({
      refresh_token: this.envelope
        .decrypt(
          connection.refresh_token_ciphertext,
          connection.refresh_token_key_id,
          `gmail:${connection.google_account}`,
        )
        .toString('utf8'),
    });
    try {
      const token = await client.getAccessToken();
      if (!token.token) throw new Error('Missing token');
      return token.token;
    } catch {
      await this.database.pool.query(
        "UPDATE gmail_connections SET status='reauthorization_required',updated_at=now() WHERE id=$1",
        [connection.id],
      );
      throw new Error('GMAIL_REAUTHORIZATION_REQUIRED');
    }
  }

  private async gmail(token: string, path: string) {
    const response = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (response.status === 404) return null;
    if (response.status === 401) throw new Error('GMAIL_REAUTHORIZATION_REQUIRED');
    if (!response.ok) throw new Error('GMAIL_REQUEST_FAILED');
    return response.json() as Promise<Record<string, unknown>>;
  }

  private async connection(id?: string) {
    const result = await this.database.pool.query<Connection>(
      `SELECT id,google_account,refresh_token_ciphertext,refresh_token_key_id,connection_start_at,history_id
       FROM gmail_connections WHERE status='connected' AND refresh_token_ciphertext IS NOT NULL
         AND ($1::uuid IS NULL OR id=$1) ORDER BY created_at LIMIT 1`,
      [id ?? null],
    );
    return result.rows[0];
  }

  async discover() {
    const connection = await this.connection();
    if (!connection) return { queued: 0, status: 'not_connected' };
    const token = await this.access(connection);
    const profile = await this.gmail(token, 'profile');
    const baseline = String(profile?.historyId ?? '');
    const ids = new Set<string>();
    let history = connection.history_id;
    let rescan = !history;
    if (history) {
      let pageToken: string | undefined;
      for (let page = 0; page < 100; page++) {
        const params = new URLSearchParams({ startHistoryId: history });
        if (pageToken) params.set('pageToken', pageToken);
        const data = await this.gmail(token, `history?${params}`);
        if (!data) {
          rescan = true;
          break;
        }
        for (const event of (data.history ?? []) as Array<{ messagesAdded?: Array<{ message?: { id?: string } }> }>) {
          for (const item of event.messagesAdded ?? []) if (item.message?.id) ids.add(item.message.id);
        }
        pageToken = typeof data.nextPageToken === 'string' ? data.nextPageToken : undefined;
        if (!pageToken) {
          history = String(data.historyId ?? baseline);
          break;
        }
        if (page === 99) throw new Error('GMAIL_PAGE_LIMIT');
      }
    }
    if (rescan) {
      const after = Math.floor(new Date(connection.connection_start_at).getTime() / 1000) - 1;
      let pageToken: string | undefined;
      for (let page = 0; page < 100; page++) {
        const params = new URLSearchParams({ q: `after:${after}`, maxResults: '500' });
        if (pageToken) params.set('pageToken', pageToken);
        const data = await this.gmail(token, `messages?${params}`);
        for (const item of (data?.messages ?? []) as Array<{ id?: string }>) if (item.id) ids.add(item.id);
        pageToken = typeof data?.nextPageToken === 'string' ? data.nextPageToken : undefined;
        if (!pageToken) break;
        if (page === 99) throw new Error('GMAIL_PAGE_LIMIT');
      }
      history = baseline;
    }
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      for (const messageId of ids)
        await client.query(
          `INSERT INTO gmail_message_jobs(id,connection_id,gmail_message_id,state)
         VALUES ($1,$2,$3,'ready') ON CONFLICT(connection_id,gmail_message_id) DO NOTHING`,
          [randomUUID(), connection.id, messageId],
        );
      await client.query('UPDATE gmail_connections SET history_id=$2,last_sync_at=now(),updated_at=now() WHERE id=$1', [
        connection.id,
        history,
      ]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return { queued: ids.size, status: 'connected' };
  }

  async sweep() {
    await this.database.pool
      .query(`UPDATE gmail_message_jobs SET state='ready',locked_at=NULL,available_at=now(),updated_at=now()
      WHERE state='running' AND locked_at < now() - interval '15 minutes'`);
  }

  async processOne() {
    const claimed = await this.database.pool.query<Job>(
      `UPDATE gmail_message_jobs SET state='running',locked_at=now(),attempts=attempts+1,updated_at=now()
       WHERE id=(SELECT id FROM gmail_message_jobs WHERE state='ready' AND available_at <= now()
         ORDER BY available_at,created_at FOR UPDATE SKIP LOCKED LIMIT 1)
       RETURNING id,connection_id,gmail_message_id,attempts`,
    );
    const job = claimed.rows[0];
    if (!job) return false;
    let objectKey: string | undefined;
    try {
      const connection = await this.connection(job.connection_id);
      if (!connection) throw new Error('GMAIL_NOT_CONNECTED');
      const token = await this.access(connection);
      const meta = await this.gmail(token, `messages/${encodeURIComponent(job.gmail_message_id)}?format=metadata`);
      if (!meta) throw new Error('GMAIL_MESSAGE_GONE');
      const headers = (meta.payload as { headers?: Array<{ name: string; value: string }> } | undefined)?.headers ?? [];
      const from = headers.find((h) => h.name.toLowerCase() === 'from')?.value ?? '';
      const sender = (from.match(/<([^>]+)>/)?.[1] ?? from).trim().toLowerCase();
      const employee = await this.database.pool.query<{ id: string }>(
        'SELECT id FROM employees WHERE lower(email)=lower($1) AND active=true',
        [sender],
      );
      if (!employee.rows[0]) {
        await this.database.pool.query("UPDATE gmail_message_jobs SET state='done',updated_at=now() WHERE id=$1", [
          job.id,
        ]);
        return true;
      }
      const raw = await this.gmail(token, `messages/${encodeURIComponent(job.gmail_message_id)}?format=raw`);
      if (!raw || typeof raw.raw !== 'string') throw new Error('GMAIL_RAW_MISSING');
      const stored = await this.objects.put(Buffer.from(raw.raw, 'base64url'), 'message/rfc822');
      objectKey = stored.key;
      const subject = headers.find((h) => h.name.toLowerCase() === 'subject')?.value ?? null;
      const sent = new Date(Number(meta.internalDate));
      if (Number.isNaN(sent.getTime())) throw new Error('GMAIL_DATE_INVALID');
      const inserted = await this.database.pool.query(
        `INSERT INTO emails(id,gmail_connection_id,gmail_message_id,employee_id,sent_at,subject,body_text,raw_object_key,status)
         VALUES ($1,$2,$3,$4,$5,$6,NULL,$7,'queued')
         ON CONFLICT(gmail_connection_id,gmail_message_id) DO NOTHING RETURNING id`,
        [randomUUID(), connection.id, job.gmail_message_id, employee.rows[0].id, sent, subject, objectKey],
      );
      if (!inserted.rowCount) await this.objects.delete(objectKey);
      objectKey = undefined;
      await this.database.pool.query("UPDATE gmail_message_jobs SET state='done',updated_at=now() WHERE id=$1", [
        job.id,
      ]);
      return true;
    } catch (error) {
      if (objectKey) await this.objects.delete(objectKey).catch(() => undefined);
      const code = error instanceof Error && /^GMAIL_[A-Z_]+$/.test(error.message) ? error.message : 'GMAIL_JOB_FAILED';
      const retry = job.attempts < 6 && code !== 'GMAIL_MESSAGE_GONE';
      await this.database.pool.query(
        `UPDATE gmail_message_jobs SET state=$2,last_error_code=$3,locked_at=NULL,
          available_at=now()+($4::integer * interval '1 second'),updated_at=now() WHERE id=$1`,
        [job.id, retry ? 'ready' : 'failed', code, Math.min(3600, 30 * 2 ** job.attempts)],
      );
      return true;
    }
  }
}
