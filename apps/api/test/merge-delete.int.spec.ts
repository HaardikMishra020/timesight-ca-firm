import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool, type PoolClient } from 'pg';
import { AiGateway } from '../src/ai/ai-gateway';
import { mergeCategories, mergeClients, MergeError } from '../src/clients/merge';
import type { DatabaseService } from '../src/database/database.module';
import { normalizeClientName } from '../src/domain/client-name';
import { deleteEmail, DeleteEmailError } from '../src/emails/delete-email';
import { recordCorrection } from '../src/extraction/reprocess';
import { EmailProcessingService } from '../src/ingestion/email-processor';
import { resolveEntry } from '../src/review/resolve-entry';
import { ReviewError } from '../src/review/review-actions';
import { listReviewQueue } from '../src/review/review-queue';
import { EnvelopeService, EnvironmentKeyProvider } from '../src/security/envelope';
import { cleanupStatus, runObjectDeletions } from '../src/storage/object-cleanup';
import { LocalObjectStore, ObjectStore, StorageError, type StoredObject } from '../src/storage/object-store';
import { csv, mimeMessage } from './fixtures/timesheets';

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

/** A store whose deletes can be switched off, to prove a store outage is owed, not hidden. */
class OutageStore extends ObjectStore {
  down = false;
  constructor(private readonly inner: LocalObjectStore) {
    super();
  }
  put(bytes: Buffer, mimeType: string): Promise<StoredObject> {
    return this.inner.put(bytes, mimeType);
  }
  get(key: string) {
    return this.inner.get(key);
  }
  async delete(key: string) {
    if (this.down) throw new StorageError('STORAGE_UNAVAILABLE');
    return this.inner.delete(key);
  }
}

integration('client/category merges and email deletion on PostgreSQL', () => {
  const envelope = new EnvelopeService(
    new EnvironmentKeyProvider({
      ACTIVE_KEY_ID: 'k1',
      ENCRYPTION_KEYS_JSON: JSON.stringify({ k1: randomBytes(32).toString('base64') }),
    }),
  );
  const tag = randomBytes(4).toString('hex');
  const ids = { employee: randomUUID(), gmail: randomUUID(), admin: randomUUID(), owner: randomUUID() };
  const clientIds: string[] = [];
  const categoryIds: string[] = [];
  let pool: Pool;
  let directory: string;
  let store: OutageStore;
  let processor: EmailProcessingService;

  async function newClient(name: string) {
    const id = randomUUID();
    clientIds.push(id);
    await pool.query('INSERT INTO clients(id,canonical_name) VALUES ($1,$2)', [id, name]);
    await pool.query(
      `INSERT INTO client_aliases(id,client_id,alias_text,normalized_text,source) VALUES ($1,$2,$3,$4,'seed')`,
      [randomUUID(), id, name, normalizeClientName(name)],
    );
    return id;
  }
  async function newCategory(name: string, phrases: string[] = []) {
    const id = randomUUID();
    categoryIds.push(id);
    await pool.query(`INSERT INTO categories(id,name,description,example_phrases) VALUES ($1,$2,'fixture',$3)`, [
      id,
      name,
      JSON.stringify(phrases),
    ]);
    return id;
  }

  let day = 0;
  async function sheetEmail(rows: string[][]) {
    day += 1;
    const raw = mimeMessage({
      from: 'fixture@example.test',
      body: 'Attached.',
      attachments: [{ filename: 'hours.csv', contentType: 'text/csv', content: csv(rows) }],
    });
    const object = await store.put(raw, 'message/rfc822');
    const id = randomUUID();
    await pool.query(
      `INSERT INTO emails(id,gmail_connection_id,gmail_message_id,employee_id,sent_at,subject,raw_object_key,
         raw_sha256,raw_size_bytes,status)
       VALUES ($1,$2,$3,$4,$5,'Timesheet',$6,$7,$8,'queued')`,
      [
        id,
        ids.gmail,
        `msg-${id}`,
        ids.employee,
        `2026-09-${String(day).padStart(2, '0')}T06:30:00Z`,
        object.key,
        object.sha256,
        object.size,
      ],
    );
    return id;
  }
  const drain = async () => {
    const outcomes = [];
    for (let outcome = await processor.processOne(); outcome; outcome = await processor.processOne()) {
      outcomes.push(outcome);
    }
    return outcomes;
  };
  const header = ['Client', 'Task', 'Hours', 'Date'];
  const entries = async (emailId: string) =>
    (
      await pool.query<{
        id: string;
        status: string;
        client_id: string | null;
        category_id: string | null;
        minutes: number;
      }>(
        'SELECT id,status,client_id,category_id,minutes FROM time_entries WHERE email_id=$1 ORDER BY source_ref,created_at',
        [emailId],
      )
    ).rows;
  /** Report totals come from the reporting view, the same source the reports use. */
  const reportMinutes = async (column: 'client_id' | 'category_id', values: string[]) =>
    Number(
      (
        await pool.query<{ minutes: string }>(
          `SELECT COALESCE(sum(minutes),0)::text AS minutes FROM reporting_confirmed_entries WHERE ${column} = ANY($1::uuid[])`,
          [values],
        )
      ).rows[0]!.minutes,
    );
  const firmMinutes = async () =>
    Number(
      (
        await pool.query<{ minutes: string }>(
          `SELECT COALESCE(sum(r.minutes),0)::text AS minutes FROM reporting_confirmed_entries r
           WHERE r.employee_id=$1`,
          [ids.employee],
        )
      ).rows[0]!.minutes,
    );

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    directory = await mkdtemp(join(tmpdir(), 'timesight-merge-'));
    store = new OutageStore(new LocalObjectStore(envelope, directory));
    const database = { pool } as DatabaseService;
    processor = new EmailProcessingService(database, store, new AiGateway(database, envelope, new Map()));
    await pool.query('INSERT INTO employees(id,name,email) VALUES ($1,$2,$3)', [
      ids.employee,
      'Fixture',
      `${ids.employee}@example.test`,
    ]);
    await pool.query(
      `INSERT INTO gmail_connections(id,google_account,connected_at,connection_start_at,status)
       VALUES ($1,$2,now(),now(),'disconnected')`,
      [ids.gmail, `${ids.gmail}@example.test`],
    );
    await pool.query('INSERT INTO app_users(id,email) VALUES ($1,$2),($3,$4)', [
      ids.admin,
      `${ids.admin}@example.test`,
      ids.owner,
      `${ids.owner}@example.test`,
    ]);
    await pool.query("INSERT INTO app_user_roles(user_id,role) VALUES ($1,'admin'),($2,'owner')", [
      ids.admin,
      ids.owner,
    ]);
  });

  afterAll(async () => {
    if (pool) {
      const users = [ids.admin, ids.owner];
      await pool.query('DELETE FROM emails WHERE employee_id=$1', [ids.employee]);
      await pool.query('DELETE FROM deleted_gmail_messages WHERE gmail_connection_id=$1', [ids.gmail]);
      await pool.query(
        'DELETE FROM object_deletions WHERE email_id IS NULL OR email_id NOT IN (SELECT id FROM emails)',
      );
      await pool.query('DELETE FROM learning_examples WHERE category_id = ANY($1::uuid[])', [categoryIds]);
      await pool.query('DELETE FROM client_aliases WHERE client_id = ANY($1::uuid[])', [clientIds]);
      // Merged rows point at their targets; clear the links before deleting.
      await pool.query('UPDATE clients SET merged_into_id=NULL WHERE id = ANY($1::uuid[])', [clientIds]);
      await pool.query('DELETE FROM clients WHERE id = ANY($1::uuid[])', [clientIds]);
      await pool.query('UPDATE categories SET merged_into_id=NULL WHERE id = ANY($1::uuid[])', [categoryIds]);
      await pool.query('DELETE FROM categories WHERE id = ANY($1::uuid[])', [categoryIds]);
      await pool.query('DELETE FROM entity_audit_log WHERE changed_by_id = ANY($1::uuid[])', [users]);
      await pool.query('DELETE FROM gmail_connections WHERE id=$1', [ids.gmail]);
      await pool.query('DELETE FROM sheet_layout_mappings WHERE employee_id=$1', [ids.employee]);
      await pool.query('DELETE FROM employees WHERE id=$1', [ids.employee]);
      await pool.query('DELETE FROM app_user_roles WHERE user_id = ANY($1::uuid[])', [users]);
      await pool.query('DELETE FROM app_users WHERE id = ANY($1::uuid[])', [users]);
      await pool.end();
    }
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  describe('T13 client and category merges', () => {
    let gst: string;
    let audit: string;
    let target: string;
    let duplicate: string;
    let older: string;
    let emailId: string;

    beforeAll(async () => {
      gst = await newCategory(`GST ${tag}`, ['gst return']);
      audit = await newCategory(`Audit ${tag}`, ['statutory audit']);
      target = await newClient(`Sharma Sons ${tag}`);
      duplicate = await newClient(`Sharma Brothers ${tag}`);
      older = await newClient(`Sharma Old ${tag}`);
    });

    test('a client merge repoints entries and aliases, keeps totals, flattens earlier merges and audits', async () => {
      // An earlier merge made `older` point at `duplicate`; merging `duplicate` must not leave a chain.
      await mergeClients(pool, ids.admin, older, duplicate);
      emailId = await sheetEmail([
        header,
        [`Sharma Sons ${tag}`, `GST ${tag}`, '2', '01/09/2026'],
        [`Sharma Brothers ${tag}`, `GST ${tag}`, '3', '01/09/2026'],
        [`Sharma Old ${tag}`, `GST ${tag}`, '1', '01/09/2026'],
        [`Unknown ${tag}`, `GST ${tag}`, '1', '01/09/2026'],
      ]);
      await drain();
      const before = await entries(emailId);
      expect(before.filter((row) => row.client_id === duplicate)).toHaveLength(2); // its own + the old alias
      const pending = before.find((row) => row.status === 'needs_review')!;
      // A stored candidate list that names both records of the pair.
      await pool.query(`INSERT INTO review_reasons(id,entry_id,code,details) VALUES ($1,$2,'ambiguous_client',$3)`, [
        randomUUID(),
        pending.id,
        JSON.stringify({
          clientCandidates: [
            { clientId: duplicate, score: 0.7 },
            { clientId: target, score: 0.65 },
          ],
        }),
      ]);
      const totalBefore = await reportMinutes('client_id', [target, duplicate, older]);
      const firmBefore = await firmMinutes();
      expect(totalBefore).toBe(360);

      const preview = await mergeClients(pool, ids.admin, duplicate, target, true);
      expect(preview).toMatchObject({ dryRun: true, entries: { confirmed: 2 }, moved: 2, flattened: 1 });
      expect((await entries(emailId)).filter((row) => row.client_id === duplicate)).toHaveLength(2);

      const result = await mergeClients(pool, ids.admin, duplicate, target);
      expect(result).toEqual({
        kind: 'client',
        sourceId: duplicate,
        targetId: target,
        dryRun: false,
        entries: { confirmed: 2 },
        moved: 2,
        flattened: 1,
      });
      const after = await entries(emailId);
      expect(after.filter((row) => row.client_id === duplicate || row.client_id === older)).toEqual([]);
      expect(await reportMinutes('client_id', [target])).toBe(totalBefore);
      expect(await firmMinutes()).toBe(firmBefore);

      const clients = await pool.query<{ id: string; active: boolean; merged_into_id: string | null }>(
        'SELECT id,active,merged_into_id FROM clients WHERE id = ANY($1::uuid[]) ORDER BY canonical_name',
        [[target, duplicate, older]],
      );
      expect(Object.fromEntries(clients.rows.map((row) => [row.id, [row.active, row.merged_into_id]]))).toEqual({
        [target]: [true, null],
        [duplicate]: [false, target],
        [older]: [false, target],
      });
      const aliases = await pool.query<{ client_id: string }>(
        'SELECT DISTINCT client_id FROM client_aliases WHERE client_id = ANY($1::uuid[])',
        [[target, duplicate, older]],
      );
      expect(aliases.rows).toEqual([{ client_id: target }]);
      const history = await pool.query<{ action: string; before_json: unknown; after_json: unknown }>(
        "SELECT action,before_json,after_json FROM entry_audit_log WHERE entry_id=$1 AND action='client_merge'",
        [after.find((row) => row.minutes === 180)!.id],
      );
      expect(history.rows).toEqual([
        { action: 'client_merge', before_json: { clientId: duplicate }, after_json: { clientId: target } },
      ]);
      const audits = await pool.query<{ entity_id: string; action: string }>(
        "SELECT entity_id,action FROM entity_audit_log WHERE entity_type='client' AND changed_by_id=$1 AND entity_id = ANY($2::uuid[]) ORDER BY created_at,action",
        [ids.admin, [target, duplicate]],
      );
      expect(audits.rows.map((row) => [row.entity_id, row.action])).toEqual(
        expect.arrayContaining([
          [duplicate, 'merge'],
          [target, 'merge_in'],
        ]),
      );
      expect(JSON.stringify(audits.rows)).not.toContain('pan');

      // Queue candidates resolve to the survivor once, with its name.
      const queue = await listReviewQueue(pool, { reason: 'ambiguous_client', limit: 50 });
      const item = queue.items.find((entry) => entry.id === pending.id)!;
      const reason = item.reasons.find((entry) => entry.code === 'ambiguous_client')!;
      expect(reason.clientCandidates).toEqual([{ clientId: target, score: 0.7, name: `Sharma Sons ${tag}` }]);
    });

    test('later emails using a merged spelling match the survivor', async () => {
      const next = await sheetEmail([header, [`Sharma Brothers ${tag}`, `GST ${tag}`, '1', '02/09/2026']]);
      await drain();
      expect((await entries(next)).map((row) => [row.status, row.client_id])).toEqual([['confirmed', target]]);
    });

    test('repeated, chained, self and inactive merges fail safely; non-Admins cannot merge', async () => {
      await expect(mergeClients(pool, ids.admin, duplicate, target)).rejects.toEqual(new MergeError('SOURCE_MERGED'));
      const fresh = await newClient(`Fresh ${tag}`);
      await expect(mergeClients(pool, ids.admin, fresh, duplicate)).rejects.toEqual(new MergeError('TARGET_MERGED'));
      await expect(mergeClients(pool, ids.admin, fresh, fresh)).rejects.toEqual(new MergeError('SAME_RECORD'));
      await expect(mergeClients(pool, ids.admin, fresh, randomUUID())).rejects.toEqual(new MergeError('NOT_FOUND'));
      const inactive = await newClient(`Inactive ${tag}`);
      await pool.query('UPDATE clients SET active=false WHERE id=$1', [inactive]);
      await expect(mergeClients(pool, ids.admin, fresh, inactive)).rejects.toEqual(new MergeError('TARGET_INACTIVE'));
      await expect(mergeClients(pool, ids.owner, fresh, target)).rejects.toBeInstanceOf(ReviewError);
      expect((await pool.query('SELECT merged_into_id FROM clients WHERE id=$1', [fresh])).rows).toEqual([
        { merged_into_id: null },
      ]);
    });

    test('the database itself refuses chains and new references to a merged record', async () => {
      const fresh = await newClient(`Chain ${tag}`);
      await expect(pool.query('UPDATE clients SET merged_into_id=$2 WHERE id=$1', [fresh, duplicate])).rejects.toThrow(
        'TS_MERGE_CHAIN',
      );
      await expect(pool.query('UPDATE clients SET merged_into_id=id WHERE id=$1', [fresh])).rejects.toThrow(
        'clients_not_self_merged',
      );
      const entry = (await entries(emailId)).find((row) => row.status === 'needs_review')!;
      await expect(
        pool.query('UPDATE time_entries SET client_id=$2 WHERE id=$1', [entry.id, duplicate]),
      ).rejects.toThrow('TS_CLIENT_MERGED');
      await expect(
        pool.query(
          `INSERT INTO client_aliases(id,client_id,alias_text,normalized_text,source) VALUES ($1,$2,'x',$3,'admin')`,
          [randomUUID(), duplicate, `chain alias ${tag}`],
        ),
      ).rejects.toThrow('TS_CLIENT_MERGED');
      await expect(
        resolveEntry(pool, entry.id, ids.admin, {
          clientId: duplicate,
          categoryId: gst,
          minutes: 60,
          workDate: '2026-09-01',
        }),
      ).rejects.toThrow('Client must be active and unmerged');
    });

    test('an entry assigned while a merge waits is repointed by the merge, not left behind', async () => {
      const source = await newClient(`Race Source ${tag}`);
      const survivor = await newClient(`Race Target ${tag}`);
      const entry = (await entries(emailId)).find((row) => row.status === 'needs_review')!;
      const holder: PoolClient = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('UPDATE time_entries SET client_id=$2 WHERE id=$1', [entry.id, source]);
        const merging = mergeClients(pool, ids.admin, source, survivor);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await holder.query('COMMIT');
        await expect(merging).resolves.toMatchObject({ entries: { needs_review: 1 } });
      } finally {
        holder.release();
      }
      expect((await pool.query('SELECT client_id FROM time_entries WHERE id=$1', [entry.id])).rows).toEqual([
        { client_id: survivor },
      ]);
      await pool.query('UPDATE time_entries SET client_id=NULL WHERE id=$1', [entry.id]);
    });

    test('a failure mid-merge rolls everything back', async () => {
      const source = await newClient(`Rollback Source ${tag}`);
      const survivor = await newClient(`Rollback Target ${tag}`);
      const failing = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
      failing.on('connect', (client) => {
        const query = client.query.bind(client) as (...args: unknown[]) => unknown;
        (client as unknown as { query: unknown }).query = (...args: unknown[]) => {
          if (typeof args[0] === 'string' && args[0].startsWith('UPDATE client_aliases')) {
            return Promise.reject(new Error('injected failure'));
          }
          return query(...args);
        };
      });
      try {
        await expect(mergeClients(failing, ids.admin, source, survivor)).rejects.toThrow('injected failure');
      } finally {
        await failing.end();
      }
      expect((await pool.query('SELECT merged_into_id,active FROM clients WHERE id=$1', [source])).rows).toEqual([
        { merged_into_id: null, active: true },
      ]);
      expect(
        (await pool.query("SELECT 1 FROM entity_audit_log WHERE entity_id=$1 AND action='merge'", [source])).rowCount,
      ).toBe(0);
    });

    test('a category merge moves entries and learning examples, combines phrases and keeps totals', async () => {
      const auditEmail = await sheetEmail([header, [`Sharma Sons ${tag}`, `Audit ${tag}`, '4', '03/09/2026']]);
      await drain();
      const auditEntry = (await entries(auditEmail))[0]!;
      expect(auditEntry).toMatchObject({ status: 'confirmed', category_id: audit });
      await pool.query(
        `INSERT INTO learning_examples(id,description_text,category_id,confirmed_by_id,actor_type)
         VALUES ($1,'tax audit fieldwork',$2,$3,'user')`,
        [randomUUID(), audit, ids.admin],
      );
      const combined = await reportMinutes('category_id', [gst, audit]);

      const result = await mergeCategories(pool, ids.admin, audit, gst);
      expect(result).toMatchObject({ kind: 'category', entries: { confirmed: 1 }, moved: 1, flattened: 0 });
      expect(await reportMinutes('category_id', [gst])).toBe(combined);
      expect((await entries(auditEmail))[0]!.category_id).toBe(gst);
      const category = await pool.query<{ example_phrases: string[] }>(
        'SELECT example_phrases FROM categories WHERE id=$1',
        [gst],
      );
      expect(category.rows[0]!.example_phrases).toEqual(['gst return', `Audit ${tag}`, 'statutory audit']);
      const examples = await pool.query('SELECT 1 FROM learning_examples WHERE category_id=$1', [audit]);
      expect(examples.rowCount).toBe(0);
      await expect(mergeCategories(pool, ids.admin, gst, audit)).rejects.toEqual(new MergeError('TARGET_MERGED'));
      // New sheet rows naming the merged category classify to the survivor through its phrases.
      const later = await sheetEmail([header, [`Sharma Sons ${tag}`, `Audit ${tag}`, '1', '04/09/2026']]);
      await drain();
      expect((await entries(later))[0]!.category_id).toBe(gst);
    });
  });

  describe('T14 email deletion', () => {
    let client: string;
    let category: string;

    beforeAll(async () => {
      client = await newClient(`Delete Client ${tag}`);
      category = await newCategory(`Delete Category ${tag}`);
    });

    const keysOf = async (emailId: string) => {
      const email = await pool.query<{ raw_object_key: string }>('SELECT raw_object_key FROM emails WHERE id=$1', [
        emailId,
      ]);
      const attachments = await pool.query<{ object_key: string }>(
        'SELECT object_key FROM email_attachments WHERE email_id=$1',
        [emailId],
      );
      return [email.rows[0]!.raw_object_key, ...attachments.rows.map((row) => row.object_key)];
    };
    const exists = async (key: string) =>
      store.get(key).then(
        () => true,
        (error: StorageError) => (error.code === 'STORAGE_NOT_FOUND' ? false : Promise.reject(error)),
      );

    test('deletes the email, derived rows and objects; totals drop by exactly its confirmed minutes', async () => {
      const keep = await sheetEmail([header, [`Delete Client ${tag}`, `Delete Category ${tag}`, '1', '05/09/2026']]);
      const emailId = await sheetEmail([
        header,
        [`Delete Client ${tag}`, `Delete Category ${tag}`, '2', '06/09/2026'],
        [`Nobody ${tag}`, `Delete Category ${tag}`, '1.5', '06/09/2026'],
      ]);
      await drain();
      const rows = await entries(emailId);
      expect(rows.map((row) => row.status).sort()).toEqual(['confirmed', 'needs_review']);
      await pool.query(
        `INSERT INTO learning_examples(id,description_text,category_id,confirmed_by_id,source_entry_id,actor_type)
         VALUES ($1,'derived from this email',$2,$3,$4,'user')`,
        [randomUUID(), category, ids.admin, rows[0]!.id],
      );
      const keys = await keysOf(emailId);
      expect(keys).toHaveLength(2);
      const before = await reportMinutes('client_id', [client]);

      const result = await deleteEmail(pool, store, ids.admin, emailId);
      expect(result).toEqual({
        id: emailId,
        deleted: true,
        entries: { confirmed: 1, needs_review: 1 },
        minutesRemoved: { confirmed: 120, pending: 90 },
        restoredEntries: 0,
        requeuedEmailIds: [],
        objects: { total: 2, deleted: 2, pending: 0 },
        cleanup: 'complete',
      });
      expect(await reportMinutes('client_id', [client])).toBe(before - 120);
      expect((await entries(keep)).length).toBe(1);
      for (const table of ['emails WHERE id', 'time_entries WHERE email_id', 'extraction_runs WHERE email_id']) {
        expect((await pool.query(`SELECT 1 FROM ${table}=$1`, [emailId])).rowCount).toBe(0);
      }
      expect((await pool.query('SELECT 1 FROM email_attachments WHERE email_id=$1', [emailId])).rowCount).toBe(0);
      expect(
        (
          await pool.query('SELECT 1 FROM learning_examples WHERE source_entry_id = ANY($1::uuid[])', [
            rows.map((r) => r.id),
          ])
        ).rowCount,
      ).toBe(0);
      for (const key of keys) expect(await exists(key)).toBe(false);
      expect(
        (await pool.query('SELECT 1 FROM deleted_gmail_messages WHERE gmail_message_id=$1', [`msg-${emailId}`]))
          .rowCount,
      ).toBe(1);
      const audit = await pool.query<{ before_json: Record<string, unknown> }>(
        "SELECT before_json FROM entity_audit_log WHERE entity_id=$1 AND action='delete'",
        [emailId],
      );
      expect(audit.rows[0]!.before_json).toMatchObject({ entries: { confirmed: 1, needs_review: 1 }, objects: 2 });
      expect(JSON.stringify(audit.rows)).not.toMatch(/Timesheet|Nobody|hours\.csv/);
      for (const key of keys) expect(JSON.stringify(audit.rows)).not.toContain(key);
      await expect(deleteEmail(pool, store, ids.admin, emailId)).rejects.toEqual(
        new DeleteEmailError('EMAIL_NOT_FOUND'),
      );
    });

    test('an object-store outage is reported as pending cleanup and recovered by the worker', async () => {
      const emailId = await sheetEmail([header, [`Delete Client ${tag}`, `Delete Category ${tag}`, '1', '07/09/2026']]);
      await drain();
      const keys = await keysOf(emailId);
      store.down = true;
      const result = await deleteEmail(pool, store, ids.admin, emailId);
      expect(result).toMatchObject({
        deleted: true,
        cleanup: 'pending',
        objects: { total: 2, deleted: 0, pending: 2 },
      });
      // The database content is gone at once; the stored objects are owed, not forgotten.
      expect((await pool.query('SELECT 1 FROM emails WHERE id=$1', [emailId])).rowCount).toBe(0);
      for (const key of keys) expect(await exists(key)).toBe(true);
      const owed = await pool.query<{ state: string; attempts: number; last_error_code: string }>(
        'SELECT state,attempts,last_error_code FROM object_deletions WHERE email_id=$1',
        [emailId],
      );
      expect(owed.rows).toEqual([
        { state: 'pending', attempts: 1, last_error_code: 'STORAGE_UNAVAILABLE' },
        { state: 'pending', attempts: 1, last_error_code: 'STORAGE_UNAVAILABLE' },
      ]);
      const status = await cleanupStatus(pool);
      expect(status.pending).toBeGreaterThanOrEqual(2);
      expect(status.errors.STORAGE_UNAVAILABLE).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(status)).not.toContain(keys[0]);

      // Not due yet: the backoff holds the retry.
      expect(await runObjectDeletions(pool, store, { limit: 50 })).toEqual({ deleted: 0, pending: 0 });
      store.down = false;
      await pool.query('UPDATE object_deletions SET available_at=now() WHERE email_id=$1', [emailId]);
      expect(await runObjectDeletions(pool, store, { limit: 50 })).toEqual({ deleted: 2, pending: 0 });
      for (const key of keys) expect(await exists(key)).toBe(false);
      expect(
        (await pool.query("SELECT 1 FROM object_deletions WHERE email_id=$1 AND state='pending'", [emailId])).rowCount,
      ).toBe(0);
    });

    test('deleting a correction email restores the corrected entries and rebuilds pending lines', async () => {
      const original = await sheetEmail([
        header,
        [`Delete Client ${tag}`, `Delete Category ${tag}`, '3', '08/09/2026'],
        [`Unknown Two ${tag}`, `Delete Category ${tag}`, '1', '08/09/2026'],
      ]);
      const correction = await sheetEmail([
        header,
        [`Delete Client ${tag}`, `Delete Category ${tag}`, '2', '08/09/2026'],
      ]);
      await drain();
      const before = await reportMinutes('client_id', [client]);
      await recordCorrection(pool, ids.admin, { correctingEmailId: correction, originalEmailId: original });
      expect(await reportMinutes('client_id', [client])).toBe(before - 180);

      const result = await deleteEmail(pool, store, ids.admin, correction);
      expect(result).toMatchObject({ restoredEntries: 1, requeuedEmailIds: [original], cleanup: 'complete' });
      // The correction's 2 h leave; the original's confirmed 3 h count again.
      expect(await reportMinutes('client_id', [client])).toBe(before - 120);
      expect(
        (await pool.query('SELECT 1 FROM email_corrections WHERE original_email_id=$1', [original])).rowCount,
      ).toBe(0);
      const history = await pool.query(
        "SELECT 1 FROM entry_audit_log a JOIN time_entries t ON t.id=a.entry_id WHERE t.email_id=$1 AND a.action='correction_restore'",
        [original],
      );
      expect(history.rowCount).toBe(1);

      // The restored row was auto-confirmed, so the requeued run re-creates it; totals do not change.
      expect(await drain()).toEqual([expect.objectContaining({ emailId: original, kept: 0, entries: 2 })]);
      expect(await reportMinutes('client_id', [client])).toBe(before - 120);
      const rows = await entries(original);
      expect(rows.filter((row) => row.status === 'confirmed').map((row) => row.minutes)).toEqual([180]);
      expect(rows.filter((row) => row.status === 'needs_review')).toHaveLength(1);
    });

    test('an email a worker is extracting, a missing email and a non-Admin are refused', async () => {
      const emailId = await sheetEmail([header, [`Delete Client ${tag}`, `Delete Category ${tag}`, '1', '09/09/2026']]);
      await pool.query("UPDATE emails SET processing_available_at=now()+interval '15 minutes' WHERE id=$1", [emailId]);
      await expect(deleteEmail(pool, store, ids.admin, emailId)).rejects.toEqual(new DeleteEmailError('EMAIL_BUSY'));
      await expect(deleteEmail(pool, store, ids.owner, emailId)).rejects.toBeInstanceOf(ReviewError);
      await expect(deleteEmail(pool, store, ids.admin, randomUUID())).rejects.toEqual(
        new DeleteEmailError('EMAIL_NOT_FOUND'),
      );
      // A queued email nobody has claimed can be deleted.
      await pool.query('UPDATE emails SET processing_available_at=now() WHERE id=$1', [emailId]);
      await expect(deleteEmail(pool, store, ids.admin, emailId)).resolves.toMatchObject({
        entries: {},
        cleanup: 'complete',
      });
    });
  });
});
