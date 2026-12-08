import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { readClientTaxIds, setClientTaxIds } from '../src/clients/client-tax-ids';
import { EnvelopeService, EnvironmentKeyProvider, purposes } from '../src/security/envelope';
import { rotateStoredSecrets } from '../src/security/rotate-secrets';

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration('encrypted secrets on PostgreSQL', () => {
  const keys = { old: randomBytes(32).toString('base64'), next: randomBytes(32).toString('base64') };
  const envelopeFor = (active: string) =>
    new EnvelopeService(
      new EnvironmentKeyProvider({ ACTIVE_KEY_ID: active, ENCRYPTION_KEYS_JSON: JSON.stringify(keys) }),
    );
  const oldEnvelope = envelopeFor('old');
  const ids = { admin: randomUUID(), owner: randomUUID(), client: randomUUID(), connection: randomUUID() };
  const account = `${ids.connection}@example.test`;
  const pan = 'ABCDE1234F';
  const gstin = '27ABCDE1234F1Z5';
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await pool.query('INSERT INTO app_users(id,email,active) VALUES ($1,$2,true),($3,$4,true)', [
      ids.admin,
      `${ids.admin}@example.test`,
      ids.owner,
      `${ids.owner}@example.test`,
    ]);
    await pool.query("INSERT INTO app_user_roles(user_id,role) VALUES ($1,'admin'),($2,'owner')", [
      ids.admin,
      ids.owner,
    ]);
    await pool.query('INSERT INTO clients(id,canonical_name) VALUES ($1,$2)', [ids.client, `Client ${ids.client}`]);
    const token = oldEnvelope.encrypt('refresh-token-plaintext', purposes.gmailRefreshToken(account));
    await pool.query(
      `INSERT INTO gmail_connections(id,google_account,refresh_token_ciphertext,refresh_token_key_id,
        connected_at,connection_start_at,status) VALUES ($1,$2,$3,$4,now(),now(),'connected')`,
      [ids.connection, account, token.ciphertext, token.keyId],
    );
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query('DELETE FROM entity_audit_log WHERE entity_id = ANY($1::uuid[])', [[ids.client]]);
    await pool.query("DELETE FROM entity_audit_log WHERE entity_type='encryption_key'");
    await pool.query('DELETE FROM gmail_connections WHERE id=$1', [ids.connection]);
    await pool.query('DELETE FROM clients WHERE id=$1', [ids.client]);
    await pool.query('DELETE FROM app_user_roles WHERE user_id = ANY($1::uuid[])', [[ids.admin, ids.owner]]);
    await pool.query('DELETE FROM app_users WHERE id = ANY($1::uuid[])', [[ids.admin, ids.owner]]);
    await pool.end();
  });

  test('stores PAN/GSTIN encrypted and keeps values out of responses and audit JSON', async () => {
    const response = await setClientTaxIds(pool, oldEnvelope, ids.client, ids.admin, {
      pan: ' abcde1234f ',
      gstin,
    });
    expect(response).toEqual({ id: ids.client, panSet: true, gstinSet: true });

    const row = (
      await pool.query<{ pan_ciphertext: Buffer; pan_key_id: string; gstin_key_id: string }>(
        'SELECT pan_ciphertext,pan_key_id,gstin_key_id FROM clients WHERE id=$1',
        [ids.client],
      )
    ).rows[0]!;
    expect(row).toMatchObject({ pan_key_id: 'old', gstin_key_id: 'old' });
    expect(row.pan_ciphertext.includes(Buffer.from(pan))).toBe(false);
    expect(await readClientTaxIds(pool, oldEnvelope, ids.client)).toEqual({ pan, gstin });

    const audit = await pool.query<{ before_json: unknown; after_json: unknown }>(
      "SELECT before_json,after_json FROM entity_audit_log WHERE entity_id=$1 AND action='update_tax_ids'",
      [ids.client],
    );
    expect(audit.rows).toEqual([
      { before_json: { panSet: false, gstinSet: false }, after_json: { panSet: true, gstinSet: true } },
    ]);
    const serialized = JSON.stringify({ response, audit: audit.rows });
    expect(serialized).not.toContain(pan);
    expect(serialized).not.toContain(gstin);
    expect(serialized).not.toContain(row.pan_ciphertext.toString('base64'));
  });

  test('rejects invalid formats, unknown clients and non-Admin users without writing', async () => {
    await expect(setClientTaxIds(pool, oldEnvelope, ids.client, ids.admin, { pan: 'ABC123' })).rejects.toThrow(
      'INVALID_PAN',
    );
    await expect(
      setClientTaxIds(pool, oldEnvelope, ids.client, ids.admin, { gstin: '27ABCDE1234F1X5' }),
    ).rejects.toThrow('INVALID_GSTIN');
    await expect(setClientTaxIds(pool, oldEnvelope, ids.client, ids.owner, { pan: null })).rejects.toThrow(
      'ADMIN_REQUIRED',
    );
    await expect(setClientTaxIds(pool, oldEnvelope, randomUUID(), ids.admin, { pan: null })).rejects.toThrow(
      'CLIENT_NOT_FOUND',
    );
    expect(await readClientTaxIds(pool, oldEnvelope, ids.client)).toEqual({ pan, gstin });
  });

  test('a ciphertext copied to another client cannot be opened', async () => {
    const other = randomUUID();
    await pool.query(
      `INSERT INTO clients(id,canonical_name,pan_ciphertext,pan_key_id)
       SELECT $2,'Copy target',pan_ciphertext,pan_key_id FROM clients WHERE id=$1`,
      [ids.client, other],
    );
    try {
      await expect(readClientTaxIds(pool, oldEnvelope, other)).rejects.toThrow('ENVELOPE_UNREADABLE');
    } finally {
      await pool.query('DELETE FROM clients WHERE id=$1', [other]);
    }
  });

  test('rotation re-encrypts stored secrets under the new key, once', async () => {
    const nextEnvelope = envelopeFor('next');
    const result = await rotateStoredSecrets(pool, nextEnvelope);
    expect(result.activeKeyId).toBe('next');
    expect(result.rotated['clients.pan_ciphertext']).toBeGreaterThanOrEqual(1);
    expect(result.rotated['gmail_connections.refresh_token_ciphertext']).toBeGreaterThanOrEqual(1);

    const rows = await pool.query<{ pan_key_id: string; gstin_key_id: string }>(
      'SELECT pan_key_id,gstin_key_id FROM clients WHERE id=$1',
      [ids.client],
    );
    expect(rows.rows[0]).toEqual({ pan_key_id: 'next', gstin_key_id: 'next' });
    expect(await readClientTaxIds(pool, nextEnvelope, ids.client)).toEqual({ pan, gstin });
    const gmail = (
      await pool.query<{ refresh_token_ciphertext: Buffer; refresh_token_key_id: string }>(
        'SELECT refresh_token_ciphertext,refresh_token_key_id FROM gmail_connections WHERE id=$1',
        [ids.connection],
      )
    ).rows[0]!;
    expect(gmail.refresh_token_key_id).toBe('next');
    const nextOnly = new EnvelopeService(
      new EnvironmentKeyProvider({ ACTIVE_KEY_ID: 'next', ENCRYPTION_KEYS_JSON: JSON.stringify({ next: keys.next }) }),
    );
    expect(
      nextOnly.decrypt(gmail.refresh_token_ciphertext, 'next', purposes.gmailRefreshToken(account)).toString('utf8'),
    ).toBe('refresh-token-plaintext');

    const again = await rotateStoredSecrets(pool, nextEnvelope);
    expect(Object.values(again.rotated).every((count) => count === 0)).toBe(true);
  });

  test('clearing a value removes ciphertext and key ID', async () => {
    const nextEnvelope = envelopeFor('next');
    expect(await setClientTaxIds(pool, nextEnvelope, ids.client, ids.admin, { pan: null })).toEqual({
      id: ids.client,
      panSet: false,
      gstinSet: true,
    });
    const row = await pool.query('SELECT pan_ciphertext,pan_key_id FROM clients WHERE id=$1', [ids.client]);
    expect(row.rows[0]).toEqual({ pan_ciphertext: null, pan_key_id: null });
  });
});
