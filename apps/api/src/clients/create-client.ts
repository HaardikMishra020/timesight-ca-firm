import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { normalizeClientName } from '../domain/client-name';

export async function createClient(pool: Pool, name: string, adminUserId: string) {
  const canonicalName = name.trim().replace(/\s+/g, ' ');
  const normalized = normalizeClientName(canonicalName);
  if (!canonicalName || !normalized) throw new Error('Client name is required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const editor = await client.query(
      `SELECT 1 FROM app_user_roles ur JOIN app_users u ON u.id = ur.user_id
      WHERE ur.user_id = $1 AND ur.role = 'admin' AND u.active = true`,
      [adminUserId],
    );
    if (editor.rowCount !== 1) throw new Error('Admin role required');
    const existing = await client.query('SELECT client_id FROM client_aliases WHERE normalized_text = $1', [
      normalized,
    ]);
    if (existing.rowCount) throw new Error('Client name already exists');
    const id = randomUUID();
    await client.query('INSERT INTO clients(id,canonical_name) VALUES ($1,$2)', [id, canonicalName]);
    await client.query(
      `INSERT INTO client_aliases(id,client_id,alias_text,normalized_text,source)
      VALUES ($1,$2,$3,$4,'admin')`,
      [randomUUID(), id, canonicalName, normalized],
    );
    await client.query(
      `INSERT INTO entity_audit_log
      (id,entity_type,entity_id,action,actor_type,changed_by_id,after_json)
      VALUES ($1,'client',$2,'create','user',$3,$4)`,
      [randomUUID(), id, adminUserId, JSON.stringify({ canonicalName })],
    );
    await client.query('COMMIT');
    return { id, name: canonicalName };
  } catch (error) {
    await client.query('ROLLBACK');
    if (error && typeof error === 'object' && 'code' in error && error.code === '23505') {
      throw new Error('Client name already exists');
    }
    throw error;
  } finally {
    client.release();
  }
}
