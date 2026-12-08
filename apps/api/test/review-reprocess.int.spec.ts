import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import {
  addAlias,
  approveLayout,
  createCategory,
  listPendingLayouts,
  removeAlias,
  updateCategory,
} from '../src/admin/admin-reference';
import { AiGateway } from '../src/ai/ai-gateway';
import type { DatabaseService } from '../src/database/database.module';
import { recordCorrection, requestReprocess } from '../src/extraction/reprocess';
import { EmailProcessingService } from '../src/ingestion/email-processor';
import { resolveEntry } from '../src/review/resolve-entry';
import {
  acceptInTransaction,
  bulkAssignClientInTransaction,
  bulkReview,
  BulkReviewError,
  editConfirmedInTransaction,
  withTransaction,
} from '../src/review/review-actions';
import { listReviewQueue } from '../src/review/review-queue';
import { EnvelopeService, EnvironmentKeyProvider } from '../src/security/envelope';
import { LocalObjectStore } from '../src/storage/object-store';
import { csv, mimeMessage, workbook, XLSX_TYPE } from './fixtures/timesheets';

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration('reprocessing, corrections, review queue and admin APIs on PostgreSQL', () => {
  const envelope = new EnvelopeService(
    new EnvironmentKeyProvider({
      ACTIVE_KEY_ID: 'k1',
      ENCRYPTION_KEYS_JSON: JSON.stringify({ k1: randomBytes(32).toString('base64') }),
    }),
  );
  const tag = randomBytes(4).toString('hex');
  const ids = {
    employee: randomUUID(),
    other: randomUUID(),
    gmail: randomUUID(),
    admin: randomUUID(),
    viewer: randomUUID(),
    known: randomUUID(),
  };
  const known = `Known Client ${tag}`;
  const createdCategories: string[] = [];
  const categoryIds: Record<string, string> = {};
  const clientIds: string[] = [ids.known];
  let pool: Pool;
  let directory: string;
  let store: LocalObjectStore;
  let processor: EmailProcessingService;

  const makeProcessor = (target: Pool) => {
    const database = { pool: target } as DatabaseService;
    return new EmailProcessingService(database, store, new AiGateway(database, envelope, new Map()));
  };

  let day = 0;
  /** Each email gets a fresh past day so the 12-hour day-total rule never couples tests. */
  async function queue(raw: Buffer, options: { subject?: string; employee?: string } = {}) {
    day += 1;
    const object = await store.put(raw, 'message/rfc822');
    const id = randomUUID();
    await pool.query(
      `INSERT INTO emails(id,gmail_connection_id,gmail_message_id,employee_id,sent_at,subject,raw_object_key,
         raw_sha256,raw_size_bytes,status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'queued')`,
      [
        id,
        ids.gmail,
        `msg-${id}`,
        options.employee ?? ids.employee,
        `2026-10-${String(day).padStart(2, '0')}T06:30:00Z`,
        options.subject ?? 'Timesheet',
        object.key,
        object.sha256,
        object.size,
      ],
    );
    return id;
  }
  const sheetEmail = (rows: string[][], options: { subject?: string; employee?: string } = {}) =>
    queue(
      mimeMessage({
        from: 'fixture@example.test',
        subject: options.subject,
        body: 'Attached.',
        attachments: [{ filename: 'hours.csv', contentType: 'text/csv', content: csv(rows) }],
      }),
      options,
    );
  const drain = async (target = processor) => {
    const outcomes = [];
    for (let outcome = await target.processOne(); outcome; outcome = await target.processOne()) outcomes.push(outcome);
    return outcomes;
  };
  const active = async (emailId: string) =>
    (
      await pool.query<{
        id: string;
        source_ref: string;
        status: string;
        minutes: number | null;
        client_id: string | null;
        work_date: string;
        version: number;
      }>(
        `SELECT id,source_ref,status,minutes,client_id,work_date::text,version FROM time_entries
         WHERE email_id=$1 AND status IN ('confirmed','needs_review') ORDER BY source_ref`,
        [emailId],
      )
    ).rows;
  const confirmedMinutes = async (emailIds: string[]) =>
    Number(
      (
        await pool.query<{ minutes: string }>(
          "SELECT COALESCE(SUM(minutes),0)::text AS minutes FROM time_entries WHERE email_id = ANY($1::uuid[]) AND status='confirmed'",
          [emailIds],
        )
      ).rows[0]!.minutes,
    );
  const header = ['Client', 'Task', 'Hours', 'Date'];

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    directory = await mkdtemp(join(tmpdir(), 'timesight-review-'));
    store = new LocalObjectStore(envelope, directory);
    processor = makeProcessor(pool);
    await pool.query('INSERT INTO employees(id,name,email) VALUES ($1,$2,$3),($4,$5,$6)', [
      ids.employee,
      'Fixture',
      `${ids.employee}@example.test`,
      ids.other,
      'Other',
      `${ids.other}@example.test`,
    ]);
    await pool.query(
      `INSERT INTO gmail_connections(id,google_account,connected_at,connection_start_at,status)
       VALUES ($1,$2,now(),now(),'disconnected')`,
      [ids.gmail, `${ids.gmail}@example.test`],
    );
    await pool.query('INSERT INTO app_users(id,email) VALUES ($1,$2),($3,$4)', [
      ids.admin,
      `${ids.admin}@example.test`,
      ids.viewer,
      `${ids.viewer}@example.test`,
    ]);
    await pool.query("INSERT INTO app_user_roles(user_id,role) VALUES ($1,'admin'),($2,'owner')", [
      ids.admin,
      ids.viewer,
    ]);
    await pool.query('INSERT INTO clients(id,canonical_name) VALUES ($1,$2)', [ids.known, known]);
    await pool.query(
      `INSERT INTO client_aliases(id,client_id,alias_text,normalized_text,source) VALUES ($1,$2,$3,$4,'seed')`,
      [randomUUID(), ids.known, known, `known client ${tag}`],
    );
    for (const name of ['GST', 'Audit']) {
      const created = await pool.query<{ id: string }>(
        `INSERT INTO categories(id,name,description) VALUES ($1,$2,'fixture') ON CONFLICT(name) DO NOTHING RETURNING id`,
        [randomUUID(), name],
      );
      if (created.rows[0]) createdCategories.push(created.rows[0].id);
      categoryIds[name] = (
        await pool.query<{ id: string }>('SELECT id FROM categories WHERE name=$1', [name])
      ).rows[0]!.id;
    }
  });

  afterAll(async () => {
    if (pool) {
      const employees = [ids.employee, ids.other];
      const admins = [ids.admin, ids.viewer];
      await pool.query('DELETE FROM emails WHERE employee_id = ANY($1::uuid[])', [employees]);
      await pool.query('DELETE FROM sheet_layout_mappings WHERE employee_id = ANY($1::uuid[])', [employees]);
      await pool.query('DELETE FROM learning_examples WHERE confirmed_by_id = ANY($1::uuid[])', [admins]);
      await pool.query('DELETE FROM client_aliases WHERE client_id = ANY($1::uuid[])', [clientIds]);
      await pool.query('DELETE FROM clients WHERE id = ANY($1::uuid[])', [clientIds]);
      const categories = await pool.query<{ id: string }>(
        "SELECT entity_id AS id FROM entity_audit_log WHERE entity_type='category' AND action='create' AND changed_by_id=$1",
        [ids.admin],
      );
      await pool.query('DELETE FROM categories WHERE id = ANY($1::uuid[])', [
        [...createdCategories, ...categories.rows.map((row) => row.id)],
      ]);
      await pool.query('DELETE FROM entity_audit_log WHERE changed_by_id = ANY($1::uuid[])', [admins]);
      await pool.query('DELETE FROM gmail_connections WHERE id=$1', [ids.gmail]);
      await pool.query('DELETE FROM employees WHERE id = ANY($1::uuid[])', [employees]);
      await pool.query('DELETE FROM app_user_roles WHERE user_id = ANY($1::uuid[])', [admins]);
      await pool.query('DELETE FROM app_users WHERE id = ANY($1::uuid[])', [admins]);
      await pool.end();
    }
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  describe('T11 reprocessing', () => {
    let emailId: string;

    test('replaying an email is idempotent: pending and auto-confirmed rows are superseded and re-created once', async () => {
      emailId = await sheetEmail([
        header,
        [known, 'GST', '2', '01/10/2026'],
        [`Mystery ${tag}`, 'GST', '1', '01/10/2026'],
      ]);
      await drain();
      const first = await active(emailId);
      expect(first.map((row) => row.status)).toEqual(['confirmed', 'needs_review']);
      const attachment = await pool.query('SELECT object_key FROM email_attachments WHERE email_id=$1', [emailId]);

      await requestReprocess(pool, ids.admin, [emailId]);
      expect(await drain()).toEqual([
        expect.objectContaining({ status: 'partial', entries: 2, kept: 0, superseded: 2 }),
      ]);
      const second = await active(emailId);
      expect(second.map((row) => [row.source_ref, row.status, row.minutes])).toEqual(
        first.map((row) => [row.source_ref, row.status, row.minutes]),
      );
      // An automatic confirmation is not an Admin decision: the new run replaces it.
      expect(second[0]!.id).not.toBe(first[0]!.id);
      expect(second[1]!.id).not.toBe(first[1]!.id);
      const autoAudit = await pool.query(
        "SELECT before_json FROM entry_audit_log WHERE entry_id=$1 AND action='reprocess_supersede'",
        [first[0]!.id],
      );
      expect(autoAudit.rows).toEqual([{ before_json: { status: 'confirmed' } }]);
      const old = await pool.query<{ status: string; superseded_by_id: string; run_number: number }>(
        `SELECT t.status,t.superseded_by_id,r.run_number FROM time_entries t
         JOIN extraction_runs r ON r.id=t.superseded_in_run_id WHERE t.id=$1`,
        [first[1]!.id],
      );
      expect(old.rows).toEqual([{ status: 'superseded', superseded_by_id: second[1]!.id, run_number: 2 }]);
      const reasons = await pool.query('SELECT 1 FROM review_reasons WHERE entry_id=$1 AND resolved_at IS NULL', [
        first[1]!.id,
      ]);
      expect(reasons.rowCount).toBe(0);
      // The attachment object is reused, not stored a second time.
      expect((await pool.query('SELECT object_key FROM email_attachments WHERE email_id=$1', [emailId])).rows).toEqual(
        attachment.rows,
      );
    });

    test('an Admin correction survives reprocessing and nothing is duplicated', async () => {
      const pending = (await active(emailId)).find((row) => row.status === 'needs_review')!;
      await resolveEntry(pool, pending.id, ids.admin, {
        clientId: ids.known,
        categoryId: categoryIds.GST!,
        minutes: 45,
        workDate: '2026-10-01',
      });
      await requestReprocess(pool, ids.admin, [emailId]);
      // The Admin-resolved row is kept; the auto-confirmed one is re-created by the new run.
      expect(await drain()).toEqual([
        expect.objectContaining({ status: 'processed', entries: 1, kept: 1, superseded: 1 }),
      ]);
      const rows = await active(emailId);
      expect(rows.map((row) => [row.status, row.minutes])).toEqual([
        ['confirmed', 120],
        ['confirmed', 45],
      ]);
      const runs = await pool.query('SELECT count(*)::int AS count FROM extraction_runs WHERE email_id=$1', [emailId]);
      expect(runs.rows[0].count).toBe(3);
    });

    test('a failure inside the processing transaction rolls back every supersession', async () => {
      const id = await sheetEmail([header, [`Rollback ${tag}`, 'GST', '1', '02/10/2026']]);
      await drain();
      const before = await active(id);
      await requestReprocess(pool, ids.admin, [id]);
      const failingPool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
      // Fail the successor-link statement, which runs after supersession and inserts in the same transaction.
      failingPool.on('connect', (client) => {
        const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        (client as unknown as { query: (...args: unknown[]) => Promise<unknown> }).query = (...args: unknown[]) =>
          typeof args[0] === 'string' && args[0].includes('superseded_by_id=new.id')
            ? Promise.reject(new Error('injected failure'))
            : query(...args);
      });
      try {
        expect(await makeProcessor(failingPool).processOne()).toMatchObject({ status: 'retry' });
      } finally {
        await failingPool.end();
      }
      expect(await active(id)).toEqual(before);
      const runs = await pool.query('SELECT count(*)::int AS count FROM extraction_runs WHERE email_id=$1', [id]);
      expect(runs.rows[0].count).toBe(1);
      await pool.query('UPDATE emails SET processing_available_at=now() WHERE id=$1', [id]);
      expect(await drain()).toEqual([expect.objectContaining({ superseded: 1, entries: 1 })]);
    });

    test('concurrent workers process a reprocessed email exactly once', async () => {
      const id = await sheetEmail([header, [known, 'Audit', '3', '03/10/2026']]);
      await drain();
      await requestReprocess(pool, ids.admin, [id]);
      const second = makeProcessor(pool);
      const outcomes = await Promise.all([processor.processOne(), second.processOne()]);
      expect(outcomes.filter(Boolean)).toHaveLength(1);
      expect(await active(id)).toEqual([expect.objectContaining({ status: 'confirmed', minutes: 180 })]);
    });

    test('reprocess requests are Admin-only, reject busy or synthetic emails, and are all or nothing', async () => {
      const id = await sheetEmail([header, [known, 'GST', '1', '04/10/2026']]);
      await expect(requestReprocess(pool, ids.admin, [id])).rejects.toMatchObject({ code: 'EMAIL_BUSY' });
      await drain();
      await expect(requestReprocess(pool, ids.viewer, [id])).rejects.toMatchObject({ code: 'ADMIN_REQUIRED' });
      const synthetic = randomUUID();
      await pool.query(
        `INSERT INTO emails(id,gmail_connection_id,gmail_message_id,employee_id,sent_at,raw_object_key,status)
         VALUES ($1,$2,$3,$4,now(),'synthetic://fixture','processed')`,
        [synthetic, ids.gmail, `synthetic-${synthetic}`, ids.employee],
      );
      await expect(requestReprocess(pool, ids.admin, [id, synthetic])).rejects.toMatchObject({
        code: 'EMAIL_NOT_REPROCESSABLE',
      });
      const status = await pool.query('SELECT status FROM emails WHERE id=$1', [id]);
      expect(status.rows[0].status).toBe('processed');
    });
  });

  describe('T11 correction emails', () => {
    test('a correction supersedes only the corrected day, so totals never double count', async () => {
      const original = await sheetEmail([header, [known, 'GST', '2', '05/10/2026'], [known, 'GST', '3', '06/10/2026']]);
      await drain();
      const correction = await sheetEmail([header, [known, 'GST', '1', '06/10/2026']], {
        subject: 'Revised timesheet',
      });
      await drain();
      const reason = await pool.query('SELECT status,status_reason FROM emails WHERE id=$1', [correction]);
      expect(reason.rows[0]).toEqual({ status: 'processed', status_reason: 'possible_correction' });
      expect(await confirmedMinutes([original, correction])).toBe(120 + 180 + 60);

      const result = await recordCorrection(pool, ids.admin, {
        correctingEmailId: correction,
        originalEmailId: original,
        workDates: ['2026-10-06'],
      });
      expect(result.superseded).toEqual({ confirmed: 1, pending: 0 });
      expect(await confirmedMinutes([original, correction])).toBe(120 + 60);
      const audit = await pool.query(
        "SELECT changed_by_id,before_json FROM entry_audit_log WHERE action='correction_supersede' AND entry_id IN (SELECT id FROM time_entries WHERE email_id=$1)",
        [original],
      );
      expect(audit.rows).toEqual([{ changed_by_id: ids.admin, before_json: { status: 'confirmed' } }]);

      // Reprocessing the original re-applies the correction instead of restoring the old day.
      await requestReprocess(pool, ids.admin, [original]);
      await drain();
      expect(await confirmedMinutes([original, correction])).toBe(120 + 60);
      expect((await active(original)).map((row) => row.work_date)).toEqual(['2026-10-05']);

      await expect(
        recordCorrection(pool, ids.admin, { correctingEmailId: correction, originalEmailId: original }),
      ).rejects.toMatchObject({ code: 'CORRECTION_EXISTS' });
      await expect(
        recordCorrection(pool, ids.admin, { correctingEmailId: original, originalEmailId: correction }),
      ).rejects.toMatchObject({ code: 'CORRECTION_CYCLE' });
    });

    test('a correction must come from the same employee and from a processed email', async () => {
      const mine = await sheetEmail([header, [known, 'GST', '1', '07/10/2026']]);
      const theirs = await sheetEmail([header, [known, 'GST', '1', '07/10/2026']], { employee: ids.other });
      await drain();
      await expect(
        recordCorrection(pool, ids.admin, { correctingEmailId: theirs, originalEmailId: mine }),
      ).rejects.toMatchObject({ code: 'EMPLOYEE_MISMATCH' });
      const queued = await sheetEmail([header, [known, 'GST', '1', '08/10/2026']]);
      await expect(
        recordCorrection(pool, ids.admin, { correctingEmailId: queued, originalEmailId: mine }),
      ).rejects.toMatchObject({ code: 'CORRECTING_EMAIL_NOT_PROCESSED' });
      await drain();
    });
  });

  describe('T12 review queue and actions', () => {
    const newco = `Newco Traders ${tag}`;
    let incompleteEmail: string;

    beforeAll(async () => {
      // Three pending entries share one unknown client spelling; one also lacks hours.
      await sheetEmail([
        header,
        [newco, 'GST', '1', '10/10/2026'],
        [`newco traders ${tag}`, 'Audit', '2', '10/10/2026'],
      ]);
      incompleteEmail = await sheetEmail([header, [newco, 'GST', 'abc', '11/10/2026']]);
      await drain();
    });

    test('the queue groups by reason, names suggestions, traces the source and pages without gaps', async () => {
      const queue = await listReviewQueue(pool, { reason: 'unknown_client', limit: 100 });
      const mine = queue.items.filter((item) => item.clientNameRaw?.toLowerCase() === newco.toLowerCase());
      expect(mine).toHaveLength(3);
      expect(queue.counts.unknown_client).toBeGreaterThanOrEqual(3);
      expect(queue.counts.invalid_hours).toBeGreaterThanOrEqual(1);
      const item = mine[0]!;
      expect(item.sameNamePending).toBe(2);
      expect(item.source).toMatchObject({
        employeeName: 'Fixture',
        attachmentFilename: 'hours.csv',
        provider: 'deterministic',
        gmailMessageId: expect.stringMatching(/^msg-/),
      });
      expect(item.source.sourceRef).toMatch(/^att:/);
      expect(item.reasons.map((reason) => reason.code)).toContain('unknown_client');
      const unknown = item.reasons.find((reason) => reason.code === 'unknown_client')!;
      for (const candidate of unknown.clientCandidates) expect(candidate.name).toEqual(expect.any(String));

      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await listReviewQueue(pool, { limit: 2, cursor });
        seen.push(...page.items.map((entry) => entry.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      const all = await listReviewQueue(pool, { limit: 100 });
      expect(seen).toEqual(all.items.map((entry) => entry.id));
      expect(new Set(seen).size).toBe(seen.length);
    });

    test('bulk client resolution assigns every matching spelling, learns the alias and confirms complete entries', async () => {
      const created = randomUUID();
      clientIds.push(created);
      await pool.query('INSERT INTO clients(id,canonical_name) VALUES ($1,$2)', [created, newco]);
      await pool.query(
        `INSERT INTO client_aliases(id,client_id,alias_text,normalized_text,source) VALUES ($1,$2,$3,$4,'admin')`,
        [randomUUID(), created, `Newco Canonical ${tag}`, `newco canonical ${tag}`],
      );
      await expect(
        withTransaction(pool, (client) => bulkAssignClientInTransaction(client, ids.viewer, newco, created)),
      ).rejects.toMatchObject({ code: 'ADMIN_REQUIRED' });
      const result = await withTransaction(pool, (client) =>
        bulkAssignClientInTransaction(client, ids.admin, newco, created),
      );
      expect(result).toEqual({ matched: 3, confirmed: 2, stillPending: 1 });
      const remaining = await active(incompleteEmail);
      expect(remaining).toEqual([expect.objectContaining({ status: 'needs_review', client_id: created })]);
      const open = await pool.query<{ code: string }>(
        'SELECT code FROM review_reasons WHERE entry_id=$1 AND resolved_at IS NULL ORDER BY code',
        [remaining[0]!.id],
      );
      expect(open.rows.map((row) => row.code)).toEqual(['invalid_hours', 'low_confidence']);
      const alias = await pool.query('SELECT client_id,source FROM client_aliases WHERE normalized_text=$1', [
        `newco traders ${tag}`,
      ]);
      expect(alias.rows).toEqual([{ client_id: created, source: 'learned' }]);
      const audit = await pool.query(
        "SELECT count(*)::int AS count FROM entry_audit_log WHERE action='bulk_assign_client' AND changed_by_id=$1",
        [ids.admin],
      );
      expect(audit.rows[0].count).toBe(3);
    });

    test('accept confirms a complete suggestion, refuses an incomplete one and detects stale versions', async () => {
      const id = await sheetEmail([header, [`Known Clint ${tag}`, 'GST', '1', '12/10/2026']]);
      await drain();
      const [fuzzy] = await active(id);
      expect(fuzzy).toMatchObject({ status: 'needs_review', client_id: ids.known });
      await expect(
        withTransaction(pool, (client) => acceptInTransaction(client, fuzzy!.id, ids.admin, fuzzy!.version + 1)),
      ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
      await withTransaction(pool, (client) => acceptInTransaction(client, fuzzy!.id, ids.admin, fuzzy!.version));
      expect(await active(id)).toEqual([expect.objectContaining({ status: 'confirmed', minutes: 60 })]);
      const [incomplete] = await active(incompleteEmail);
      await expect(
        withTransaction(pool, (client) => acceptInTransaction(client, incomplete!.id, ids.admin)),
      ).rejects.toMatchObject({ code: 'ENTRY_INCOMPLETE' });
    });

    test('bulk review is all or nothing and reports every failing item', async () => {
      const id = await sheetEmail([
        header,
        [`Bulk One ${tag}`, 'GST', '1', '13/10/2026'],
        [`Bulk Two ${tag}`, 'GST', '2', '13/10/2026'],
      ]);
      await drain();
      const [one, two] = await active(id);
      const error = await bulkReview(pool, ids.admin, [
        { entryId: one!.id, action: 'discard' },
        { entryId: two!.id, action: 'accept' },
        { entryId: randomUUID(), action: 'discard' },
      ]).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(BulkReviewError);
      expect((error as BulkReviewError).failures).toEqual([
        { index: 1, entryId: two!.id, code: 'ENTRY_INCOMPLETE' },
        { index: 2, entryId: expect.any(String), code: 'ENTRY_NOT_FOUND' },
      ]);
      expect((await active(id)).map((row) => row.status)).toEqual(['needs_review', 'needs_review']);
      const applied = await bulkReview(pool, ids.admin, [
        { entryId: one!.id, action: 'discard' },
        {
          entryId: two!.id,
          action: 'resolve',
          patch: { clientId: ids.known, categoryId: categoryIds.GST!, minutes: 120, workDate: '2026-10-13' },
        },
      ]);
      expect(applied.applied).toBe(2);
      expect((await active(id)).map((row) => row.status)).toEqual(['confirmed']);
    });

    test('a confirmed entry can be corrected with the current version, and the change is audited', async () => {
      const id = await sheetEmail([header, [known, 'GST', '2', '14/10/2026']]);
      await drain();
      const [entry] = await active(id);
      await expect(
        withTransaction(pool, (client) =>
          editConfirmedInTransaction(client, entry!.id, ids.admin, { minutes: 90 }, entry!.version + 5),
        ),
      ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
      await expect(
        withTransaction(pool, (client) =>
          editConfirmedInTransaction(client, entry!.id, ids.viewer, { minutes: 90 }, entry!.version),
        ),
      ).rejects.toMatchObject({ code: 'ADMIN_REQUIRED' });
      await withTransaction(pool, (client) =>
        editConfirmedInTransaction(client, entry!.id, ids.admin, { minutes: 90 }, entry!.version),
      );
      expect(await confirmedMinutes([id])).toBe(90);
      const audit = await pool.query<{ before_json: { minutes: number }; after_json: { minutes: number } }>(
        "SELECT before_json,after_json FROM entry_audit_log WHERE entry_id=$1 AND action='entry_edit'",
        [entry!.id],
      );
      expect(audit.rows).toEqual([
        {
          before_json: expect.objectContaining({ minutes: 120 }),
          after_json: expect.objectContaining({ minutes: 90 }),
        },
      ]);
      expect(JSON.stringify(audit.rows)).not.toContain(known);
    });
  });

  describe('T12 admin reference APIs', () => {
    test('categories are created, renamed and deactivated with history; entries keep their category', async () => {
      const name = `Fixture Category ${tag}`;
      await expect(
        createCategory(pool, ids.viewer, { name, description: 'd', examplePhrases: [] }),
      ).rejects.toMatchObject({ code: 'ADMIN_REQUIRED' });
      const created = (await createCategory(pool, ids.admin, {
        name,
        description: 'Fixture work',
        examplePhrases: [`phrase${tag}`],
      })) as { id: string };
      await expect(
        createCategory(pool, ids.admin, { name, description: 'x', examplePhrases: [] }),
      ).rejects.toMatchObject({
        code: 'NAME_TAKEN',
      });
      const id = await sheetEmail([header, [known, name, '1', '15/10/2026']]);
      await drain();
      expect(await active(id)).toEqual([expect.objectContaining({ status: 'confirmed' })]);
      const renamed = await updateCategory(pool, ids.admin, created.id, { name: `${name} Renamed`, active: false });
      expect(renamed).toMatchObject({ name: `${name} Renamed`, active: false });
      const audit = await pool.query<{ action: string }>(
        "SELECT action FROM entity_audit_log WHERE entity_type='category' AND entity_id=$1 ORDER BY created_at",
        [created.id],
      );
      expect(audit.rows.map((row) => row.action)).toEqual(['create', 'update']);
      const entry = await pool.query('SELECT category_id FROM time_entries WHERE email_id=$1', [id]);
      expect(entry.rows).toEqual([{ category_id: created.id }]);
    });

    test('an Admin alias makes the next email resolve exactly; the last alias cannot be removed', async () => {
      const alias = await addAlias(pool, ids.admin, ids.known, `K.C. ${tag}`);
      await expect(addAlias(pool, ids.admin, ids.known, `k.c. ${tag}`)).rejects.toMatchObject({ code: 'ALIAS_TAKEN' });
      const id = await sheetEmail([header, [`K.C. ${tag}`, 'GST', '1', '16/10/2026']]);
      await drain();
      expect(await active(id)).toEqual([expect.objectContaining({ status: 'confirmed', client_id: ids.known })]);
      await removeAlias(pool, ids.admin, alias.id);
      const solo = randomUUID();
      clientIds.push(solo);
      await pool.query('INSERT INTO clients(id,canonical_name) VALUES ($1,$2)', [solo, `Solo ${tag}`]);
      const only = await addAlias(pool, ids.admin, solo, `Solo ${tag}`);
      await expect(removeAlias(pool, ids.admin, only.id)).rejects.toMatchObject({ code: 'LAST_ALIAS' });
    });

    test('approving a pending layout lets the waiting emails be reprocessed into entries', async () => {
      const rows = [
        ['Who', 'Kind', 'Effort'],
        [known, 'GST', 2],
      ];
      const id = await queue(
        mimeMessage({
          from: 'fixture@example.test',
          body: 'Attached.',
          attachments: [{ filename: 'odd.xlsx', contentType: XLSX_TYPE, content: workbook({ S: rows }, 'xlsx') }],
        }),
      );
      await drain();
      const pending = (await listPendingLayouts(pool)).filter(
        (layout: { employeeId: string }) => layout.employeeId === ids.employee,
      ) as Array<{ id: string; exampleEmailId: string; waitingEmails: number; proposedMapping: unknown }>;
      expect(pending).toEqual([
        expect.objectContaining({ exampleEmailId: id, waitingEmails: 1, proposedMapping: null }),
      ]);
      await expect(
        approveLayout(pool, ids.admin, pending[0]!.id, { headerRow: 0, columns: { client: 0, hours: 0 } }),
      ).rejects.toMatchObject({ code: 'INVALID_MAPPING' });
      const approved = await approveLayout(pool, ids.admin, pending[0]!.id, {
        headerRow: 0,
        columns: { client: 0, category: 1, hours: 2 },
      });
      expect(approved.waitingEmailIds).toEqual([id]);
      await requestReprocess(pool, ids.admin, approved.waitingEmailIds);
      await drain();
      expect(await active(id)).toEqual([expect.objectContaining({ status: 'confirmed', minutes: 120 })]);
      await expect(
        approveLayout(pool, ids.admin, pending[0]!.id, { headerRow: 0, columns: { client: 0, hours: 2 } }),
      ).rejects.toMatchObject({ code: 'LAYOUT_APPROVED' });
    });
  });
});
