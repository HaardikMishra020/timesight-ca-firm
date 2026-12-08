import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { EnvelopeService, purposes } from './envelope';

type Column = {
  table: 'gmail_connections' | 'clients' | 'ai_connections';
  ciphertext: string;
  keyId: string;
  purpose: (row: Record<string, string>) => string;
  purposeColumn: string;
};

const COLUMNS: Column[] = [
  {
    table: 'gmail_connections',
    ciphertext: 'refresh_token_ciphertext',
    keyId: 'refresh_token_key_id',
    purposeColumn: 'google_account',
    purpose: (row) => purposes.gmailRefreshToken(row.google_account!),
  },
  {
    table: 'clients',
    ciphertext: 'pan_ciphertext',
    keyId: 'pan_key_id',
    purposeColumn: 'id',
    purpose: (row) => purposes.clientPan(row.id!),
  },
  {
    table: 'clients',
    ciphertext: 'gstin_ciphertext',
    keyId: 'gstin_key_id',
    purposeColumn: 'id',
    purpose: (row) => purposes.clientGstin(row.id!),
  },
  {
    table: 'ai_connections',
    ciphertext: 'api_key_ciphertext',
    keyId: 'api_key_key_id',
    purposeColumn: 'id',
    purpose: (row) => purposes.aiApiKey(row.id!),
  },
];

export type RotationResult = { activeKeyId: string; rotated: Record<string, number> };

/**
 * Re-encrypts every stored secret that is not under the active key. Each column is rotated in its
 * own transaction with row locks, so a failure leaves rows readable under their recorded key.
 * The audit row records counts only.
 */
export async function rotateStoredSecrets(pool: Pool, envelope: EnvelopeService): Promise<RotationResult> {
  const activeKeyId = envelope.activeKeyId();
  const rotated: Record<string, number> = {};
  for (const column of COLUMNS) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      rotated[`${column.table}.${column.ciphertext}`] = await rotateColumn(client, envelope, column, activeKeyId);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  const total = Object.values(rotated).reduce((sum, count) => sum + count, 0);
  if (total > 0) {
    await pool.query(
      `INSERT INTO entity_audit_log(id,entity_type,entity_id,action,actor_type,after_json)
       VALUES ($1,'encryption_key',$1,'rotate','system',$2)`,
      [randomUUID(), JSON.stringify({ activeKeyId, rotated })],
    );
  }
  return { activeKeyId, rotated };
}

async function rotateColumn(client: PoolClient, envelope: EnvelopeService, column: Column, activeKeyId: string) {
  const rows = await client.query<Record<string, string> & { id: string; ciphertext: Buffer; key_id: string }>(
    `SELECT id,${column.purposeColumn === 'id' ? '' : `${column.purposeColumn},`}
       ${column.ciphertext} AS ciphertext,${column.keyId} AS key_id
     FROM ${column.table}
     WHERE ${column.ciphertext} IS NOT NULL AND ${column.keyId} IS DISTINCT FROM $1
     FOR UPDATE`,
    [activeKeyId],
  );
  for (const row of rows.rows) {
    const next = envelope.rotate(row.ciphertext, row.key_id, column.purpose(row));
    if (!next) continue;
    await client.query(
      `UPDATE ${column.table} SET ${column.ciphertext}=$2,${column.keyId}=$3,updated_at=now() WHERE id=$1`,
      [row.id, next.ciphertext, next.keyId],
    );
  }
  return rows.rowCount ?? 0;
}
