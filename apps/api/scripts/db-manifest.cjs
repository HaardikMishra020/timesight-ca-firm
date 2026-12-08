// Counts and checksums that identify a Timesight database's contents without reading any of it
// out: used to verify that a restore matches its backup. No email text, names or secrets.
const TABLES = [
  'schema_migrations',
  'app_users',
  'employees',
  'clients',
  'client_aliases',
  'categories',
  'gmail_connections',
  'gmail_message_jobs',
  'emails',
  'email_attachments',
  'extraction_runs',
  'time_entries',
  'review_reasons',
  'entry_audit_log',
  'entity_audit_log',
  'ai_connections',
  'summaries',
  'qa_log',
];

async function manifest(client) {
  const counts = {};
  for (const table of TABLES) {
    const exists = await client.query('SELECT to_regclass($1) IS NOT NULL AS ok', [`public.${table}`]);
    counts[table] = exists.rows[0].ok
      ? Number((await client.query(`SELECT count(*)::bigint AS n FROM ${table}`)).rows[0].n)
      : null;
  }
  const migrations = (await client.query('SELECT name FROM schema_migrations ORDER BY name')).rows.map((r) => r.name);
  const entries = (
    await client.query(
      `SELECT COALESCE(SUM(minutes) FILTER (WHERE status='confirmed'),0)::bigint AS confirmed_minutes,
         md5(COALESCE(string_agg(concat_ws(':',id,status,minutes,work_date,client_id,category_id,version),',' ORDER BY id),''))
           AS entries_md5
       FROM time_entries`,
    )
  ).rows[0];
  return {
    counts,
    migrations,
    confirmedMinutes: Number(entries.confirmed_minutes),
    entriesMd5: entries.entries_md5,
  };
}

/** Differences between two manifests, as readable lines; empty when they match. */
function compare(expected, actual) {
  const problems = [];
  for (const [table, count] of Object.entries(expected.counts))
    if (actual.counts[table] !== count) problems.push(`${table}: expected ${count}, found ${actual.counts[table]}`);
  if (expected.migrations.join() !== actual.migrations.join()) problems.push('applied migrations differ');
  if (expected.confirmedMinutes !== actual.confirmedMinutes)
    problems.push(`confirmed minutes: expected ${expected.confirmedMinutes}, found ${actual.confirmedMinutes}`);
  if (expected.entriesMd5 !== actual.entriesMd5) problems.push('time entry checksum differs');
  return problems;
}

module.exports = { manifest, compare };
