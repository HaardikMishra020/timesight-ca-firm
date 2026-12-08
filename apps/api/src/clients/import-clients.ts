import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { normalizeClientName } from '../domain/client-name';
import { readWorkbook, SheetError } from '../extraction/sheet-parser';
import { EnvelopeService, purposes } from '../security/envelope';
import { GSTIN_PATTERN, PAN_PATTERN } from './client-tax-ids';

export const MAX_IMPORT_ROWS = 5000;

export type ImportSkipCode =
  | 'NAME_REQUIRED'
  | 'NAME_TOO_LONG'
  | 'DUPLICATE_NAME'
  | 'DUPLICATE_IN_FILE'
  | 'DUPLICATE_CODE'
  | 'INVALID_PAN'
  | 'INVALID_GSTIN';
export type ImportRowResult =
  { row: number; status: 'created'; clientId: string } | { row: number; status: 'skipped'; code: ImportSkipCode };
export type ImportSummary = { created: number; skipped: number; rows: ImportRowResult[] };

export class ClientImportError extends Error {
  constructor(readonly code: 'ADMIN_REQUIRED' | 'CSV_UNREADABLE' | 'NAME_COLUMN_MISSING' | 'TOO_MANY_ROWS') {
    super(code);
  }
}

const COLUMNS = {
  name: ['name', 'client', 'client name', 'canonical name', 'customer', 'customer name', 'party name'],
  code: ['code', 'client code'],
  pan: ['pan', 'pan no', 'pan number'],
  gstin: ['gstin', 'gst no', 'gst number', 'gstin number'],
} as const;
type Column = keyof typeof COLUMNS;

const header = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/**
 * Seeds clients from an Admin CSV (name, optional code, PAN, GSTIN). Each valid row creates a client
 * and its exact alias; invalid or duplicate rows are skipped with a code. All created rows commit
 * together. Responses and audit rows say only whether PAN/GSTIN were set, never their values.
 */
export async function importClients(
  pool: Pool,
  envelope: EnvelopeService,
  adminUserId: string,
  content: Buffer,
): Promise<ImportSummary> {
  let table;
  try {
    table = readWorkbook(content, 'csv')[0];
  } catch (error) {
    if (error instanceof SheetError) throw new ClientImportError('CSV_UNREADABLE');
    throw error;
  }
  if (table?.truncated) throw new ClientImportError('TOO_MANY_ROWS');
  const rows = table?.rows ?? [];
  const headings = (rows[0] ?? []).map((cell) => header(cell.text));
  const index: Partial<Record<Column, number>> = {};
  for (const column of Object.keys(COLUMNS) as Column[]) {
    const found = headings.findIndex((heading) => (COLUMNS[column] as readonly string[]).includes(heading));
    if (found >= 0) index[column] = found;
  }
  if (index.name === undefined) throw new ClientImportError('NAME_COLUMN_MISSING');
  // 1-based spreadsheet row numbers, so the Admin can find a skipped row in the file.
  const data = rows
    .map((row, position) => ({ row, rowNumber: position + 1 }))
    .slice(1)
    .filter(({ row }) => row.some((cell) => cell.text));
  if (data.length > MAX_IMPORT_ROWS) throw new ClientImportError('TOO_MANY_ROWS');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const editor = await client.query(
      `SELECT 1 FROM app_user_roles ur JOIN app_users u ON u.id = ur.user_id
       WHERE ur.user_id = $1 AND ur.role = 'admin' AND u.active = true`,
      [adminUserId],
    );
    if (editor.rowCount !== 1) throw new ClientImportError('ADMIN_REQUIRED');
    const seenNames = new Set<string>();
    const seenCodes = new Set<string>();
    const results: ImportRowResult[] = [];
    for (const { row, rowNumber } of data) {
      const cell = (column: Column) => (index[column] === undefined ? '' : (row[index[column]!]?.text ?? '').trim());
      const skip = (code: ImportSkipCode) => results.push({ row: rowNumber, status: 'skipped', code });
      const name = cell('name').replace(/\s+/g, ' ');
      const normalized = normalizeClientName(name);
      const code = cell('code') || null;
      const pan = cell('pan').toUpperCase() || null;
      const gstin = cell('gstin').toUpperCase() || null;
      if (!normalized) {
        skip('NAME_REQUIRED');
        continue;
      }
      if (name.length > 200) {
        skip('NAME_TOO_LONG');
        continue;
      }
      if (pan && !PAN_PATTERN.test(pan)) {
        skip('INVALID_PAN');
        continue;
      }
      if (gstin && !GSTIN_PATTERN.test(gstin)) {
        skip('INVALID_GSTIN');
        continue;
      }
      if (seenNames.has(normalized) || (code && seenCodes.has(code.toLowerCase()))) {
        skip('DUPLICATE_IN_FILE');
        continue;
      }
      const existing = await client.query<{ name_taken: boolean; code_taken: boolean }>(
        `SELECT EXISTS(SELECT 1 FROM client_aliases WHERE normalized_text=$1) AS name_taken,
                EXISTS(SELECT 1 FROM clients WHERE $2::text IS NOT NULL AND lower(code)=lower($2)) AS code_taken`,
        [normalized, code],
      );
      if (existing.rows[0]!.name_taken) {
        skip('DUPLICATE_NAME');
        continue;
      }
      if (existing.rows[0]!.code_taken) {
        skip('DUPLICATE_CODE');
        continue;
      }
      seenNames.add(normalized);
      if (code) seenCodes.add(code.toLowerCase());
      const id = randomUUID();
      const sealedPan = pan ? envelope.encrypt(pan, purposes.clientPan(id)) : null;
      const sealedGstin = gstin ? envelope.encrypt(gstin, purposes.clientGstin(id)) : null;
      await client.query(
        `INSERT INTO clients(id,canonical_name,code,pan_ciphertext,pan_key_id,gstin_ciphertext,gstin_key_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          id,
          name,
          code,
          sealedPan?.ciphertext ?? null,
          sealedPan?.keyId ?? null,
          sealedGstin?.ciphertext ?? null,
          sealedGstin?.keyId ?? null,
        ],
      );
      await client.query(
        `INSERT INTO client_aliases(id,client_id,alias_text,normalized_text,source) VALUES ($1,$2,$3,$4,'seed')`,
        [randomUUID(), id, name, normalized],
      );
      await client.query(
        `INSERT INTO entity_audit_log(id,entity_type,entity_id,action,actor_type,changed_by_id,after_json)
         VALUES ($1,'client',$2,'import','user',$3,$4)`,
        [
          randomUUID(),
          id,
          adminUserId,
          JSON.stringify({ canonicalName: name, code, panSet: Boolean(pan), gstinSet: Boolean(gstin) }),
        ],
      );
      results.push({ row: rowNumber, status: 'created', clientId: id });
    }
    await client.query('COMMIT');
    const created = results.filter((result) => result.status === 'created').length;
    return { created, skipped: results.length - created, rows: results };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
