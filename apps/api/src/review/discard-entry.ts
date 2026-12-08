import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

export async function discardEntry(pool: Pool, entryId: string, adminUserId: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const before = await client.query(
      `SELECT id,status,version FROM time_entries
      WHERE id = $1 FOR UPDATE`,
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
    const updated = await client.query(
      `UPDATE time_entries SET status = 'discarded',
      version = version + 1, updated_at = now() WHERE id = $1
      RETURNING id,status,version`,
      [entryId],
    );
    await client.query(
      `UPDATE review_reasons SET resolved_at = now(), updated_at = now()
      WHERE entry_id = $1 AND resolved_at IS NULL`,
      [entryId],
    );
    await client.query(
      `INSERT INTO entry_audit_log
      (id,entry_id,changed_by_id,actor_type,action,before_json,after_json)
      VALUES ($1,$2,$3,'user','review_discard',$4,$5)`,
      [randomUUID(), entryId, adminUserId, JSON.stringify(before.rows[0]), JSON.stringify(updated.rows[0])],
    );
    await client.query('COMMIT');
    return updated.rows[0];
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
