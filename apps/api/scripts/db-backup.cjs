// Backup of the Timesight database (T20): a pg_dump custom-format archive plus a manifest of counts
// and checksums used to verify a restore. The archive holds firm data and ciphertext; keep it in
// the firm's backup storage, never in the repository (backups/ is ignored).
//   DATABASE_URL=... node scripts/db-backup.cjs [--out backups/name.dump] [--docker <container>]
// --docker runs pg_dump inside the PostgreSQL container when the client tools are not installed.
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { manifest } = require('./db-manifest.cjs');

const option = (name) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
};

function run(command, args, output) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', output ? 'pipe' : 'inherit', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    if (output) child.stdout.pipe(output);
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}: ${stderr.split('\n')[0]}`)),
    );
  });
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const parsed = new URL(url);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13);
  const out = path.resolve(option('out') ?? path.join('backups', `timesight-${stamp}.dump`));
  fs.mkdirSync(path.dirname(out), { recursive: true });

  const pool = new Pool({ connectionString: url });
  const client = await pool.connect();
  try {
    // pg_dump takes its own consistent snapshot. The manifest is read before and after it, and a
    // difference means writes happened meanwhile, so the manifest might not describe the archive.
    const before = await manifest(client);
    const container = option('docker');
    if (container) {
      const file = fs.createWriteStream(out, { mode: 0o600 });
      const closed = new Promise((resolve) => file.on('close', resolve));
      await run(
        'docker',
        [
          'exec',
          container,
          'pg_dump',
          '--format=custom',
          '--no-owner',
          '-U',
          decodeURIComponent(parsed.username),
          '-d',
          parsed.pathname.slice(1),
        ],
        file,
      );
      await closed;
    } else {
      await run('pg_dump', ['--format=custom', '--no-owner', `--dbname=${url}`, `--file=${out}`]);
    }
    const after = await manifest(client);
    if (JSON.stringify(before) !== JSON.stringify(after))
      throw new Error('The database changed during the backup; run it again in a quiet window');
    const sha256 = createHash('sha256').update(fs.readFileSync(out)).digest('hex');
    const info = { createdAt: new Date().toISOString(), database: parsed.pathname.slice(1), sha256, ...after };
    fs.writeFileSync(`${out}.manifest.json`, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
    process.stdout.write(
      `Backup written: ${out} (${fs.statSync(out).size} bytes, ${after.counts.time_entries} entries, sha256 ${sha256.slice(0, 12)}…)\n`,
    );
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Backup failed'}\n`);
  process.exitCode = 1;
});
