import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { Pool } from 'pg';
import { DatabaseService } from '../src/database/database.module';
import { deleteEmail } from '../src/emails/delete-email';
import { GmailApiError } from '../src/gmail/gmail-api';
import { GmailConnectionService } from '../src/gmail/gmail-connection.service';
import { GmailSyncService, MAX_JOB_ATTEMPTS } from '../src/gmail/gmail-sync.service';
import { EnvelopeService, EnvironmentKeyProvider, purposes } from '../src/security/envelope';
import { LocalObjectStore, ObjectStore, StorageError, StoredObject } from '../src/storage/object-store';
import { RecordedGmail } from './fakes/recorded-gmail';

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

/** Wraps the local store so a test can inject a storage failure for the next write. */
class FlakyStore extends ObjectStore {
  nextPutError?: StorageError;
  constructor(private readonly inner: LocalObjectStore) {
    super();
  }
  async put(bytes: Buffer, mimeType: string): Promise<StoredObject> {
    const error = this.nextPutError;
    this.nextPutError = undefined;
    if (error) throw error;
    return this.inner.put(bytes, mimeType);
  }
  get(key: string) {
    return this.inner.get(key);
  }
  delete(key: string) {
    return this.inner.delete(key);
  }
}

integration('Gmail connection, discovery and worker on PostgreSQL (recorded responses)', () => {
  const secret = 'gmail-integration-session-secret-at-least-32-chars';
  const envelope = new EnvelopeService(
    new EnvironmentKeyProvider({
      ACTIVE_KEY_ID: 'k1',
      ENCRYPTION_KEYS_JSON: JSON.stringify({ k1: randomBytes(32).toString('base64') }),
    }),
  );
  const ids = { admin: randomUUID(), employee: randomUUID(), removed: randomUUID() };
  const emails = {
    employee: `${ids.employee}@example.test`,
    removed: `${ids.removed}@example.test`,
  };
  const priorSecret = process.env.SESSION_SECRET;
  let pool: Pool;
  let directory: string;
  let gmail: RecordedGmail;
  let store: FlakyStore;
  let connections: GmailConnectionService;
  let sync: GmailSyncService;
  let connectionId: string;

  const jobs = async () =>
    (
      await pool.query<{ gmail_message_id: string; state: string; attempts: number; last_error_code: string | null }>(
        'SELECT gmail_message_id,state,attempts,last_error_code FROM gmail_message_jobs ORDER BY gmail_message_id',
      )
    ).rows;
  const job = async (id: string) => (await jobs()).find((row) => row.gmail_message_id === id);
  const drain = async () => {
    let processed = 0;
    while (await sync.processOne()) processed += 1;
    return processed;
  };
  const objectFiles = async () => {
    const shards = await readdir(directory).catch(() => [] as string[]);
    const files = await Promise.all(shards.map((shard) => readdir(join(directory, shard))));
    return files.flat();
  };
  const connect = async (code: string) => {
    const flow = await connections.begin(ids.admin);
    const state = new URL(flow.url).searchParams.get('state')!;
    return connections.complete(code, state, flow.cookie, ids.admin);
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const existing = await pool.query('SELECT 1 FROM gmail_connections');
    if (existing.rowCount) throw new Error('timesight_test must have no gmail_connections before this suite');
    process.env.SESSION_SECRET = secret;
    directory = await mkdtemp(join(tmpdir(), 'timesight-objects-'));
    const database = { pool } as DatabaseService;
    gmail = new RecordedGmail();
    store = new FlakyStore(new LocalObjectStore(envelope, directory));
    connections = new GmailConnectionService(database, envelope, gmail);
    sync = new GmailSyncService(database, envelope, store, gmail);
    await pool.query('INSERT INTO app_users(id,email,active) VALUES ($1,$2,true)', [ids.admin, `${ids.admin}@x.test`]);
    await pool.query("INSERT INTO app_user_roles(user_id,role) VALUES ($1,'admin')", [ids.admin]);
    await pool.query('INSERT INTO employees(id,name,email,active) VALUES ($1,$2,$3,true),($4,$5,$6,false)', [
      ids.employee,
      'Active Employee',
      emails.employee,
      ids.removed,
      'Removed Employee',
      emails.removed,
    ]);
  });

  afterAll(async () => {
    process.env.SESSION_SECRET = priorSecret;
    if (pool) {
      await pool.query('DELETE FROM emails WHERE employee_id = ANY($1::uuid[])', [[ids.employee, ids.removed]]);
      await pool.query('DELETE FROM gmail_message_jobs');
      await pool.query('DELETE FROM deleted_gmail_messages WHERE deleted_by_id=$1', [ids.admin]);
      await pool.query(
        "DELETE FROM object_deletions WHERE reason='email_deleted' AND email_id NOT IN (SELECT id FROM emails)",
      );
      await pool.query("DELETE FROM entity_audit_log WHERE entity_type='email' AND changed_by_id=$1", [ids.admin]);
      await pool.query("DELETE FROM entity_audit_log WHERE entity_type='gmail_connection'");
      await pool.query('DELETE FROM gmail_connections');
      await pool.query('DELETE FROM employees WHERE id = ANY($1::uuid[])', [[ids.employee, ids.removed]]);
      await pool.query('DELETE FROM app_user_roles WHERE user_id=$1', [ids.admin]);
      await pool.query('DELETE FROM app_users WHERE id=$1', [ids.admin]);
      await pool.end();
    }
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  test('connect rejects a forged or mismatched state and stores nothing', async () => {
    const flow = await connections.begin(ids.admin);
    expect(new URL(flow.url).searchParams.get('login_hint')).toBe(`${ids.admin}@x.test`);
    await expect(connections.complete('code', 'wrong-state', flow.cookie, ids.admin)).rejects.toThrow(
      UnauthorizedException,
    );
    const state = new URL(flow.url).searchParams.get('state')!;
    await expect(connections.complete('code', state, flow.cookie, randomUUID())).rejects.toThrow(UnauthorizedException);
    await expect(connections.complete('code', state, `${flow.cookie}x`, ids.admin)).rejects.toThrow(
      UnauthorizedException,
    );
    expect((await pool.query('SELECT 1 FROM gmail_connections')).rowCount).toBe(0);
    expect(gmail.calls).toEqual([]);
  });

  test('connect encrypts the refresh token, audits, and never returns it', async () => {
    const result = await connect('first');
    connectionId = result.id;
    expect(result).toEqual({ id: connectionId, googleAccount: gmail.account, status: 'connected' });
    const row = (
      await pool.query<{ refresh_token_ciphertext: Buffer; refresh_token_key_id: string; history_id: string | null }>(
        'SELECT refresh_token_ciphertext,refresh_token_key_id,history_id FROM gmail_connections WHERE id=$1',
        [connectionId],
      )
    ).rows[0]!;
    expect(row.refresh_token_key_id).toBe('k1');
    expect(row.refresh_token_ciphertext.includes(Buffer.from('refresh-token-1'))).toBe(false);
    expect(
      envelope.decrypt(row.refresh_token_ciphertext, 'k1', purposes.gmailRefreshToken(gmail.account)).toString(),
    ).toBe('refresh-token-1');
    const status = await connections.status();
    expect(JSON.stringify(status)).not.toMatch(/refresh|ciphertext|token/i);
    const audit = await pool.query(
      "SELECT action,after_json FROM entity_audit_log WHERE entity_id=$1 AND entity_type='gmail_connection'",
      [connectionId],
    );
    expect(audit.rows).toEqual([
      { action: 'connect', after_json: { googleAccount: gmail.account, status: 'connected' } },
    ]);
  });

  test('a different Gmail account cannot replace the configured one', async () => {
    gmail.account = 'someone-else@example.test';
    await expect(connect('other')).rejects.toThrow(ConflictException);
    gmail.account = 'owner@example.test';
  });

  test('first discovery rescans from connection start and queues each message once', async () => {
    gmail.add('m1', { from: `Active Employee <${emails.employee}>` });
    gmail.add('m2', { from: emails.removed });
    gmail.add('m3', { from: 'stranger@example.test' });
    const result = await sync.discover();
    expect(result).toEqual({ status: 'connected', queued: 3, mode: 'rescan' });
    expect(gmail.calls.some((call) => call.startsWith('listMessages:after:'))).toBe(true);
    const connection = await pool.query('SELECT history_id,last_sync_at FROM gmail_connections WHERE id=$1', [
      connectionId,
    ]);
    expect(connection.rows[0].history_id).toBe('100');
    expect(connection.rows[0].last_sync_at).not.toBeNull();
  });

  test('only an active employee message is stored; others are never fetched raw', async () => {
    gmail.calls = [];
    expect(await drain()).toBe(3);
    expect(gmail.calls.filter((call) => call.startsWith('raw:'))).toEqual(['raw:m1']);
    const stored = await pool.query<{
      gmail_message_id: string;
      status: string;
      body_text: string | null;
      raw_object_key: string;
      raw_sha256: Buffer;
      raw_size_bytes: number;
    }>('SELECT gmail_message_id,status,body_text,raw_object_key,raw_sha256,raw_size_bytes FROM emails');
    expect(stored.rows.map((row) => row.gmail_message_id)).toEqual(['m1']);
    const email = stored.rows[0]!;
    expect(email).toMatchObject({
      status: 'queued',
      body_text: null,
      raw_size_bytes: gmail.messages.get('m1')!.raw.length,
    });
    expect((await store.get(email.raw_object_key)).equals(gmail.messages.get('m1')!.raw)).toBe(true);
    expect(email.raw_sha256).toHaveLength(32);
    expect((await jobs()).every((row) => row.state === 'done')).toBe(true);
    expect(await objectFiles()).toHaveLength(1);
  });

  test('duplicate delivery produces one email and no orphaned object', async () => {
    gmail.historyId = '110';
    gmail.add('m4', { from: emails.employee });
    gmail.pendingHistory = ['m1', 'm4'];
    expect(await sync.discover()).toEqual({ status: 'connected', queued: 1, mode: 'incremental' });
    expect(gmail.calls).toContain('history:100');
    await pool.query("UPDATE gmail_message_jobs SET state='ready' WHERE gmail_message_id='m1'");
    expect(await drain()).toBe(2);
    const stored = await pool.query('SELECT gmail_message_id FROM emails ORDER BY gmail_message_id');
    expect(stored.rows.map((row) => row.gmail_message_id)).toEqual(['m1', 'm4']);
    expect(await objectFiles()).toHaveLength(2);
  });

  test('a transient Gmail failure retries with backoff and stores nothing', async () => {
    gmail.historyId = '120';
    gmail.add('m5', { from: emails.employee });
    gmail.pendingHistory = ['m5'];
    await sync.discover();
    gmail.failures.messageRaw = [new GmailApiError('GMAIL_UNAVAILABLE')];
    expect(await drain()).toBe(1);
    expect(await job('m5')).toMatchObject({ state: 'ready', attempts: 1, last_error_code: 'GMAIL_UNAVAILABLE' });
    const delayed = await pool.query(
      "SELECT available_at > now() AS later FROM gmail_message_jobs WHERE gmail_message_id='m5'",
    );
    expect(delayed.rows[0].later).toBe(true);
    expect((await pool.query("SELECT 1 FROM emails WHERE gmail_message_id='m5'")).rowCount).toBe(0);
    await pool.query("UPDATE gmail_message_jobs SET available_at=now() WHERE gmail_message_id='m5'");
    expect(await drain()).toBe(1);
    expect(await job('m5')).toMatchObject({ state: 'done', last_error_code: null });
  });

  test('storage failure retries; an oversized message fails permanently', async () => {
    gmail.historyId = '130';
    gmail.add('m6', { from: emails.employee });
    gmail.add('m7', { from: emails.employee });
    gmail.pendingHistory = ['m6', 'm7'];
    await sync.discover();
    store.nextPutError = new StorageError('STORAGE_UNAVAILABLE');
    await sync.processOne();
    store.nextPutError = new StorageError('STORAGE_TOO_LARGE');
    await sync.processOne();
    expect(await job('m6')).toMatchObject({ state: 'ready', last_error_code: 'STORAGE_UNAVAILABLE' });
    expect(await job('m7')).toMatchObject({ state: 'failed', last_error_code: 'GMAIL_MESSAGE_TOO_LARGE' });
    expect((await pool.query("SELECT 1 FROM emails WHERE gmail_message_id IN ('m6','m7')")).rowCount).toBe(0);
    await pool.query("UPDATE gmail_message_jobs SET available_at=now() WHERE gmail_message_id='m6'");
    await drain();
    expect(await job('m6')).toMatchObject({ state: 'done' });
  });

  test('a message deleted from Gmail fails permanently without retries', async () => {
    gmail.historyId = '140';
    gmail.pendingHistory = ['gone'];
    await sync.discover();
    await drain();
    expect(await job('gone')).toMatchObject({ state: 'failed', attempts: 1, last_error_code: 'GMAIL_MESSAGE_GONE' });
  });

  test('a revoked token parks jobs without spending attempts and flags the connection', async () => {
    gmail.historyId = '150';
    gmail.add('m8', { from: emails.employee });
    gmail.pendingHistory = ['m8'];
    await sync.discover();
    gmail.refreshTokenRevoked = true;
    expect(await sync.processOne()).toBe(true);
    expect(await job('m8')).toMatchObject({
      state: 'ready',
      attempts: 0,
      last_error_code: 'GMAIL_REAUTHORIZATION_REQUIRED',
    });
    expect((await connections.status()).status).toBe('reauthorization_required');
    expect(await sync.processOne()).toBe(false);
    expect(await sync.discover()).toEqual({ status: 'not_connected', queued: 0 });
  });

  test('a network fault while refreshing the token does not demand reauthorization', async () => {
    await pool.query("UPDATE gmail_connections SET status='connected' WHERE id=$1", [connectionId]);
    gmail.refreshTokenRevoked = false;
    gmail.failures.accessToken = [new GmailApiError('GMAIL_UNAVAILABLE')];
    await expect(sync.discover()).rejects.toThrow('GMAIL_UNAVAILABLE');
    expect((await connections.status()).status).toBe('connected');
    gmail.refreshTokenRevoked = true;
    expect(await sync.discover()).toEqual({ status: 'reauthorization_required', queued: 0 });
    expect((await connections.status()).status).toBe('reauthorization_required');
  });

  test('reconnect resumes from the last sync point and re-queues retryable failed jobs', async () => {
    await pool.query(
      "UPDATE gmail_message_jobs SET state='failed',last_error_code='GMAIL_UNAVAILABLE',attempts=6 WHERE gmail_message_id='m8'",
    );
    gmail.issueRefreshToken = false;
    const result = await connect('second');
    expect(result.status).toBe('connected');
    const row = await pool.query<{ history_id: string; refresh_token_ciphertext: Buffer }>(
      'SELECT history_id,refresh_token_ciphertext FROM gmail_connections WHERE id=$1',
      [connectionId],
    );
    expect(row.rows[0]!.history_id).toBe('150');
    expect(row.rows[0]!.refresh_token_ciphertext).not.toBeNull();
    expect(await job('m8')).toMatchObject({ state: 'ready', attempts: 0 });
    expect(await job('m7')).toMatchObject({ state: 'failed', last_error_code: 'GMAIL_MESSAGE_TOO_LARGE' });
    expect(await job('gone')).toMatchObject({ state: 'failed', last_error_code: 'GMAIL_MESSAGE_GONE' });
    const audit = await pool.query(
      "SELECT action,before_json FROM entity_audit_log WHERE entity_id=$1 AND action='reconnect'",
      [connectionId],
    );
    expect(audit.rows).toEqual([{ action: 'reconnect', before_json: { status: 'reauthorization_required' } }]);

    gmail.calls = [];
    gmail.historyId = '160';
    expect(await sync.discover()).toMatchObject({ status: 'connected', mode: 'incremental' });
    expect(gmail.calls).toContain('history:150');
    await drain();
    expect(await job('m8')).toMatchObject({ state: 'done' });
    gmail.issueRefreshToken = true;
  });

  test('an expired history cursor falls back to an idempotent rescan', async () => {
    gmail.calls = [];
    gmail.historyId = '170';
    gmail.add('m9', { from: emails.employee });
    gmail.pendingHistory = null;
    const result = await sync.discover();
    expect(result).toEqual({ status: 'connected', queued: 1, mode: 'rescan' });
    expect(gmail.calls.filter((call) => call.startsWith('listMessages:'))).toHaveLength(1);
    gmail.pendingHistory = [];
    await drain();
    const counts = await pool.query(
      'SELECT gmail_message_id,count(*)::int AS n FROM emails GROUP BY gmail_message_id HAVING count(*) > 1',
    );
    expect(counts.rowCount).toBe(0);
    const history = await pool.query('SELECT history_id FROM gmail_connections WHERE id=$1', [connectionId]);
    expect(history.rows[0].history_id).toBe('170');
  });

  test('a crashed worker job is swept back to ready, or failed when out of attempts', async () => {
    await pool.query(
      `INSERT INTO gmail_message_jobs(id,connection_id,gmail_message_id,state,attempts,locked_at)
       VALUES ($1,$3,'crash-a','running',1,now()-interval '20 minutes'),
              ($2,$3,'crash-b','running',$4,now()-interval '20 minutes')`,
      [randomUUID(), randomUUID(), connectionId, MAX_JOB_ATTEMPTS],
    );
    expect(await sync.sweep()).toBe(2);
    expect(await job('crash-a')).toMatchObject({ state: 'ready', attempts: 1 });
    expect(await job('crash-b')).toMatchObject({ state: 'failed', last_error_code: 'GMAIL_JOB_STUCK' });
    await pool.query("DELETE FROM gmail_message_jobs WHERE gmail_message_id LIKE 'crash-%'");
  });

  test('health reports counts and failure codes without message identifiers', async () => {
    const health = await sync.health();
    expect(health.connection).toMatchObject({ status: 'connected' });
    expect(health.jobs.failed).toBe(2);
    expect(health.failures).toEqual(
      expect.arrayContaining([
        { code: 'GMAIL_MESSAGE_TOO_LARGE', count: 1 },
        { code: 'GMAIL_MESSAGE_GONE', count: 1 },
      ]),
    );
    expect(health.emails.queued).toBeGreaterThanOrEqual(6);
    expect(JSON.stringify(health)).not.toMatch(/m\d|example\.test|gone/);
  });

  test('a deleted email is never imported again by a rescan', async () => {
    const email = await pool.query<{ id: string; raw_object_key: string }>(
      "SELECT id,raw_object_key FROM emails WHERE gmail_message_id='m4'",
    );
    const before = await objectFiles();
    const result = await deleteEmail(pool, store, ids.admin, email.rows[0]!.id);
    expect(result).toMatchObject({ deleted: true, cleanup: 'complete', objects: { total: 1, deleted: 1, pending: 0 } });
    expect(await objectFiles()).toHaveLength(before.length - 1);
    gmail.calls = [];
    await pool.query("UPDATE gmail_message_jobs SET state='ready',available_at=now() WHERE gmail_message_id='m4'");
    expect(await drain()).toBe(1);
    expect(gmail.calls.filter((call) => call.startsWith('raw:'))).toEqual([]);
    expect((await pool.query("SELECT 1 FROM emails WHERE gmail_message_id='m4'")).rowCount).toBe(0);
    expect(await job('m4')).toMatchObject({ state: 'done' });
    expect(await objectFiles()).toHaveLength(before.length - 1);
  });

  test('disconnect wipes and revokes the token, keeps the cursor, and audits', async () => {
    gmail.refreshTokenRevoked = false;
    expect(await connections.disconnect(ids.admin)).toEqual({ status: 'disconnected' });
    const row = await pool.query(
      'SELECT status,refresh_token_ciphertext,refresh_token_key_id,history_id FROM gmail_connections WHERE id=$1',
      [connectionId],
    );
    expect(row.rows[0]).toEqual({
      status: 'disconnected',
      refresh_token_ciphertext: null,
      refresh_token_key_id: null,
      history_id: '170',
    });
    expect(gmail.revoked).toEqual(['refresh-token-1']);
    expect(await sync.discover()).toEqual({ status: 'not_connected', queued: 0 });
    const audit = await pool.query("SELECT 1 FROM entity_audit_log WHERE entity_id=$1 AND action='disconnect'", [
      connectionId,
    ]);
    expect(audit.rowCount).toBe(1);
    gmail.issueRefreshToken = false;
    await expect(connect('third')).rejects.toThrow('offline access');
    gmail.issueRefreshToken = true;
  });
});
