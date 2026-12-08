import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { mergeClients } from '../src/clients/merge';
import { deleteEmail } from '../src/emails/delete-email';
import type { ReportFilters } from '../src/domain/report-query';
import {
  asReporting,
  breakdown,
  decodeEntriesCursor,
  entries,
  entriesCsv,
  missingDays,
  overview,
  resolveFilters,
  trend,
} from '../src/reports/reporting';
import { EnvelopeService, EnvironmentKeyProvider } from '../src/security/envelope';
import { LocalObjectStore } from '../src/storage/object-store';

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration('SQL reporting, drill-down parity and the reporting role on PostgreSQL', () => {
  const envelope = new EnvelopeService(
    new EnvironmentKeyProvider({
      ACTIVE_KEY_ID: 'k1',
      ENCRYPTION_KEYS_JSON: JSON.stringify({ k1: randomBytes(32).toString('base64') }),
    }),
  );
  const tag = randomBytes(4).toString('hex');
  const ids = {
    asha: randomUUID(),
    ravi: randomUUID(),
    gmail: randomUUID(),
    admin: randomUUID(),
    alpha: randomUUID(),
    beta: randomUUID(),
    gst: randomUUID(),
    audit: randomUUID(),
  };
  const emailIds: string[] = [];
  let pool: Pool;
  let directory: string;
  let store: LocalObjectStore;

  type Line = {
    employee: string;
    client: string | null;
    category: string | null;
    minutes: number | null;
    date: string | null;
    status?: 'confirmed' | 'needs_review' | 'discarded' | 'superseded';
    description?: string;
  };

  /** One synthetic email and run holding the given entries; returns the email ID. */
  async function email(lines: Line[]) {
    const id = randomUUID();
    const run = randomUUID();
    emailIds.push(id);
    await pool.query(
      `INSERT INTO emails(id,gmail_connection_id,gmail_message_id,employee_id,sent_at,raw_object_key,status)
       VALUES ($1,$2,$3,$4,'2026-05-01T06:00:00Z',$5,'processed')`,
      [id, ids.gmail, `msg-${id}`, lines[0]!.employee, `synthetic://${id}`],
    );
    await pool.query("INSERT INTO extraction_runs(id,email_id,run_number,status) VALUES ($1,$2,1,'completed')", [
      run,
      id,
    ]);
    for (const [index, line] of lines.entries()) {
      const status = line.status ?? 'confirmed';
      const confirmed = status === 'confirmed';
      await pool.query(
        `INSERT INTO time_entries(id,email_id,extraction_run_id,employee_id,client_id,category_id,description,minutes,
           work_date,status,confirmation_source,confirmed_at,source_ref)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          randomUUID(),
          id,
          run,
          line.employee,
          line.client,
          line.category,
          line.description ?? `work ${index}`,
          line.minutes,
          line.date,
          status,
          confirmed ? 'auto' : null,
          confirmed ? new Date() : null,
          `body:${index}`,
        ],
      );
    }
    return id;
  }

  const range = (from: string, toExclusive: string, extra: Partial<ReportFilters> = {}): ReportFilters => ({
    from,
    toExclusive,
    ...extra,
  });
  const allEntries = async (filters: ReportFilters, status: 'confirmed' | 'pending' | 'all') => {
    const items: Array<{ minutes: number | null; status: string }> = [];
    let cursor;
    for (;;) {
      const page = await entries(pool, filters, { status, limit: 2, cursor });
      items.push(...(page.items as Array<{ minutes: number | null; status: string }>));
      if (!page.nextCursor) return { items, totals: page.totals };
      cursor = decodeEntriesCursor(page.nextCursor) ?? undefined;
    }
  };
  const sum = (values: Array<number | null>) => values.reduce<number>((total, value) => total + (value ?? 0), 0);

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    directory = await mkdtemp(join(tmpdir(), 'timesight-reports-'));
    store = new LocalObjectStore(envelope, directory);
    await pool.query('INSERT INTO employees(id,name,email) VALUES ($1,$2,$3),($4,$5,$6)', [
      ids.asha,
      `Asha ${tag}`,
      `${ids.asha}@example.test`,
      ids.ravi,
      `Ravi ${tag}`,
      `${ids.ravi}@example.test`,
    ]);
    await pool.query(
      `INSERT INTO gmail_connections(id,google_account,connected_at,connection_start_at,status)
       VALUES ($1,$2,now(),now(),'disconnected')`,
      [ids.gmail, `${ids.gmail}@example.test`],
    );
    await pool.query('INSERT INTO app_users(id,email) VALUES ($1,$2)', [ids.admin, `${ids.admin}@example.test`]);
    await pool.query("INSERT INTO app_user_roles(user_id,role) VALUES ($1,'admin')", [ids.admin]);
    await pool.query('INSERT INTO clients(id,canonical_name) VALUES ($1,$2),($3,$4)', [
      ids.alpha,
      `Alpha ${tag}`,
      ids.beta,
      `Beta ${tag}`,
    ]);
    await pool.query(`INSERT INTO categories(id,name,description) VALUES ($1,$2,'fixture'),($3,$4,'fixture')`, [
      ids.gst,
      `GST ${tag}`,
      ids.audit,
      `Audit ${tag}`,
    ]);
    await email([
      // Boundary days around the start of Q1 (April) and its end.
      { employee: ids.asha, client: ids.alpha, category: ids.gst, minutes: 60, date: '2026-03-31' },
      { employee: ids.asha, client: ids.alpha, category: ids.gst, minutes: 120, date: '2026-04-01' },
      { employee: ids.asha, client: ids.beta, category: ids.audit, minutes: 45, date: '2026-04-06' },
      { employee: ids.asha, client: ids.alpha, category: ids.audit, minutes: 30, date: '2026-06-30' },
      { employee: ids.asha, client: ids.alpha, category: ids.gst, minutes: 90, date: '2026-07-01' },
      // Pending: known minutes, missing minutes, unallocated (no client).
      {
        employee: ids.asha,
        client: ids.alpha,
        category: ids.gst,
        minutes: 15,
        date: '2026-05-04',
        status: 'needs_review',
      },
      {
        employee: ids.asha,
        client: ids.alpha,
        category: null,
        minutes: null,
        date: '2026-05-05',
        status: 'needs_review',
      },
      { employee: ids.asha, client: null, category: ids.gst, minutes: 20, date: '2026-05-06', status: 'needs_review' },
      // Never counted.
      {
        employee: ids.asha,
        client: ids.alpha,
        category: ids.gst,
        minutes: 500,
        date: '2026-05-07',
        status: 'discarded',
      },
      {
        employee: ids.asha,
        client: ids.alpha,
        category: ids.gst,
        minutes: 500,
        date: '2026-05-08',
        status: 'superseded',
      },
    ]);
    await email([
      { employee: ids.ravi, client: ids.beta, category: ids.gst, minutes: 240, date: '2026-05-11' },
      { employee: ids.ravi, client: ids.alpha, category: ids.audit, minutes: 75, date: '2026-05-12' },
    ]);
  });

  afterAll(async () => {
    if (pool) {
      await pool.query('DELETE FROM emails WHERE id = ANY($1::uuid[])', [emailIds]);
      await pool.query('DELETE FROM deleted_gmail_messages WHERE gmail_connection_id=$1', [ids.gmail]);
      await pool.query('DELETE FROM client_aliases WHERE client_id = ANY($1::uuid[])', [[ids.alpha, ids.beta]]);
      await pool.query('UPDATE clients SET merged_into_id=NULL WHERE id = ANY($1::uuid[])', [[ids.alpha, ids.beta]]);
      await pool.query('DELETE FROM clients WHERE id = ANY($1::uuid[])', [[ids.alpha, ids.beta]]);
      await pool.query('DELETE FROM categories WHERE id = ANY($1::uuid[])', [[ids.gst, ids.audit]]);
      await pool.query('DELETE FROM entity_audit_log WHERE changed_by_id=$1', [ids.admin]);
      await pool.query('DELETE FROM gmail_connections WHERE id=$1', [ids.gmail]);
      await pool.query('DELETE FROM employees WHERE id = ANY($1::uuid[])', [[ids.asha, ids.ravi]]);
      await pool.query('DELETE FROM app_user_roles WHERE user_id=$1', [ids.admin]);
      await pool.query('DELETE FROM app_users WHERE id=$1', [ids.admin]);
      await pool.end();
    }
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  test('half-open periods include the first day and exclude the end day', async () => {
    const q1 = range('2026-04-01', '2026-07-01', { employeeId: ids.asha });
    const result = await overview(pool, q1);
    expect(result).toMatchObject({
      confirmedMinutes: 120 + 45 + 30,
      confirmedEntries: 3,
      pendingMinutes: 15 + 20,
      pendingEntries: 2,
      pendingEntriesMissingMinutes: 1,
    });
    // The comparison period is the same length immediately before: it holds the 31 March entry.
    expect(result.previous.confirmedMinutes).toBe(60);
    expect(result.unallocatedPendingEntriesAllTime).toBeGreaterThanOrEqual(1);

    const resolved = await resolveFilters(pool, { period: 'this_quarter' }, new Date('2026-06-30T20:00:00Z'));
    // 30 June 20:00 UTC is already 1 July in Asia/Kolkata: Q2 of FY 2026-27.
    expect(resolved.period).toEqual({ from: '2026-07-01', toExclusive: '2026-10-01', label: 'Q2 FY 2026-27' });
  });

  test('every total equals its breakdown, trend and drill-down to the minute', async () => {
    const filters = range('2026-04-01', '2026-07-01');
    const headline = await overview(pool, filters);
    for (const groupBy of ['client', 'employee', 'category'] as const) {
      const rows = await breakdown(pool, filters, groupBy);
      expect(sum(rows.map((row) => row.minutes))).toBe(headline.confirmedMinutes);
      expect(sum(rows.map((row) => row.pending_minutes))).toBe(headline.pendingMinutes);
    }
    for (const bucket of ['day', 'week', 'month'] as const) {
      const buckets = await trend(pool, filters, bucket);
      expect(sum(buckets.map((row) => row.minutes))).toBe(headline.confirmedMinutes);
      expect(sum(buckets.map((row) => row.pendingMinutes))).toBe(headline.pendingMinutes);
    }
    const months = await trend(pool, filters, 'month');
    expect(months.map((row) => row.bucket)).toEqual(['2026-04-01', '2026-05-01', '2026-06-01']);
    const confirmed = await allEntries(filters, 'confirmed');
    expect(sum(confirmed.items.map((item) => item.minutes))).toBe(headline.confirmedMinutes);
    expect(confirmed.items).toHaveLength(headline.confirmedEntries);
    const pending = await allEntries(filters, 'pending');
    expect(sum(pending.items.map((item) => item.minutes))).toBe(headline.pendingMinutes);
    expect(confirmed.totals.confirmedMinutes).toBe(headline.confirmedMinutes);

    // Cross-filter: one employee, one category, one client; drill-down equals the clicked cell.
    const cell = range('2026-04-01', '2026-07-01', { employeeId: ids.ravi, categoryId: ids.gst });
    const rows = await breakdown(pool, cell, 'client');
    expect(rows.map((row) => [row.id, row.minutes])).toEqual([[ids.beta, 240]]);
    const drill = await allEntries({ ...cell, clientId: ids.beta }, 'confirmed');
    expect(sum(drill.items.map((item) => item.minutes))).toBe(240);
  });

  test('pending entries without a client form their own unallocated group', async () => {
    const rows = await breakdown(pool, range('2026-04-01', '2026-07-01', { employeeId: ids.asha }), 'client');
    expect(rows.find((row) => row.id === null)).toMatchObject({ name: null, minutes: 0, pending_minutes: 20 });
  });

  test('a merge moves totals to the survivor and old IDs still resolve', async () => {
    const filters = range('2026-04-01', '2026-07-01');
    const before = await breakdown(pool, filters, 'client');
    const combined = sum(before.filter((row) => row.id === ids.alpha || row.id === ids.beta).map((row) => row.minutes));
    await mergeClients(pool, ids.admin, ids.beta, ids.alpha);
    const after = await breakdown(pool, filters, 'client');
    expect(after.find((row) => row.id === ids.beta)).toBeUndefined();
    expect(after.find((row) => row.id === ids.alpha)!.minutes).toBe(combined);
    const { filters: old } = await resolveFilters(pool, { ...filters, clientId: ids.beta });
    expect(old.clientId).toBe(ids.alpha);
    expect((await overview(pool, old)).confirmedMinutes).toBe(combined);
  });

  test('deleting an email removes exactly its minutes from every figure', async () => {
    const filters = range('2026-04-01', '2026-07-01');
    const before = await overview(pool, filters);
    await deleteEmail(pool, store, ids.admin, emailIds[1]!);
    const after = await overview(pool, filters);
    expect(after.confirmedMinutes).toBe(before.confirmedMinutes - 240 - 75);
    const confirmed = await allEntries(filters, 'confirmed');
    expect(sum(confirmed.items.map((item) => item.minutes))).toBe(after.confirmedMinutes);
  });

  test('missing days and CSV export use the same filters', async () => {
    const days = await missingDays(pool, range('2026-04-06', '2026-04-08', { employeeId: ids.asha }));
    expect(days).toEqual([{ employeeId: ids.asha, employeeName: `Asha ${tag}`, day: '2026-04-07' }]);
    // Days after today are not missing yet: on 7 April only the 6th and 7th can be.
    const early = await missingDays(
      pool,
      range('2026-04-06', '2026-04-11', { employeeId: ids.asha }),
      new Date('2026-04-07T12:00:00Z'),
    );
    expect(early.map((day) => day.day)).toEqual(['2026-04-07']);
    await email([
      {
        employee: ids.asha,
        client: ids.alpha,
        category: ids.gst,
        minutes: 10,
        date: '2026-04-20',
        description: '=SUM(A1:A9)',
      },
    ]);
    const csv = await entriesCsv(pool, range('2026-04-20', '2026-04-21', { employeeId: ids.asha }), 'confirmed');
    expect(csv.split('\r\n')[1]).toBe(`2026-04-20,confirmed,Asha ${tag},Alpha ${tag},GST ${tag},10,0.17,'=SUM(A1:A9)`);
  });

  test('the reporting role reads only the reporting views and cannot write', async () => {
    for (const table of [
      'emails',
      'time_entries',
      'ai_connections',
      'gmail_connections',
      'clients',
      'entity_audit_log',
    ]) {
      await expect(asReporting(pool, (client) => client.query(`SELECT 1 FROM ${table} LIMIT 1`))).rejects.toThrow(
        `permission denied for table ${table}`,
      );
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE timesight_reporting');
      await expect(client.query('DELETE FROM reporting_pending_entries')).rejects.toThrow('permission denied');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    await expect(
      asReporting(pool, (reporting) => reporting.query("UPDATE firm_settings SET timezone='UTC'")),
    ).rejects.toThrow(/read-only transaction|permission denied/);
    const columns = await pool.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name='reporting_entries'",
    );
    const names = columns.rows.map((row) => row.column_name);
    for (const secret of ['subject', 'body_text', 'raw_object_key', 'pan_ciphertext', 'gstin_ciphertext']) {
      expect(names).not.toContain(secret);
    }
  });

  test('12 months of synthetic entries report within the dashboard budget', async () => {
    const id = randomUUID();
    const run = randomUUID();
    emailIds.push(id);
    await pool.query(
      `INSERT INTO emails(id,gmail_connection_id,gmail_message_id,employee_id,sent_at,raw_object_key,status)
       VALUES ($1,$2,$3,$4,now(),$5,'processed')`,
      [id, ids.gmail, `msg-${id}`, ids.ravi, `synthetic://${id}`],
    );
    await pool.query("INSERT INTO extraction_runs(id,email_id,run_number,status) VALUES ($1,$2,1,'completed')", [
      run,
      id,
    ]);
    // About 30 people x 250 days x 8 lines: 60,000 entries over a financial year.
    await pool.query(
      `INSERT INTO time_entries(id,email_id,extraction_run_id,employee_id,client_id,category_id,description,minutes,
         work_date,status,confirmation_source,confirmed_at,source_ref)
       SELECT gen_random_uuid(),$1,$2,$3,CASE WHEN n % 2 = 0 THEN $4::uuid ELSE $5::uuid END,
         CASE WHEN n % 3 = 0 THEN $6::uuid ELSE $7::uuid END,'load',30 + n % 90,
         date '2025-04-01' + (n % 365),CASE WHEN n % 20 = 0 THEN 'needs_review' ELSE 'confirmed' END,
         CASE WHEN n % 20 = 0 THEN NULL ELSE 'auto' END,CASE WHEN n % 20 = 0 THEN NULL ELSE now() END,'load:'||n
       FROM generate_series(1,60000) AS n`,
      [id, run, ids.ravi, ids.alpha, ids.alpha, ids.gst, ids.audit],
    );
    await pool.query('ANALYZE time_entries');
    const filters = range('2025-04-01', '2026-04-01');
    const started = Date.now();
    const [headline, groups, weeks, page] = await Promise.all([
      overview(pool, filters),
      breakdown(pool, filters, 'category'),
      trend(pool, filters, 'week'),
      entries(pool, { ...filters, categoryId: ids.gst }, { status: 'confirmed', limit: 100 }),
    ]);
    const elapsed = Date.now() - started;
    expect(headline.confirmedEntries + headline.pendingEntries).toBeGreaterThanOrEqual(60000);
    expect(sum(groups.map((row) => row.minutes))).toBe(headline.confirmedMinutes);
    expect(sum(weeks.map((row) => row.minutes))).toBe(headline.confirmedMinutes);
    expect(page.items).toHaveLength(100);
    expect(elapsed).toBeLessThan(2000);
    // Loading 60,000 rows takes a few seconds on its own; only the report queries are timed.
  }, 60_000);
});
