import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { EnvelopeService, purposes } from '../security/envelope';
import { redactSecrets } from '../security/redact';

export const PAN_PATTERN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** `undefined` leaves a value unchanged; `null` clears it. */
export type TaxIdInput = { pan?: string | null; gstin?: string | null };
export type TaxIdStatus = { id: string; panSet: boolean; gstinSet: boolean };

export class TaxIdError extends Error {
  constructor(readonly code: 'ADMIN_REQUIRED' | 'CLIENT_NOT_FOUND' | 'INVALID_PAN' | 'INVALID_GSTIN') {
    super(code);
  }
}

/**
 * Stores client PAN/GSTIN encrypted under the active key. Responses and audit JSON carry only
 * whether each value is set, never the value or its ciphertext.
 */
export async function setClientTaxIds(
  pool: Pool,
  envelope: EnvelopeService,
  clientId: string,
  adminUserId: string,
  input: TaxIdInput,
): Promise<TaxIdStatus> {
  const pan = normalize(input.pan);
  const gstin = normalize(input.gstin);
  if (typeof pan === 'string' && !PAN_PATTERN.test(pan)) throw new TaxIdError('INVALID_PAN');
  if (typeof gstin === 'string' && !GSTIN_PATTERN.test(gstin)) throw new TaxIdError('INVALID_GSTIN');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const editor = await client.query(
      `SELECT 1 FROM app_user_roles ur JOIN app_users u ON u.id = ur.user_id
       WHERE ur.user_id = $1 AND ur.role = 'admin' AND u.active = true`,
      [adminUserId],
    );
    if (editor.rowCount !== 1) throw new TaxIdError('ADMIN_REQUIRED');
    const before = await client.query<{ pan_set: boolean; gstin_set: boolean }>(
      `SELECT pan_ciphertext IS NOT NULL AS pan_set,gstin_ciphertext IS NOT NULL AS gstin_set
       FROM clients WHERE id = $1 FOR UPDATE`,
      [clientId],
    );
    if (!before.rows[0]) throw new TaxIdError('CLIENT_NOT_FOUND');
    const sets: string[] = [];
    const values: unknown[] = [clientId];
    const assign = (column: string, sealed: { ciphertext: Buffer; keyId: string } | null) => {
      values.push(sealed?.ciphertext ?? null, sealed?.keyId ?? null);
      sets.push(`${column}_ciphertext=$${values.length - 1}`, `${column}_key_id=$${values.length}`);
    };
    if (pan !== undefined) assign('pan', pan === null ? null : envelope.encrypt(pan, purposes.clientPan(clientId)));
    if (gstin !== undefined) {
      assign('gstin', gstin === null ? null : envelope.encrypt(gstin, purposes.clientGstin(clientId)));
    }
    const after = { panSet: before.rows[0].pan_set, gstinSet: before.rows[0].gstin_set };
    if (sets.length) {
      await client.query(`UPDATE clients SET ${sets.join(',')},updated_at=now() WHERE id=$1`, values);
      if (pan !== undefined) after.panSet = pan !== null;
      if (gstin !== undefined) after.gstinSet = gstin !== null;
      await client.query(
        `INSERT INTO entity_audit_log
         (id,entity_type,entity_id,action,actor_type,changed_by_id,before_json,after_json)
         VALUES ($1,'client',$2,'update_tax_ids','user',$3,$4,$5)`,
        [
          randomUUID(),
          clientId,
          adminUserId,
          JSON.stringify(redactSecrets({ panSet: before.rows[0].pan_set, gstinSet: before.rows[0].gstin_set })),
          JSON.stringify(redactSecrets(after)),
        ],
      );
    }
    await client.query('COMMIT');
    return { id: clientId, ...after };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Decrypts for an authorized caller that needs the value (for example, a future export). */
export async function readClientTaxIds(pool: Pool, envelope: EnvelopeService, clientId: string) {
  const result = await pool.query<{
    pan_ciphertext: Buffer | null;
    pan_key_id: string | null;
    gstin_ciphertext: Buffer | null;
    gstin_key_id: string | null;
  }>('SELECT pan_ciphertext,pan_key_id,gstin_ciphertext,gstin_key_id FROM clients WHERE id=$1', [clientId]);
  const row = result.rows[0];
  if (!row) throw new TaxIdError('CLIENT_NOT_FOUND');
  return {
    pan:
      row.pan_ciphertext && row.pan_key_id
        ? envelope.decrypt(row.pan_ciphertext, row.pan_key_id, purposes.clientPan(clientId)).toString('utf8')
        : null,
    gstin:
      row.gstin_ciphertext && row.gstin_key_id
        ? envelope.decrypt(row.gstin_ciphertext, row.gstin_key_id, purposes.clientGstin(clientId)).toString('utf8')
        : null,
  };
}

function normalize(value: string | null | undefined) {
  if (value === undefined || value === null) return value;
  const trimmed = value.trim().toUpperCase();
  return trimmed === '' ? null : trimmed;
}
