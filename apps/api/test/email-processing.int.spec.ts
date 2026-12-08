import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { AiGateway } from '../src/ai/ai-gateway';
import { DatabaseService } from '../src/database/database.module';
import { MAX_PROCESSING_ATTEMPTS, EmailProcessingService } from '../src/ingestion/email-processor';
import { EnvelopeService, EnvironmentKeyProvider } from '../src/security/envelope';
import { LocalObjectStore, ObjectStore, StorageError } from '../src/storage/object-store';
import { csv, mimeMessage, standardSheet, workbook, XLSX_TYPE } from './fixtures/timesheets';

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

/** Local store whose reads can be made to fail, to exercise retry paths. */
class FlakyStore extends ObjectStore {
  failGets = 0;
  constructor(readonly inner: LocalObjectStore) {
    super();
  }
  put(bytes: Buffer, mimeType: string) {
    return this.inner.put(bytes, mimeType);
  }
  get(key: string) {
    if (this.failGets > 0) {
      this.failGets -= 1;
      return Promise.reject(new StorageError('STORAGE_UNAVAILABLE'));
    }
    return this.inner.get(key);
  }
  delete(key: string) {
    return this.inner.delete(key);
  }
}

integration('queued email processing on PostgreSQL', () => {
  const envelope = new EnvelopeService(
    new EnvironmentKeyProvider({
      ACTIVE_KEY_ID: 'k1',
      ENCRYPTION_KEYS_JSON: JSON.stringify({ k1: randomBytes(32).toString('base64') }),
    }),
  );
  const ids = { employee: randomUUID(), connection: randomUUID(), client: randomUUID() };
  const sender = `${ids.employee}@example.test`;
  const createdCategories: string[] = [];
  let pool: Pool;
  let directory: string;
  let store: FlakyStore;
  let processor: EmailProcessingService;

  /** Stores raw MIME like the Gmail worker does and inserts the queued email row. */
  async function queue(raw: Buffer, sentAt = new Date('2026-12-07T06:30:00Z')) {
    const object = await store.put(raw, 'message/rfc822');
    const id = randomUUID();
    await pool.query(
      `INSERT INTO emails(id,gmail_connection_id,gmail_message_id,employee_id,sent_at,subject,raw_object_key,
         raw_sha256,raw_size_bytes,status)
       VALUES ($1,$2,$3,$4,$5,'Timesheet',$6,$7,$8,'queued')`,
      [id, ids.connection, `msg-${id}`, ids.employee, sentAt, object.key, object.sha256, object.size],
    );
    return id;
  }
  const entries = async (emailId: string) =>
    (
      await pool.query<{
        source_ref: string;
        status: string;
        minutes: number | null;
        work_date: string | null;
        work_date_inferred: boolean;
        client_id: string | null;
        reasons: string[];
      }>(
        `SELECT e.source_ref,e.status,e.minutes,e.work_date::text AS work_date,e.work_date_inferred,e.client_id,
           COALESCE(array_agg(r.code ORDER BY r.code) FILTER (WHERE r.code IS NOT NULL),'{}') AS reasons
         FROM time_entries e LEFT JOIN review_reasons r ON r.entry_id=e.id
         WHERE e.email_id=$1 GROUP BY e.id ORDER BY e.source_ref`,
        [emailId],
      )
    ).rows;
  const email = async (id: string) =>
    (
      await pool.query<{
        status: string;
        status_reason: string | null;
        processing_attempts: number;
        body_text: string;
      }>('SELECT status,status_reason,processing_attempts,body_text FROM emails WHERE id=$1', [id])
    ).rows[0]!;
  const drain = async () => {
    const outcomes = [];
    for (let outcome = await processor.processOne(); outcome; outcome = await processor.processOne()) {
      outcomes.push(outcome);
    }
    return outcomes;
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    directory = await mkdtemp(join(tmpdir(), 'timesight-processing-'));
    store = new FlakyStore(new LocalObjectStore(envelope, directory));
    const database = { pool } as DatabaseService;
    // No AI adapter: these tests cover the deterministic paths only.
    processor = new EmailProcessingService(database, store, new AiGateway(database, envelope, new Map()));
    await pool.query('INSERT INTO employees(id,name,email) VALUES ($1,$2,$3)', [ids.employee, 'Fixture', sender]);
    await pool.query(
      `INSERT INTO gmail_connections(id,google_account,connected_at,connection_start_at,status)
       VALUES ($1,$2,now(),now(),'disconnected')`,
      [ids.connection, `${ids.connection}@example.test`],
    );
    await pool.query('INSERT INTO clients(id,canonical_name) VALUES ($1,$2)', [ids.client, 'Fixture Client One']);
    await pool.query(
      `INSERT INTO client_aliases(id,client_id,alias_text,normalized_text,source)
       VALUES ($1,$2,'Fixture Client One','fixture client one','seed')`,
      [randomUUID(), ids.client],
    );
    for (const name of ['GST', 'Audit', 'Income Tax Filing']) {
      const created = await pool.query<{ id: string }>(
        `INSERT INTO categories(id,name,description) VALUES ($1,$2,'fixture') ON CONFLICT(name) DO NOTHING RETURNING id`,
        [randomUUID(), name],
      );
      if (created.rows[0]) createdCategories.push(created.rows[0].id);
    }
  });

  afterAll(async () => {
    if (pool) {
      await pool.query('DELETE FROM emails WHERE employee_id=$1', [ids.employee]);
      await pool.query('DELETE FROM sheet_layout_mappings WHERE employee_id=$1', [ids.employee]);
      await pool.query('DELETE FROM gmail_connections WHERE id=$1', [ids.connection]);
      await pool.query('DELETE FROM client_aliases WHERE client_id=$1', [ids.client]);
      await pool.query('DELETE FROM clients WHERE id=$1', [ids.client]);
      await pool.query('DELETE FROM categories WHERE id = ANY($1::uuid[])', [createdCategories]);
      await pool.query('DELETE FROM employees WHERE id=$1', [ids.employee]);
      await pool.end();
    }
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  test('an xlsx attachment becomes entries; a body restating it is not double counted', async () => {
    const sheet = workbook({ December: standardSheet }, 'xlsx');
    const id = await queue(
      mimeMessage({
        from: sender,
        body: 'Summary:\nFixture Client One | GSTR-3B filing | 2.5h',
        attachments: [{ filename: 'dec.xlsx', contentType: XLSX_TYPE, content: sheet }],
      }),
    );
    const [outcome] = await drain();
    expect(outcome).toMatchObject({ emailId: id, status: 'partial', entries: 3, pending: 1 });
    const rows = await entries(id);
    expect(rows.map((row) => [row.source_ref.replace(/^att:[^:]+:/, 'att:*:'), row.status, row.minutes])).toEqual([
      ['att:*:sheet:0:row:4', 'confirmed', 150],
      ['att:*:sheet:0:row:5', 'confirmed', 90],
      ['att:*:sheet:0:row:6', 'needs_review', 60],
    ]);
    expect(rows[2]!.reasons).toEqual(expect.arrayContaining(['unknown_client']));
    expect(rows.every((row) => !row.source_ref.startsWith('body:'))).toBe(true);

    const attachment = await pool.query(
      `SELECT filename,mime_type,object_key,sha256,size_bytes,extraction_status,line_count
       FROM email_attachments WHERE email_id=$1`,
      [id],
    );
    expect(attachment.rows[0]).toMatchObject({
      filename: 'dec.xlsx',
      mime_type: XLSX_TYPE,
      size_bytes: sheet.length,
      extraction_status: 'parsed',
      line_count: 3,
    });
    expect((await store.get(attachment.rows[0].object_key)).equals(sheet)).toBe(true);
    const run = await pool.query(
      'SELECT run_number,provider,parser_version,status FROM extraction_runs WHERE email_id=$1',
      [id],
    );
    expect(run.rows).toEqual([
      { run_number: 1, provider: 'deterministic', parser_version: 'mime-v1;sheet-v1;text-v1', status: 'completed' },
    ]);
    const mapping = await pool.query('SELECT approved FROM sheet_layout_mappings WHERE employee_id=$1', [ids.employee]);
    expect(mapping.rows).toEqual([{ approved: true }]);
    expect((await email(id)).body_text).toContain('Summary');
  });

  test('a text-only body uses the sent date in the firm timezone when no date is given', async () => {
    const id = await queue(
      mimeMessage({ from: sender, body: 'Hello\nFixture Client One | ITR draft | 1.5\nRegards,' }),
      new Date('2026-12-07T20:00:00Z'),
    );
    const [outcome] = await drain();
    expect(outcome).toMatchObject({ status: 'processed', entries: 1, pending: 0 });
    expect(await entries(id)).toEqual([
      expect.objectContaining({ status: 'confirmed', minutes: 90, work_date: '2026-12-08', work_date_inferred: true }),
    ]);
  });

  test('xls and csv attachments in one email are both read', async () => {
    const xls = workbook(
      {
        S: [
          ['Client', 'Task', 'Hours'],
          ['Fixture Client One', 'Audit', 2],
        ],
      },
      'xls',
    );
    const sheet = csv([
      ['Client', 'Task', 'Hours', 'Date'],
      ['Fixture Client One', 'GST', '1', '05/12/2026'],
    ]);
    const id = await queue(
      mimeMessage({
        from: sender,
        body: 'Two files attached.',
        attachments: [
          { filename: 'a.xls', contentType: 'application/vnd.ms-excel', content: xls },
          { filename: 'b.csv', contentType: 'text/csv', content: sheet },
        ],
      }),
    );
    await drain();
    const rows = await entries(id);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.work_date).sort()).toEqual(['2026-12-05', '2026-12-07']);
  });

  test('a malformed or mislabelled file fails safely and leaves earlier entries untouched', async () => {
    const before = await pool.query(
      "SELECT count(*)::int AS n FROM time_entries WHERE status IN ('confirmed','needs_review')",
    );
    const corrupt = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(300, 1)]);
    const id = await queue(
      mimeMessage({
        from: sender,
        body: 'Attached.',
        attachments: [
          { filename: 'broken.xlsx', contentType: XLSX_TYPE, content: corrupt },
          { filename: 'fake.xlsx', contentType: XLSX_TYPE, content: Buffer.from('not a spreadsheet') },
        ],
      }),
    );
    const [outcome] = await drain();
    expect(outcome).toMatchObject({ status: 'failed', entries: 0 });
    expect((await email(id)).status_reason?.split(',').sort()).toEqual([
      'attachment_type_mismatch',
      'attachment_unreadable',
    ]);
    const attachments = await pool.query('SELECT filename,extraction_status FROM email_attachments WHERE email_id=$1', [
      id,
    ]);
    expect(attachments.rows).toEqual([{ filename: 'broken.xlsx', extraction_status: 'unreadable' }]);
    const after = await pool.query(
      "SELECT count(*)::int AS n FROM time_entries WHERE status IN ('confirmed','needs_review')",
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  test('an unrecognized layout waits for an Admin mapping, which is then reused', async () => {
    const rows = [
      ['Party', 'Work', 'Spent'],
      ['Fixture Client One', 'GST', 2],
    ];
    const first = await queue(
      mimeMessage({
        from: sender,
        body: 'Attached.',
        attachments: [{ filename: 'odd.xlsx', contentType: XLSX_TYPE, content: workbook({ S: rows }, 'xlsx') }],
      }),
    );
    await drain();
    expect(await email(first)).toMatchObject({ status: 'failed', status_reason: 'layout_unrecognized' });
    const pending = await pool.query<{ id: string; mapping_json: unknown }>(
      'SELECT id,mapping_json FROM sheet_layout_mappings WHERE employee_id=$1 AND approved=false',
      [ids.employee],
    );
    expect(pending.rows).toEqual([{ id: expect.any(String), mapping_json: { status: 'awaiting_admin_mapping' } }]);

    await pool.query('UPDATE sheet_layout_mappings SET mapping_json=$2,approved=true WHERE id=$1', [
      pending.rows[0]!.id,
      JSON.stringify({ headerRow: 0, columns: { client: 0, category: 1, hours: 2 } }),
    ]);
    const second = await queue(
      mimeMessage({
        from: sender,
        body: 'Attached.',
        attachments: [{ filename: 'odd.xlsx', contentType: XLSX_TYPE, content: workbook({ S: rows }, 'xlsx') }],
      }),
    );
    await drain();
    expect(await email(second)).toMatchObject({ status: 'processed' });
    expect(await entries(second)).toEqual([expect.objectContaining({ status: 'confirmed', minutes: 120 })]);
  });

  test('an email with nothing timesheet-like is ignored without entries', async () => {
    const id = await queue(mimeMessage({ from: sender, body: 'Sir, I am on leave tomorrow.' }));
    await drain();
    expect(await email(id)).toMatchObject({ status: 'ignored', status_reason: 'no_timesheet_content' });
    expect(await entries(id)).toEqual([]);
  });

  test('storage outages retry with backoff, then fail visibly once attempts run out', async () => {
    const id = await queue(mimeMessage({ from: sender, body: 'Fixture Client One | GST | 1h' }));
    store.failGets = 1;
    const [outcome] = await drain();
    expect(outcome).toMatchObject({ status: 'retry', issues: ['STORAGE_UNAVAILABLE'] });
    expect(await email(id)).toMatchObject({ status: 'queued', processing_attempts: 1 });
    expect(await processor.processOne()).toBeNull(); // backoff: not ready yet

    await pool.query('UPDATE emails SET processing_available_at=now() WHERE id=$1', [id]);
    expect((await drain())[0]).toMatchObject({ status: 'processed', entries: 1 });

    const doomed = await queue(mimeMessage({ from: sender, body: 'Fixture Client One | GST | 1h' }));
    await pool.query('UPDATE emails SET processing_attempts=$2 WHERE id=$1', [doomed, MAX_PROCESSING_ATTEMPTS - 1]);
    store.failGets = 1;
    expect((await drain())[0]).toMatchObject({ status: 'failed' });
    expect(await email(doomed)).toMatchObject({
      status: 'failed',
      status_reason: 'STORAGE_UNAVAILABLE:retries_exhausted',
    });
    const run = await pool.query('SELECT status,error_code FROM extraction_runs WHERE email_id=$1', [doomed]);
    expect(run.rows).toEqual([{ status: 'failed', error_code: 'STORAGE_UNAVAILABLE:retries_exhausted' }]);
  });

  test('a missing raw object fails permanently with a failed run', async () => {
    const id = await queue(mimeMessage({ from: sender, body: 'Fixture Client One | GST | 1h' }));
    const key = (await pool.query('SELECT raw_object_key FROM emails WHERE id=$1', [id])).rows[0].raw_object_key;
    await store.delete(key);
    expect((await drain())[0]).toMatchObject({ status: 'failed', issues: ['STORAGE_NOT_FOUND'] });
    expect(await entries(id)).toEqual([]);
  });

  test('a crashed worker lease expires and the email is processed once', async () => {
    const id = await queue(mimeMessage({ from: sender, body: 'Fixture Client One | GST | 3h' }));
    await pool.query(
      "UPDATE emails SET processing_attempts=1,processing_available_at=now()-interval '1 minute' WHERE id=$1",
      [id],
    );
    await drain();
    await drain();
    expect(await entries(id)).toHaveLength(1);
    const runs = await pool.query('SELECT count(*)::int AS n FROM extraction_runs WHERE email_id=$1', [id]);
    expect(runs.rows[0].n).toBe(1);
  });

  test('synthetic demo emails are never picked up', async () => {
    await pool.query(
      `INSERT INTO emails(id,gmail_connection_id,gmail_message_id,employee_id,sent_at,raw_object_key,status)
       VALUES ($1,$2,'synthetic-x',$3,now(),'synthetic://x','queued')`,
      [randomUUID(), ids.connection, ids.employee],
    );
    expect(await processor.processOne()).toBeNull();
  });
});
