import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { normalizeClientName } from '../domain/client-name';

export type ReviewPatch = {
  clientId: string;
  categoryId: string;
  minutes: number;
  workDate: string;
};

function validWorkDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export async function resolveEntry(pool: Pool, entryId: string, adminUserId: string, patch: ReviewPatch) {
  if (!Number.isSafeInteger(patch.minutes) || patch.minutes < 1 || patch.minutes > 960) {
    throw new Error('Minutes must be between 1 and 960');
  }
  if (!validWorkDate(patch.workDate)) throw new Error('Invalid work date');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const before = await client.query(
      `SELECT id,client_id,category_id,minutes,work_date::text,
      status,version,client_name_raw,description FROM time_entries WHERE id = $1 FOR UPDATE`,
      [entryId],
    );
    if (before.rowCount !== 1) throw new Error('Entry not found');
    if (before.rows[0].status !== 'needs_review') throw new Error('Entry is not pending review');
    const editor = await client.query(
      `SELECT 1 FROM app_user_roles ur
      JOIN app_users u ON u.id = ur.user_id
      WHERE ur.user_id = $1 AND ur.role = 'admin' AND u.active = true`,
      [adminUserId],
    );
    if (editor.rowCount !== 1) throw new Error('Admin role required');
    const references = await client.query(
      `SELECT
      EXISTS(SELECT 1 FROM clients WHERE id = $1 AND active = true AND merged_into_id IS NULL) AS valid_client,
      EXISTS(SELECT 1 FROM categories WHERE id = $2 AND active = true AND merged_into_id IS NULL) AS valid_category`,
      [patch.clientId, patch.categoryId],
    );
    if (!references.rows[0].valid_client) throw new Error('Client must be active and unmerged');
    if (!references.rows[0].valid_category) throw new Error('Category must be active and unmerged');
    const updated = await client.query(
      `UPDATE time_entries
      SET client_id = $2, category_id = $3, minutes = $4, work_date = $5,
          status = 'confirmed', confirmation_source = 'admin', confirmed_by_id = $6,
          confirmed_at = now(), version = version + 1, updated_at = now()
      WHERE id = $1 RETURNING id,client_id,category_id,minutes,work_date::text,status,version`,
      [entryId, patch.clientId, patch.categoryId, patch.minutes, patch.workDate, adminUserId],
    );
    await client.query(
      `UPDATE review_reasons SET resolved_at = now(), updated_at = now()
      WHERE entry_id = $1 AND resolved_at IS NULL`,
      [entryId],
    );
    const { client_name_raw: rawClient, description, ...audited } = before.rows[0];
    await client.query(
      `INSERT INTO entry_audit_log
      (id,entry_id,changed_by_id,actor_type,action,before_json,after_json)
      VALUES ($1,$2,$3,'user','review_confirm',$4,$5)`,
      [randomUUID(), entryId, adminUserId, JSON.stringify(audited), JSON.stringify(updated.rows[0])],
    );
    await learnFromConfirmation(client, entryId, adminUserId, patch, rawClient, description);
    await client.query('COMMIT');
    return updated.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * An Admin confirmation teaches matching: the employee's spelling becomes a learned alias for the
 * chosen client (unless that spelling already belongs to a client), and the description becomes a
 * confirmed example for the chosen category, retrieved for later classification.
 */
async function learnFromConfirmation(
  client: { query: Pool['query'] },
  entryId: string,
  adminUserId: string,
  patch: ReviewPatch,
  rawClient: string | null,
  description: string | null,
) {
  const normalized = rawClient ? normalizeClientName(rawClient) : '';
  if (normalized) {
    const alias = await client.query<{ id: string }>(
      `INSERT INTO client_aliases(id,client_id,alias_text,normalized_text,source)
       VALUES ($1,$2,$3,$4,'learned') ON CONFLICT(normalized_text) DO NOTHING RETURNING id`,
      [randomUUID(), patch.clientId, rawClient!.trim().slice(0, 200), normalized],
    );
    if (alias.rows[0]) {
      await client.query(
        `INSERT INTO entity_audit_log(id,entity_type,entity_id,action,actor_type,changed_by_id,after_json)
         VALUES ($1,'client_alias',$2,'learn','user',$3,$4)`,
        [randomUUID(), alias.rows[0].id, adminUserId, JSON.stringify({ clientId: patch.clientId, entryId })],
      );
    }
  }
  const text = description?.trim();
  if (text) {
    await client.query(
      `INSERT INTO learning_examples(id,description_text,category_id,confirmed_by_id,source_entry_id,actor_type)
       SELECT $1,$2,$3,$4,$5,'user'
       WHERE NOT EXISTS (SELECT 1 FROM learning_examples
                         WHERE active=true AND category_id=$3 AND lower(description_text)=lower($2))`,
      [randomUUID(), text.slice(0, 500), patch.categoryId, adminUserId, entryId],
    );
  }
}
