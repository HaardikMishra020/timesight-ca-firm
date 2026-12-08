const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { persistSyntheticEmail } = require('../dist/ingestion/persist-synthetic');

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const admin = await pool.query(
      `INSERT INTO app_users(id,email)
      VALUES ($1,'demo-admin@example.test') ON CONFLICT(email) DO UPDATE SET active = true
      RETURNING id`,
      [randomUUID()],
    );
    await pool.query(
      `INSERT INTO app_user_roles(user_id,role) VALUES ($1,'admin')
      ON CONFLICT DO NOTHING`,
      [admin.rows[0].id],
    );
    for (const [name, email] of [
      ['Riya Shah', 'riya@example.test'],
      ['Aman Patel', 'aman@example.test'],
      ['Neha Rao', 'neha@example.test'],
    ]) {
      await pool.query(
        `INSERT INTO employees(id,name,email) VALUES ($1,$2,$3)
        ON CONFLICT(email) DO UPDATE SET name = EXCLUDED.name`,
        [randomUUID(), name, email],
      );
    }
    for (const [code, name, alias] of [
      ['DEMO-SHARMA', 'Sharma & Sons', 'sharma and sons'],
      ['DEMO-MEHTA', 'Mehta Traders', 'mehta traders'],
      ['DEMO-GUPTA', 'Gupta Associates', 'gupta associates'],
    ]) {
      const result = await pool.query(
        `INSERT INTO clients(id,code,canonical_name)
        VALUES ($1,$2,$3) ON CONFLICT(code) DO UPDATE SET canonical_name = EXCLUDED.canonical_name
        RETURNING id`,
        [randomUUID(), code, name],
      );
      await pool.query(
        `INSERT INTO client_aliases(id,client_id,alias_text,normalized_text,source)
        VALUES ($1,$2,$3,$4,'seed') ON CONFLICT(normalized_text) DO NOTHING`,
        [randomUUID(), result.rows[0].id, name, alias],
      );
    }
    for (const [name, description] of [
      ['GST', 'GST return preparation, filing, registration and reconciliation'],
      ['Income Tax Filing', 'Income tax return preparation and filing'],
      ['Audit', 'Statutory, tax and internal audit'],
    ]) {
      await pool.query(
        `INSERT INTO categories(id,name,description) VALUES ($1,$2,$3)
        ON CONFLICT(name) DO UPDATE SET description = EXCLUDED.description`,
        [randomUUID(), name, description],
      );
    }
    const connection = await pool.query(
      `INSERT INTO gmail_connections
      (id,google_account,connected_at,connection_start_at,status)
      VALUES ($1,'synthetic@example.test',now(),now(),'connected')
      ON CONFLICT(google_account) DO UPDATE SET updated_at = now() RETURNING id`,
      [randomUUID()],
    );
    const connectionId = connection.rows[0].id;
    const sentAt = new Date();
    const dayKey = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(sentAt);
    for (const [id, sender, body] of [
      ['demo-001', 'riya@example.test', 'Sharma & Sons | GSTR-3B filing | 2h\nMehta Traders | ITR draft | 3.5h'],
      [
        'demo-002',
        'aman@example.test',
        'Sharma & Sons | Audit working papers | 1:45\nUnknown Client | GST reconciliation | 90 min',
      ],
      [
        'demo-003',
        'neha@example.test',
        'Gupta Associates | GST return | 2h 30m\nMehta Traders | Audit review | unknown',
      ],
    ]) {
      const result = await persistSyntheticEmail(pool, {
        connectionId,
        gmailMessageId: `${id}-${dayKey}`,
        sender,
        sentAt,
        subject: 'Synthetic timesheet',
        body,
      });
      process.stdout.write(
        `${id}: ${result.duplicate ? 'already seeded' : `${result.entries} entries, ${result.pending} pending`}\n`,
      );
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Seed failed'}\n`);
  process.exitCode = 1;
});
