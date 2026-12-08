import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { persistSyntheticEmail } from '../src/ingestion/persist-synthetic';
import { compileHoursQuery } from '../src/domain/report-query';
import { normalizeClientName } from '../src/domain/client-name';
import { configurePgTypes } from '../src/database/pg-types';
import { resolveEntry } from '../src/review/resolve-entry';
import { discardEntry } from '../src/review/discard-entry';
import { getHoursReport } from '../src/reports/hours-report';
import { bindGoogleUser } from '../src/auth/bind-google-user';
import { createClient } from '../src/clients/create-client';

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration('synthetic ingestion on PostgreSQL', () => {
  let pool: Pool;
  const employeeId = randomUUID();
  const connectionId = randomUUID();
  const clientId = randomUUID();
  const categoryId = randomUUID();
  const adminId = randomUUID();
  const messageId = `synthetic-test-${randomUUID()}`;
  let pendingEntryId: string;

  beforeAll(async () => {
    configurePgTypes();
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await pool.query('INSERT INTO employees(id,name,email) VALUES ($1,$2,$3)', [
      employeeId,
      'Test Employee',
      `${employeeId}@example.test`,
    ]);
    await pool.query(
      `INSERT INTO gmail_connections
      (id,google_account,connected_at,connection_start_at,status)
      VALUES ($1,$2,now(),now(),'connected')`,
      [connectionId, `${connectionId}@example.test`],
    );
    await pool.query('INSERT INTO clients(id,canonical_name) VALUES ($1,$2)', [clientId, 'Sharma & Sons']);
    await pool.query(
      `INSERT INTO client_aliases(id,client_id,alias_text,normalized_text,source)
      VALUES ($1,$2,$3,$4,'seed')`,
      [randomUUID(), clientId, 'Sharma & Sons', normalizeClientName('Sharma & Sons')],
    );
    await pool.query('INSERT INTO categories(id,name,description) VALUES ($1,$2,$3)', [
      categoryId,
      'GST',
      'Goods and Services Tax work',
    ]);
    await pool.query('INSERT INTO app_users(id,email) VALUES ($1,$2)', [adminId, `${adminId}@example.test`]);
    await pool.query("INSERT INTO app_user_roles(user_id,role) VALUES ($1,'admin')", [adminId]);
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query('DELETE FROM emails WHERE gmail_connection_id = $1', [connectionId]);
    await pool.query('DELETE FROM client_aliases WHERE client_id = $1', [clientId]);
    await pool.query('DELETE FROM categories WHERE id = $1', [categoryId]);
    await pool.query('DELETE FROM clients WHERE id = $1', [clientId]);
    await pool.query('DELETE FROM gmail_connections WHERE id = $1', [connectionId]);
    await pool.query('DELETE FROM employees WHERE id = $1', [employeeId]);
    // Confirmations audit learned aliases under the admin.
    await pool.query('DELETE FROM entity_audit_log WHERE changed_by_id = $1', [adminId]);
    await pool.query('DELETE FROM app_user_roles WHERE user_id = $1', [adminId]);
    await pool.query('DELETE FROM app_users WHERE id = $1', [adminId]);
    await pool.end();
  });

  test('ignores unlisted sender without storing its body', async () => {
    const result = await persistSyntheticEmail(pool, {
      connectionId,
      gmailMessageId: `${messageId}-other`,
      sender: 'unknown@example.test',
      sentAt: new Date('2026-12-07T20:00:00Z'),
      subject: 'Timesheet',
      body: 'Private email body',
    });
    expect(result).toMatchObject({ ignored: true, entries: 0 });
    const stored = await pool.query('SELECT id FROM emails WHERE gmail_message_id = $1', [`${messageId}-other`]);
    expect(stored.rowCount).toBe(0);
  });

  test('persists confirmed and pending lines once, with SQL totals', async () => {
    const fixture = {
      connectionId,
      gmailMessageId: messageId,
      sender: `${employeeId}@example.test`,
      sentAt: new Date('2026-12-07T20:00:00Z'),
      subject: 'Timesheet',
      body: 'Sharma & Sons | GSTR-3B filing | 2h\nUnknown Client | ITR draft | unknown',
    };
    const first = await persistSyntheticEmail(pool, fixture);
    expect(first).toMatchObject({ duplicate: false, entries: 2, pending: 1 });
    const second = await persistSyntheticEmail(pool, fixture);
    expect(second).toMatchObject({ duplicate: true, entries: 0 });
    const entries = await pool.query(
      'SELECT id,status,minutes,work_date,work_date_inferred FROM time_entries WHERE email_id = $1 ORDER BY source_ref',
      [first.emailId],
    );
    expect(entries.rowCount).toBe(2);
    expect(entries.rows[0]).toMatchObject({ status: 'confirmed', minutes: 120, work_date_inferred: true });
    expect(entries.rows[0].work_date).toBe('2026-12-08');
    expect(entries.rows[1]).toMatchObject({ status: 'needs_review', minutes: null });
    pendingEntryId = entries.rows[1].id;

    const query = compileHoursQuery({ from: '2026-12-08', toExclusive: '2026-12-09', clientId }, 'confirmed');
    const total = await pool.query(query.sql, query.values);
    expect(total.rows[0]).toMatchObject({ minutes: '120', entry_count: '1' });
  });

  test('admin review moves pending minutes into SQL totals with an audit record', async () => {
    await expect(
      resolveEntry(pool, pendingEntryId, adminId, {
        clientId,
        categoryId,
        minutes: 60,
        workDate: '2026-02-30',
      }),
    ).rejects.toThrow('Invalid work date');
    await pool.query('UPDATE clients SET active = false WHERE id = $1', [clientId]);
    await expect(
      resolveEntry(pool, pendingEntryId, adminId, {
        clientId,
        categoryId,
        minutes: 60,
        workDate: '2026-12-08',
      }),
    ).rejects.toThrow('Client must be active');
    await pool.query('UPDATE clients SET active = true WHERE id = $1', [clientId]);
    await pool.query('UPDATE categories SET active = false WHERE id = $1', [categoryId]);
    await expect(
      resolveEntry(pool, pendingEntryId, adminId, {
        clientId,
        categoryId,
        minutes: 60,
        workDate: '2026-12-08',
      }),
    ).rejects.toThrow('Category must be active');
    await pool.query('UPDATE categories SET active = true WHERE id = $1', [categoryId]);
    await expect(
      resolveEntry(pool, pendingEntryId, randomUUID(), {
        clientId,
        categoryId,
        minutes: 60,
        workDate: '2026-12-08',
      }),
    ).rejects.toThrow('Admin role required');
    const resolved = await resolveEntry(pool, pendingEntryId, adminId, {
      clientId,
      categoryId,
      minutes: 60,
      workDate: '2026-12-08',
    });
    expect(resolved).toMatchObject({ status: 'confirmed', minutes: 60, version: 2 });
    const report = await getHoursReport(pool, { from: '2026-12-08', toExclusive: '2026-12-09', clientId });
    expect(report).toMatchObject({ confirmedMinutes: 180, knownPendingMinutes: 0, confirmedEntries: 2 });
    const audit = await pool.query('SELECT before_json,after_json FROM entry_audit_log WHERE entry_id = $1', [
      pendingEntryId,
    ]);
    expect(audit.rowCount).toBe(1);
    expect(audit.rows[0].before_json.status).toBe('needs_review');
    expect(audit.rows[0].after_json.status).toBe('confirmed');
  });

  test('discard closes a pending review and records the admin', async () => {
    const email = await persistSyntheticEmail(pool, {
      connectionId,
      gmailMessageId: `${messageId}-discard`,
      sender: `${employeeId}@example.test`,
      sentAt: new Date('2026-12-07T20:00:00Z'),
      subject: 'Timesheet',
      body: 'Unknown Client | Unclear work | unknown',
    });
    const entry = await pool.query('SELECT id FROM time_entries WHERE email_id = $1', [email.emailId]);
    const id = entry.rows[0].id as string;
    await expect(discardEntry(pool, id, randomUUID())).rejects.toThrow('Admin role required');
    expect(await discardEntry(pool, id, adminId)).toMatchObject({ status: 'discarded', version: 2 });
    await expect(discardEntry(pool, id, adminId)).rejects.toThrow('Entry is not pending review');
    const reasons = await pool.query('SELECT resolved_at FROM review_reasons WHERE entry_id = $1', [id]);
    expect(reasons.rows.every((row) => row.resolved_at !== null)).toBe(true);
    const audit = await pool.query('SELECT action,changed_by_id FROM entry_audit_log WHERE entry_id = $1', [id]);
    expect(audit.rows[0]).toMatchObject({ action: 'review_discard', changed_by_id: adminId });
  });

  test('binds an allow-listed Google account once and rejects another subject', async () => {
    const email = `${adminId}@example.test`;
    expect(await bindGoogleUser(pool, { sub: 'google-sub-1', email, emailVerified: true })).toBe(adminId);
    expect(await bindGoogleUser(pool, { sub: 'google-sub-1', email, emailVerified: true })).toBe(adminId);
    await expect(bindGoogleUser(pool, { sub: 'google-sub-2', email, emailVerified: true })).rejects.toThrow(
      'Google account does not match',
    );
    await expect(bindGoogleUser(pool, { sub: 'google-sub-1', email, emailVerified: false })).rejects.toThrow(
      'Unverified',
    );
  });

  test('creates a reviewable client with exact alias and audit history', async () => {
    const name = `New Client ${randomUUID()}`;
    const created = await createClient(pool, name, adminId);
    try {
      const alias = await pool.query('SELECT client_id FROM client_aliases WHERE normalized_text = $1', [
        normalizeClientName(name),
      ]);
      expect(alias.rows[0].client_id).toBe(created.id);
      await expect(createClient(pool, name, adminId)).rejects.toThrow('already exists');
      await expect(createClient(pool, `Other ${randomUUID()}`, randomUUID())).rejects.toThrow('Admin role required');
      const audit = await pool.query('SELECT action,changed_by_id FROM entity_audit_log WHERE entity_id = $1', [
        created.id,
      ]);
      expect(audit.rows[0]).toMatchObject({ action: 'create', changed_by_id: adminId });
    } finally {
      await pool.query('DELETE FROM client_aliases WHERE client_id = $1', [created.id]);
      await pool.query('DELETE FROM clients WHERE id = $1', [created.id]);
      await pool.query('DELETE FROM entity_audit_log WHERE entity_id = $1', [created.id]);
    }
  });
});
