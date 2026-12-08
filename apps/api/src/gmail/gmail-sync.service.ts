import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../database/database.module';
import { EnvelopeService, purposes } from '../security/envelope';
import { ObjectStore, StorageError } from '../storage/object-store';
import { GMAIL_API, GmailApi, GmailApiError } from './gmail-api';

/** Jobs failed with these codes are not retried, even after a reconnect. */
export const PERMANENT_JOB_ERRORS = ['GMAIL_MESSAGE_GONE', 'GMAIL_MESSAGE_TOO_LARGE'];
export const MAX_JOB_ATTEMPTS = 6;
const PAGE_LIMIT = 100;
const STUCK_AFTER = "interval '15 minutes'";
const DISCOVERY_LOCK = 41270320;

type Connection = {
  id: string;
  google_account: string;
  refresh_token_ciphertext: Buffer;
  refresh_token_key_id: string;
  connection_start_at: Date;
  history_id: string | null;
};
type Job = { id: string; connection_id: string; gmail_message_id: string; attempts: number };
type JobError = { code: string; permanent: boolean; reauthorize: boolean };

export type DiscoveryResult = {
  status: 'not_connected' | 'reauthorization_required' | 'busy' | 'connected';
  queued: number;
  mode?: 'incremental' | 'rescan';
};

/**
 * Discovers new Gmail messages into durable jobs, then processes one job at a time: verify the
 * sender against active employees from metadata, and only then fetch and store the raw message.
 */
@Injectable()
export class GmailSyncService {
  constructor(
    private readonly database: DatabaseService,
    private readonly envelope: EnvelopeService,
    private readonly objects: ObjectStore,
    @Inject(GMAIL_API) private readonly api: GmailApi,
  ) {}

  private async connection(id?: string) {
    const result = await this.database.pool.query<Connection>(
      `SELECT id,google_account,refresh_token_ciphertext,refresh_token_key_id,connection_start_at,history_id
       FROM gmail_connections WHERE status='connected' AND refresh_token_ciphertext IS NOT NULL
         AND ($1::uuid IS NULL OR id=$1) ORDER BY created_at LIMIT 1`,
      [id ?? null],
    );
    return result.rows[0];
  }

  /** Exchanges the stored grant; an explicit OAuth rejection flags the connection for reauthorization. */
  private async access(connection: Connection) {
    const refreshToken = this.envelope
      .decrypt(
        connection.refresh_token_ciphertext,
        connection.refresh_token_key_id,
        purposes.gmailRefreshToken(connection.google_account),
      )
      .toString('utf8');
    try {
      return await this.api.accessToken(refreshToken);
    } catch (error) {
      if (error instanceof GmailApiError && error.code === 'GMAIL_REAUTHORIZATION_REQUIRED') {
        await this.flagReauthorization(connection.id);
      }
      throw error;
    }
  }

  private async flagReauthorization(connectionId: string) {
    await this.database.pool.query(
      `UPDATE gmail_connections SET status='reauthorization_required',updated_at=now()
       WHERE id=$1 AND status='connected'`,
      [connectionId],
    );
  }

  async discover(): Promise<DiscoveryResult> {
    const lock = await this.database.pool.connect();
    try {
      const acquired = await lock.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [DISCOVERY_LOCK]);
      if (!acquired.rows[0]?.ok) return { status: 'busy', queued: 0 };
      try {
        return await this.discoverLocked();
      } finally {
        await lock.query('SELECT pg_advisory_unlock($1)', [DISCOVERY_LOCK]);
      }
    } finally {
      lock.release();
    }
  }

  private async discoverLocked(): Promise<DiscoveryResult> {
    const connection = await this.connection();
    if (!connection) return { status: 'not_connected', queued: 0 };
    let token: string;
    try {
      token = await this.access(connection);
    } catch (error) {
      if (error instanceof GmailApiError && error.code === 'GMAIL_REAUTHORIZATION_REQUIRED') {
        return { status: 'reauthorization_required', queued: 0 };
      }
      throw error;
    }
    const baseline = (await this.api.profile(token)).historyId;
    const ids = new Set<string>();
    let cursor = connection.history_id;
    let mode: 'incremental' | 'rescan' = cursor ? 'incremental' : 'rescan';

    if (cursor) {
      let pageToken: string | undefined;
      for (let page = 0; ; page++) {
        if (page === PAGE_LIMIT) throw new GmailApiError('GMAIL_REQUEST_FAILED');
        const result = await this.api.history(token, cursor, pageToken);
        if (!result) {
          mode = 'rescan';
          break;
        }
        result.messageIds.forEach((id) => ids.add(id));
        pageToken = result.nextPageToken;
        if (!pageToken) {
          cursor = result.historyId;
          break;
        }
      }
    }
    if (mode === 'rescan') {
      // Gmail's `after:` takes epoch seconds; one second earlier keeps the boundary inclusive.
      const after = Math.floor(new Date(connection.connection_start_at).getTime() / 1000) - 1;
      let pageToken: string | undefined;
      for (let page = 0; ; page++) {
        if (page === PAGE_LIMIT) throw new GmailApiError('GMAIL_REQUEST_FAILED');
        const result = await this.api.listMessages(token, `after:${after}`, pageToken);
        result.messageIds.forEach((id) => ids.add(id));
        pageToken = result.nextPageToken;
        if (!pageToken) break;
      }
      cursor = baseline;
    }

    const client = await this.database.pool.connect();
    let queued = 0;
    try {
      await client.query('BEGIN');
      for (const messageId of ids) {
        const inserted = await client.query(
          `INSERT INTO gmail_message_jobs(id,connection_id,gmail_message_id,state)
           VALUES ($1,$2,$3,'ready') ON CONFLICT(connection_id,gmail_message_id) DO NOTHING`,
          [randomUUID(), connection.id, messageId],
        );
        queued += inserted.rowCount ?? 0;
      }
      await client.query('UPDATE gmail_connections SET history_id=$2,last_sync_at=now(),updated_at=now() WHERE id=$1', [
        connection.id,
        cursor,
      ]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return { status: 'connected', queued, mode };
  }

  /** Returns jobs abandoned by a crashed worker; ones out of attempts fail visibly. */
  async sweep() {
    const result = await this.database.pool.query(
      `UPDATE gmail_message_jobs SET
         state=CASE WHEN attempts >= $1 THEN 'failed' ELSE 'ready' END,
         last_error_code=CASE WHEN attempts >= $1 THEN 'GMAIL_JOB_STUCK' ELSE last_error_code END,
         locked_at=NULL,available_at=now(),updated_at=now()
       WHERE state='running' AND locked_at < now() - ${STUCK_AFTER}`,
      [MAX_JOB_ATTEMPTS],
    );
    return result.rowCount ?? 0;
  }

  /** Processes one ready job. Returns false when no job is ready for a connected mailbox. */
  async processOne(): Promise<boolean> {
    const claimed = await this.database.pool.query<Job>(
      `UPDATE gmail_message_jobs SET state='running',locked_at=now(),attempts=attempts+1,updated_at=now()
       WHERE id=(
         SELECT j.id FROM gmail_message_jobs j JOIN gmail_connections c ON c.id=j.connection_id
         WHERE j.state='ready' AND j.available_at <= now() AND c.status='connected'
         ORDER BY j.available_at,j.created_at FOR UPDATE OF j SKIP LOCKED LIMIT 1)
       RETURNING id,connection_id,gmail_message_id,attempts`,
    );
    const job = claimed.rows[0];
    if (!job) return false;
    let objectKey: string | undefined;
    try {
      await this.ingest(job, (key) => (objectKey = key));
      objectKey = undefined;
      await this.database.pool.query(
        "UPDATE gmail_message_jobs SET state='done',locked_at=NULL,last_error_code=NULL,updated_at=now() WHERE id=$1",
        [job.id],
      );
    } catch (error) {
      if (objectKey) await this.objects.delete(objectKey).catch(() => undefined);
      await this.fail(job, classifyJobError(error));
    }
    return true;
  }

  private async ingest(job: Job, stored: (key: string) => void) {
    const connection = await this.connection(job.connection_id);
    if (!connection) throw new GmailApiError('GMAIL_REAUTHORIZATION_REQUIRED');
    const token = await this.access(connection);
    const meta = await this.api.messageMetadata(token, job.gmail_message_id);
    if (!meta) throw new JobFailure('GMAIL_MESSAGE_GONE');
    const sender = senderAddress(meta.from);
    const employee = sender
      ? await this.database.pool.query<{ id: string }>(
          'SELECT id FROM employees WHERE lower(email)=lower($1) AND active=true',
          [sender],
        )
      : undefined;
    if (!employee?.rows[0]) return; // Not an active employee: store nothing about the message.
    const tombstone = await this.database.pool.query(
      'SELECT 1 FROM deleted_gmail_messages WHERE gmail_connection_id=$1 AND gmail_message_id=$2',
      [connection.id, job.gmail_message_id],
    );
    if (tombstone.rowCount) return; // An Admin deleted this email; a rescan must not bring it back.
    const sent = new Date(Number(meta.internalDate));
    if (!meta.internalDate || Number.isNaN(sent.getTime())) throw new JobFailure('GMAIL_DATE_INVALID');
    const raw = await this.api.messageRaw(token, job.gmail_message_id);
    if (!raw) throw new JobFailure('GMAIL_MESSAGE_GONE');
    const object = await this.objects.put(raw, 'message/rfc822');
    stored(object.key);
    const inserted = await this.database.pool.query(
      `INSERT INTO emails(id,gmail_connection_id,gmail_message_id,employee_id,sent_at,subject,body_text,
         raw_object_key,raw_sha256,raw_size_bytes,status)
       SELECT $1,$2,$3,$4,$5,$6,NULL,$7,$8,$9,'queued'
       WHERE NOT EXISTS (SELECT 1 FROM deleted_gmail_messages d WHERE d.gmail_connection_id=$2::uuid AND d.gmail_message_id=$3::text)
       ON CONFLICT(gmail_connection_id,gmail_message_id) DO NOTHING RETURNING id`,
      [
        randomUUID(),
        connection.id,
        job.gmail_message_id,
        employee.rows[0].id,
        sent,
        meta.subject,
        object.key,
        object.sha256,
        object.size,
      ],
    );
    if (!inserted.rowCount) await this.objects.delete(object.key);
  }

  private async fail(job: Job, error: JobError) {
    if (error.reauthorize) {
      // The mailbox needs the owner, not a retry: park the job without spending an attempt.
      await this.flagReauthorization(job.connection_id);
      await this.database.pool.query(
        `UPDATE gmail_message_jobs SET state='ready',attempts=greatest(attempts-1,0),last_error_code=$2,
           locked_at=NULL,available_at=now(),updated_at=now() WHERE id=$1`,
        [job.id, error.code],
      );
      return;
    }
    const retry = !error.permanent && job.attempts < MAX_JOB_ATTEMPTS;
    await this.database.pool.query(
      `UPDATE gmail_message_jobs SET state=$2,last_error_code=$3,locked_at=NULL,
         available_at=now()+($4::integer * interval '1 second'),updated_at=now() WHERE id=$1`,
      [job.id, retry ? 'ready' : 'failed', error.code, Math.min(3600, 30 * 2 ** job.attempts)],
    );
  }

  /** Counts only: no message IDs, senders or content. */
  async health() {
    const [connection, jobs, failures, emails] = await Promise.all([
      this.database.pool.query(
        `SELECT status,last_sync_at AS "lastSyncAt",connected_at AS "connectedAt" FROM gmail_connections
         ORDER BY created_at LIMIT 1`,
      ),
      this.database.pool.query<{ state: string; count: number; oldest_seconds: number | null }>(
        `SELECT state,count(*)::int AS count,
           extract(epoch FROM now()-min(CASE WHEN state='running' THEN locked_at ELSE available_at END))::int
             AS oldest_seconds
         FROM gmail_message_jobs GROUP BY state`,
      ),
      this.database.pool.query<{ code: string; count: number }>(
        `SELECT last_error_code AS code,count(*)::int AS count FROM gmail_message_jobs
         WHERE state='failed' GROUP BY last_error_code ORDER BY count DESC`,
      ),
      this.database.pool.query<{ status: string; count: number }>(
        'SELECT status,count(*)::int AS count FROM emails GROUP BY status',
      ),
    ]);
    const byState = Object.fromEntries(jobs.rows.map((row) => [row.state, row.count]));
    const oldestReady = jobs.rows.find((row) => row.state === 'ready')?.oldest_seconds ?? null;
    const oldestRunning = jobs.rows.find((row) => row.state === 'running')?.oldest_seconds ?? null;
    return {
      connection: connection.rows[0] ?? { status: 'disconnected' },
      jobs: {
        ready: byState.ready ?? 0,
        running: byState.running ?? 0,
        done: byState.done ?? 0,
        failed: byState.failed ?? 0,
        oldestReadySeconds: oldestReady,
        stuck: oldestRunning !== null && oldestRunning > 15 * 60,
      },
      failures: failures.rows,
      emails: Object.fromEntries(emails.rows.map((row) => [row.status, row.count])),
    };
  }
}

class JobFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

function classifyJobError(error: unknown): JobError {
  if (error instanceof JobFailure) {
    return { code: error.code, permanent: PERMANENT_JOB_ERRORS.includes(error.code), reauthorize: false };
  }
  if (error instanceof GmailApiError) {
    return { code: error.code, permanent: false, reauthorize: error.code === 'GMAIL_REAUTHORIZATION_REQUIRED' };
  }
  if (error instanceof StorageError) {
    const permanent = error.code === 'STORAGE_TOO_LARGE' || error.code === 'STORAGE_UNSUPPORTED_TYPE';
    return { code: permanent ? 'GMAIL_MESSAGE_TOO_LARGE' : error.code, permanent, reauthorize: false };
  }
  return { code: 'GMAIL_JOB_FAILED', permanent: false, reauthorize: false };
}

/** The address inside `Name <address>`, or the bare header value. */
export function senderAddress(from: string) {
  const address = (from.match(/<([^<>]+)>\s*$/)?.[1] ?? from).trim().toLowerCase();
  return /^[^\s@<>]+@[^\s@<>]+$/.test(address) ? address : null;
}
