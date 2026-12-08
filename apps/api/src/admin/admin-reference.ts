import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { normalizeClientName } from '../domain/client-name';
import { layoutMappingSchema, type LayoutMapping } from '../extraction/sheet-parser';
import { PARSER_VERSIONS } from '../extraction/types';
import { requireAdmin, withTransaction } from '../review/review-actions';

export class AdminError extends Error {
  constructor(
    readonly code:
      | 'NOT_FOUND'
      | 'NAME_TAKEN'
      | 'EMAIL_TAKEN'
      | 'ALIAS_TAKEN'
      | 'LAST_ALIAS'
      | 'CLIENT_INACTIVE'
      | 'CATEGORY_MERGED'
      | 'LAYOUT_APPROVED'
      | 'INVALID_MAPPING',
  ) {
    super(code);
  }
}

const isUniqueViolation = (error: unknown) =>
  Boolean(error && typeof error === 'object' && 'code' in error && error.code === '23505');

export type CategoryInput = {
  name: string;
  description: string;
  examplePhrases: string[];
  sortOrder?: number;
};

const categoryColumns = `id,name,description,example_phrases AS "examplePhrases",active,
  merged_into_id AS "mergedIntoId",sort_order AS "sortOrder"`;

export async function listCategories(pool: Pool) {
  const result = await pool.query(
    `SELECT ${categoryColumns},
       (SELECT count(*)::int FROM time_entries t WHERE t.category_id=c.id AND t.status IN ('confirmed','needs_review')) AS "entryCount"
     FROM categories c ORDER BY active DESC,sort_order,name`,
  );
  return result.rows;
}

/** Creates a category. Names are unique; entries keep pointing at the category by ID. */
export async function createCategory(pool: Pool, adminUserId: string, input: CategoryInput) {
  return withTransaction(pool, async (client) => {
    await requireAdmin(client, adminUserId);
    const id = randomUUID();
    try {
      await client.query('SAVEPOINT create_category');
      await client.query(
        `INSERT INTO categories(id,name,description,example_phrases,sort_order) VALUES ($1,$2,$3,$4,
           COALESCE($5,(SELECT COALESCE(MAX(sort_order),0)+10 FROM categories)))`,
        [id, input.name, input.description, JSON.stringify(input.examplePhrases), input.sortOrder ?? null],
      );
    } catch (error) {
      if (isUniqueViolation(error)) throw new AdminError('NAME_TAKEN');
      throw error;
    }
    const created = await client.query(`SELECT ${categoryColumns} FROM categories WHERE id=$1`, [id]);
    await audit(client, adminUserId, 'category', id, 'create', null, created.rows[0]);
    return created.rows[0] as Record<string, unknown>;
  });
}

/**
 * Renames, describes, reorders, deactivates or reactivates a category. Renaming keeps history
 * because entries reference the ID; a deactivated category stays on old entries but is no longer
 * offered or matched. Merged categories are read-only (merges are T13).
 */
export async function updateCategory(
  pool: Pool,
  adminUserId: string,
  id: string,
  patch: Partial<CategoryInput> & { active?: boolean },
) {
  return withTransaction(pool, async (client) => {
    await requireAdmin(client, adminUserId);
    const before = await client.query(`SELECT ${categoryColumns} FROM categories WHERE id=$1 FOR UPDATE`, [id]);
    const row = before.rows[0] as { mergedIntoId: string | null } | undefined;
    if (!row) throw new AdminError('NOT_FOUND');
    if (row.mergedIntoId) throw new AdminError('CATEGORY_MERGED');
    try {
      await client.query(
        `UPDATE categories SET name=COALESCE($2,name),description=COALESCE($3,description),
           example_phrases=COALESCE($4::jsonb,example_phrases),sort_order=COALESCE($5,sort_order),
           active=COALESCE($6,active),updated_at=now() WHERE id=$1`,
        [
          id,
          patch.name ?? null,
          patch.description ?? null,
          patch.examplePhrases ? JSON.stringify(patch.examplePhrases) : null,
          patch.sortOrder ?? null,
          patch.active ?? null,
        ],
      );
    } catch (error) {
      if (isUniqueViolation(error)) throw new AdminError('NAME_TAKEN');
      throw error;
    }
    const after = await client.query(`SELECT ${categoryColumns} FROM categories WHERE id=$1`, [id]);
    await audit(client, adminUserId, 'category', id, 'update', before.rows[0], after.rows[0]);
    return after.rows[0] as Record<string, unknown>;
  });
}

export type EmployeeInput = { name: string; email: string };
const employeeColumns = 'id,name,email,active';

/** Every employee, active first, with entry counts; the list decides whose mail is read (PRD F-3). */
export async function listEmployees(pool: Pool) {
  const result = await pool.query(
    `SELECT ${employeeColumns},
       (SELECT count(*)::int FROM time_entries t WHERE t.employee_id=e.id AND t.status IN ('confirmed','needs_review'))
         AS "entryCount",
       (SELECT max(sent_at) FROM emails m WHERE m.employee_id=e.id) AS "lastEmailAt"
     FROM employees e ORDER BY active DESC,name`,
  );
  return result.rows;
}

/** Adds an employee; mail from this address is read from the next sync. Emails are unique, any case. */
export async function createEmployee(pool: Pool, adminUserId: string, input: EmployeeInput) {
  return withTransaction(pool, async (client) => {
    await requireAdmin(client, adminUserId);
    const id = randomUUID();
    try {
      await client.query('SAVEPOINT create_employee');
      await client.query('INSERT INTO employees(id,name,email) VALUES ($1,$2,$3)', [
        id,
        input.name,
        input.email.toLowerCase(),
      ]);
    } catch (error) {
      if (isUniqueViolation(error)) throw new AdminError('EMAIL_TAKEN');
      throw error;
    }
    const created = await client.query(`SELECT ${employeeColumns} FROM employees WHERE id=$1`, [id]);
    await audit(client, adminUserId, 'employee', id, 'create', null, created.rows[0]);
    return created.rows[0] as Record<string, unknown>;
  });
}

/**
 * Renames an employee, changes their address, or deactivates or reactivates them. A deactivated
 * employee's new mail is ignored at the next sync; their existing entries and reports stay.
 */
export async function updateEmployee(
  pool: Pool,
  adminUserId: string,
  id: string,
  patch: Partial<EmployeeInput> & { active?: boolean },
) {
  return withTransaction(pool, async (client) => {
    await requireAdmin(client, adminUserId);
    const before = await client.query(`SELECT ${employeeColumns} FROM employees WHERE id=$1 FOR UPDATE`, [id]);
    if (!before.rows[0]) throw new AdminError('NOT_FOUND');
    try {
      await client.query('SAVEPOINT update_employee');
      await client.query(
        `UPDATE employees SET name=COALESCE($2,name),email=COALESCE($3,email),active=COALESCE($4,active),
           updated_at=now() WHERE id=$1`,
        [id, patch.name ?? null, patch.email?.toLowerCase() ?? null, patch.active ?? null],
      );
    } catch (error) {
      if (isUniqueViolation(error)) throw new AdminError('EMAIL_TAKEN');
      throw error;
    }
    const after = await client.query(`SELECT ${employeeColumns} FROM employees WHERE id=$1`, [id]);
    await audit(client, adminUserId, 'employee', id, 'update', before.rows[0], after.rows[0]);
    return after.rows[0] as Record<string, unknown>;
  });
}

export async function listAliases(pool: Pool, clientId: string) {
  const result = await pool.query(
    `SELECT id,alias_text AS "aliasText",normalized_text AS "normalizedText",source,created_at AS "createdAt"
     FROM client_aliases WHERE client_id=$1 ORDER BY created_at,id`,
    [clientId],
  );
  return result.rows;
}

/** "Mark as alias of existing client": later emails using this spelling match exactly. */
export async function addAlias(pool: Pool, adminUserId: string, clientId: string, aliasText: string) {
  const text = aliasText.trim().replace(/\s+/g, ' ');
  const normalized = normalizeClientName(text);
  if (!normalized) throw new AdminError('NOT_FOUND');
  return withTransaction(pool, async (client) => {
    await requireAdmin(client, adminUserId);
    const owner = await client.query<{ active: boolean; merged_into_id: string | null }>(
      'SELECT active,merged_into_id FROM clients WHERE id=$1 FOR UPDATE',
      [clientId],
    );
    if (!owner.rows[0]) throw new AdminError('NOT_FOUND');
    if (!owner.rows[0].active || owner.rows[0].merged_into_id) throw new AdminError('CLIENT_INACTIVE');
    const id = randomUUID();
    const inserted = await client.query(
      `INSERT INTO client_aliases(id,client_id,alias_text,normalized_text,source) VALUES ($1,$2,$3,$4,'admin')
       ON CONFLICT(normalized_text) DO NOTHING`,
      [id, clientId, text, normalized],
    );
    if (!inserted.rowCount) throw new AdminError('ALIAS_TAKEN');
    await audit(client, adminUserId, 'client_alias', id, 'create', null, { clientId, aliasText: text });
    return { id, clientId, aliasText: text, normalizedText: normalized, source: 'admin' };
  });
}

/** Removes a wrong alias. A client keeps at least one alias so it stays matchable. */
export async function removeAlias(pool: Pool, adminUserId: string, aliasId: string) {
  return withTransaction(pool, async (client) => {
    await requireAdmin(client, adminUserId);
    const alias = await client.query<{ client_id: string; alias_text: string; source: string }>(
      'SELECT client_id,alias_text,source FROM client_aliases WHERE id=$1 FOR UPDATE',
      [aliasId],
    );
    const row = alias.rows[0];
    if (!row) throw new AdminError('NOT_FOUND');
    await client.query('SELECT 1 FROM clients WHERE id=$1 FOR UPDATE', [row.client_id]);
    const remaining = await client.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM client_aliases WHERE client_id=$1',
      [row.client_id],
    );
    if (remaining.rows[0]!.count <= 1) throw new AdminError('LAST_ALIAS');
    await client.query('DELETE FROM text_embeddings WHERE client_alias_id=$1', [aliasId]);
    await client.query('DELETE FROM client_aliases WHERE id=$1', [aliasId]);
    await audit(
      client,
      adminUserId,
      'client_alias',
      aliasId,
      'delete',
      {
        clientId: row.client_id,
        aliasText: row.alias_text,
        source: row.source,
      },
      null,
    );
    return { id: aliasId, deleted: true };
  });
}

/**
 * Layouts waiting for an Admin: unrecognized headers, or AI proposals below the threshold. The
 * header text itself is email content and is not returned; `exampleEmailId` points at an email
 * the Admin can open to see the sheet.
 */
export async function listPendingLayouts(pool: Pool) {
  const result = await pool.query(
    `SELECT m.id,m.employee_id AS "employeeId",emp.name AS "employeeName",m.layout_fingerprint AS "fingerprint",
       CASE WHEN m.mapping_json ? 'headerRow' THEN m.mapping_json END AS "proposedMapping",
       m.created_at AS "createdAt",
       (SELECT e.id FROM emails e WHERE e.employee_id=m.employee_id AND e.status_reason LIKE '%layout_unrecognized%'
        ORDER BY e.sent_at DESC LIMIT 1) AS "exampleEmailId",
       (SELECT count(*)::int FROM emails e WHERE e.employee_id=m.employee_id
          AND e.status IN ('failed','partial') AND e.status_reason LIKE '%layout_unrecognized%') AS "waitingEmails"
     FROM sheet_layout_mappings m JOIN employees emp ON emp.id=m.employee_id
     WHERE m.approved=false AND m.parser_version=$1 ORDER BY m.created_at`,
    [PARSER_VERSIONS.sheet],
  );
  return result.rows;
}

/**
 * Approves a column mapping for one sender's layout. Returns the sender's emails that failed on an
 * unrecognized layout so the caller can queue them for reprocessing.
 */
export async function approveLayout(pool: Pool, adminUserId: string, id: string, mapping: LayoutMapping) {
  const parsed = layoutMappingSchema.safeParse(mapping);
  if (!parsed.success) throw new AdminError('INVALID_MAPPING');
  const indexes = Object.values(parsed.data.columns);
  if (new Set(indexes).size !== indexes.length) throw new AdminError('INVALID_MAPPING');
  return withTransaction(pool, async (client) => {
    await requireAdmin(client, adminUserId);
    const before = await client.query<{ employee_id: string; approved: boolean; mapping_json: unknown }>(
      'SELECT employee_id,approved,mapping_json FROM sheet_layout_mappings WHERE id=$1 FOR UPDATE',
      [id],
    );
    const row = before.rows[0];
    if (!row) throw new AdminError('NOT_FOUND');
    if (row.approved) throw new AdminError('LAYOUT_APPROVED');
    await client.query('UPDATE sheet_layout_mappings SET mapping_json=$2,approved=true,updated_at=now() WHERE id=$1', [
      id,
      JSON.stringify(parsed.data),
    ]);
    await audit(
      client,
      adminUserId,
      'sheet_layout_mapping',
      id,
      'approve',
      { approved: false },
      {
        approved: true,
        mapping: parsed.data,
      },
    );
    const waiting = await client.query<{ id: string }>(
      `SELECT id FROM emails WHERE employee_id=$1 AND status IN ('failed','partial')
         AND status_reason LIKE '%layout_unrecognized%' AND raw_object_key NOT LIKE 'synthetic://%'
       ORDER BY sent_at`,
      [row.employee_id],
    );
    return { id, approved: true, waitingEmailIds: waiting.rows.map((email) => email.id) };
  });
}

async function audit(
  client: { query: Pool['query'] },
  adminUserId: string,
  entityType: string,
  entityId: string,
  action: string,
  before: unknown,
  after: unknown,
) {
  await client.query(
    `INSERT INTO entity_audit_log(id,entity_type,entity_id,action,actor_type,changed_by_id,before_json,after_json)
     VALUES ($1,$2,$3,$4,'user',$5,$6,$7)`,
    [
      randomUUID(),
      entityType,
      entityId,
      action,
      adminUserId,
      before === null ? null : JSON.stringify(before),
      after === null ? null : JSON.stringify(after),
    ],
  );
}
