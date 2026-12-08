// Restore drill and recovery (T20): restores a db-backup.cjs archive into a target database and
// checks it against the backup's manifest (row counts, migrations, confirmed minutes, entry checksum)
// and that the read-only reporting role still works.
//   node scripts/db-restore.cjs --in backups/x.dump --target postgres://.../timesight_restore \
//     --confirm timesight_restore [--create] [--docker <container>]
// The target is wiped first (--clean), so --confirm must repeat its database name.
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { Pool } = require('pg');
const { compare, manifest } = require('./db-manifest.cjs');

const option = (name) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
};
const flag = (name) => process.argv.includes(`--${name}`);

function run(command, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: [input ? 'pipe' : 'ignore', 'inherit', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    if (input) input.pipe(child.stdin);
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}: ${stderr.trim().split('\n')[0]}`)),
    );
  });
}

async function main() {
  const input = option('in');
  const target = option('target');
  if (!input || !target) throw new Error('Usage: --in <file.dump> --target <postgres URL> --confirm <database>');
  const parsed = new URL(target);
  const database = parsed.pathname.slice(1);
  if (option('confirm') !== database) throw new Error(`--confirm must repeat the target database name (${database})`);
  const expected = JSON.parse(fs.readFileSync(`${input}.manifest.json`, 'utf8'));
  const sha256 = createHash('sha256').update(fs.readFileSync(input)).digest('hex');
  if (sha256 !== expected.sha256) throw new Error('The archive does not match its manifest checksum');
  if (database === expected.database && !flag('same-database'))
    throw new Error('Target is the database that was backed up; pass --same-database to restore over it');

  if (flag('create')) {
    const admin = new Pool({ connectionString: Object.assign(new URL(target), { pathname: '/postgres' }).toString() });
    try {
      const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [database]);
      if (!exists.rowCount) await admin.query(`CREATE DATABASE "${database.replaceAll('"', '""')}"`);
    } finally {
      await admin.end();
    }
  }
  // Roles live outside a database dump: recreate the reporting role and membership the grants need.
  const pool = new Pool({ connectionString: target });
  try {
    await pool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='timesight_reporting') THEN
        CREATE ROLE timesight_reporting NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
      END IF;
      IF NOT pg_has_role(current_user,'timesight_reporting','MEMBER') THEN
        EXECUTE format('GRANT timesight_reporting TO %I', current_user);
      END IF;
    END $$`);
    const args = ['--clean', '--if-exists', '--no-owner', '--exit-on-error', '--single-transaction'];
    const container = option('docker');
    if (container)
      await run(
        'docker',
        ['exec', '-i', container, 'pg_restore', ...args, '-U', decodeURIComponent(parsed.username), '-d', database],
        fs.createReadStream(input),
      );
    else await run('pg_restore', [...args, `--dbname=${target}`, input]);

    const client = await pool.connect();
    try {
      const problems = compare(expected, await manifest(client));
      await client.query('BEGIN READ ONLY');
      await client.query('SET LOCAL ROLE timesight_reporting');
      const reporting = await client.query('SELECT count(*)::bigint AS n FROM reporting_entries');
      await client.query('ROLLBACK');
      if (problems.length) throw new Error(`Restore does not match the backup:\n${problems.join('\n')}`);
      process.stdout.write(
        `Restore verified into ${database}: ${expected.counts.time_entries} entries, ${expected.confirmedMinutes} confirmed minutes, ` +
          `${expected.migrations.length} migrations, reporting role reads ${reporting.rows[0].n} rows.\n`,
      );
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Restore failed'}\n`);
  process.exitCode = 1;
});
