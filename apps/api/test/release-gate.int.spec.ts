import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { signSession } from '../src/auth/session';
import { EnvelopeService, EnvironmentKeyProvider, purposes } from '../src/security/envelope';

type Operation = { summary?: string; tags?: string[] };
type OpenApi = { paths: Record<string, Partial<Record<(typeof METHODS)[number], Operation>>> };

/** A free local port for the API under test. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

/**
 * T20 release gate on the real Nest application: the OpenAPI document covers every route, and
 * secrets, tax IDs and raw email content never appear in API responses, logs or audit JSON.
 */
integration('release gate: OpenAPI and secret scan through the HTTP API', () => {
  const sentinel = randomBytes(6).toString('hex');
  const secrets = {
    gmailToken: `refresh-${sentinel}-gmail-token`,
    aiKey: `sk-live-${sentinel}-ai-key`,
    pan: 'QWERT9876Z',
    gstin: '29QWERT9876Z1Z3',
    subject: `Subject ${sentinel} confidential`,
    body: `Body ${sentinel} private client notes`,
  };
  const ids = {
    admin: randomUUID(),
    client: randomUUID(),
    employee: randomUUID(),
    gmail: randomUUID(),
    ai: randomUUID(),
    email: randomUUID(),
    run: randomUUID(),
    entry: randomUUID(),
  };
  const account = `${ids.gmail}@example.test`;
  const logs: string[] = [];
  let server: ChildProcess | undefined;
  let base = '';
  let pool: Pool;
  let directory: string;
  let session: string;
  let document: OpenApi;

  const call = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: {
        cookie: `timesight_session=${session}`,
        ...(payload ? { 'content-type': 'application/json' } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    return { status: response.status, body: await response.text() };
  };

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'timesight-gate-'));
    const keys = { gate: randomBytes(32).toString('base64') };
    const env: Record<string, string> = {
      NODE_ENV: 'test',
      DATABASE_URL: process.env.TEST_DATABASE_URL!,
      SESSION_SECRET: randomBytes(24).toString('hex'),
      ACTIVE_KEY_ID: 'gate',
      ENCRYPTION_KEYS_JSON: JSON.stringify(keys),
      OBJECT_STORE_DIR: directory,
      DEMO_MODE: 'false',
      // Placeholder OAuth client so the redirect routes can build Google URLs; nothing calls Google.
      GOOGLE_CLIENT_ID: 'gate-client.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'gate-client-secret',
      GOOGLE_REDIRECT_URI: 'http://localhost/auth/google/callback',
      GOOGLE_GMAIL_REDIRECT_URI: 'http://localhost/gmail/connection/callback',
    };
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const envelope = new EnvelopeService(new EnvironmentKeyProvider(env));
    await pool.query('INSERT INTO app_users(id,email) VALUES ($1,$2)', [ids.admin, `${ids.admin}@example.test`]);
    await pool.query("INSERT INTO app_user_roles(user_id,role) VALUES ($1,'admin'),($1,'owner')", [ids.admin]);
    await pool.query('INSERT INTO employees(id,name,email) VALUES ($1,$2,$3)', [
      ids.employee,
      `Gate ${sentinel}`,
      `${ids.employee}@example.test`,
    ]);
    await pool.query('INSERT INTO clients(id,canonical_name) VALUES ($1,$2)', [ids.client, `Gate client ${sentinel}`]);
    const token = envelope.encrypt(secrets.gmailToken, purposes.gmailRefreshToken(account));
    await pool.query(
      `INSERT INTO gmail_connections(id,google_account,refresh_token_ciphertext,refresh_token_key_id,connected_at,
         connection_start_at,status) VALUES ($1,$2,$3,$4,now(),now(),'connected')`,
      [ids.gmail, account, token.ciphertext, token.keyId],
    );
    const key = envelope.encrypt(secrets.aiKey, purposes.aiApiKey(ids.ai));
    await pool.query(
      `INSERT INTO ai_connections(id,provider_type,display_name,api_key_ciphertext,api_key_key_id,key_last4,status,
         created_by_id) VALUES ($1,'recorded','Gate key',$2,$3,$4,'active',$5)`,
      [ids.ai, key.ciphertext, key.keyId, secrets.aiKey.slice(-4), ids.admin],
    );
    await pool.query(
      `INSERT INTO emails(id,gmail_connection_id,gmail_message_id,employee_id,sent_at,subject,body_text,raw_object_key,
         status) VALUES ($1,$2,$3,$4,now(),$5,$6,$7,'processed')`,
      [
        ids.email,
        ids.gmail,
        `gate-${ids.email}`,
        ids.employee,
        secrets.subject,
        secrets.body,
        `synthetic://${ids.email}`,
      ],
    );
    await pool.query("INSERT INTO extraction_runs(id,email_id,run_number,status) VALUES ($1,$2,1,'completed')", [
      ids.run,
      ids.email,
    ]);
    await pool.query(
      `INSERT INTO time_entries(id,email_id,extraction_run_id,employee_id,client_id,description,minutes,work_date,
         work_date_inferred,status,source_ref) VALUES ($1,$2,$3,$4,$5,'Ledger review',60,current_date,false,
         'needs_review','body:1')`,
      [ids.entry, ids.email, ids.run, ids.employee, ids.client],
    );

    // The compiled API runs as its own process with real cookies and HTTP; its stdout and stderr
    // are the logs that are scanned. Building first means the gate never tests a stale dist.
    const build = spawnSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.build.json'], {
      cwd: join(__dirname, '..'),
      encoding: 'utf8',
    });
    if (build.status !== 0) throw new Error(`API build failed: ${build.stdout}${build.stderr}`);
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, [join(__dirname, '..', 'dist', 'main.js')], {
      env: { ...process.env, ...env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout!.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
    server.stderr!.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
    for (let attempt = 0; ; attempt += 1) {
      const ready = await fetch(`${base}/health/live`).then(
        (response) => response.ok,
        () => false,
      );
      if (ready) break;
      if (attempt > 100 || server.exitCode !== null) throw new Error(`API did not start: ${logs.join('')}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    document = (await (await fetch(`${base}/openapi-json`)).json()) as OpenApi;
    session = signSession(ids.admin, env.SESSION_SECRET!);
  }, 120_000);

  afterAll(async () => {
    if (server && server.exitCode === null) {
      const exited = new Promise((resolve) => server!.once('exit', resolve));
      server.kill();
      await exited;
    }
    if (pool) {
      await pool.query('DELETE FROM time_entries WHERE email_id=$1', [ids.email]);
      await pool.query('DELETE FROM extraction_runs WHERE email_id=$1', [ids.email]);
      await pool.query('DELETE FROM emails WHERE id=$1', [ids.email]);
      await pool.query('DELETE FROM ai_connections WHERE id=$1', [ids.ai]);
      await pool.query('DELETE FROM gmail_connections WHERE id=$1', [ids.gmail]);
      await pool.query('DELETE FROM entity_audit_log WHERE changed_by_id=$1 OR entity_id=ANY($2::uuid[])', [
        ids.admin,
        [ids.client, ids.ai, ids.gmail],
      ]);
      await pool.query('DELETE FROM clients WHERE id=$1', [ids.client]);
      await pool.query('DELETE FROM employees WHERE id=$1', [ids.employee]);
      await pool.query('DELETE FROM app_user_roles WHERE user_id=$1', [ids.admin]);
      await pool.query('DELETE FROM app_users WHERE id=$1', [ids.admin]);
      await pool.end();
    }
    await rm(directory, { recursive: true, force: true });
  });

  test('every route is in the OpenAPI document with a tag and a summary', () => {
    const operations = Object.entries(document.paths).flatMap(([path, item]) =>
      METHODS.filter((method) => item[method]).map((method) => ({ path, method, op: item[method]! })),
    );
    const missing = operations
      .filter(({ op }) => !op.summary || !op.tags?.length)
      .map(({ method, path }) => `${method.toUpperCase()} ${path}`);
    expect(missing).toEqual([]);
    const listed = new Set(operations.map(({ method, path }) => `${method} ${path}`));
    for (const route of [
      'get /auth/me',
      'get /gmail/connection',
      'post /gmail/sync',
      'get /emails/{id}',
      'get /reviews',
      'patch /entries/{id}',
      'get /reports/overview',
      'get /reports/entries.csv',
      'post /qa/ask',
      'post /summaries',
      'put /ai/settings',
      'get /health/ready',
      'patch /employees/{id}',
    ])
      expect(listed).toContain(route);
    // Every route decorator in the controllers appears in the document, so none is hidden from it.
    const declared = readdirSync(join(__dirname, '..', 'src'), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.controller.ts'))
      .map((file) => readFileSync(join(__dirname, '..', 'src', file), 'utf8'))
      .join('\n')
      .match(/@(Get|Post|Put|Patch|Delete)\(/g);
    expect(operations).toHaveLength(declared!.length);
  });

  // Nest sets status 200 before a @Res() handler runs, and Fastify's reply.redirect keeps a status
  // that is already set, so a redirect without an explicit code reached browsers as a blank 200.
  test('Google sign-in and Gmail grant start with a real 302 redirect to Google', async () => {
    for (const [url, cookie] of [
      ['/auth/google/start', ''],
      ['/gmail/connection/start', `timesight_session=${session}`],
    ] as const) {
      const response = await fetch(`${base}${url}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });
      expect({ url, status: response.status }).toEqual({ url, status: 302 });
      expect(new URL(response.headers.get('location')!).host).toBe('accounts.google.com');
      expect(response.headers.get('set-cookie')).toMatch(/HttpOnly/i);
    }
  });

  test('responses, logs and audit JSON never contain secrets, tax IDs or raw email content', async () => {
    const taxIds = await call('PUT', `/reference/clients/${ids.client}/tax-ids`, {
      pan: secrets.pan,
      gstin: secrets.gstin,
    });
    expect(taxIds.status).toBe(200);
    expect(JSON.parse(taxIds.body)).toMatchObject({ panSet: true, gstinSet: true });

    const reads = [
      '/auth/me',
      '/reference',
      '/gmail/connection',
      '/gmail/health',
      '/emails',
      `/emails/${ids.email}`,
      '/emails/cleanup',
      '/ai/connections',
      '/ai/settings',
      '/ai/status',
      '/ai/usage?from=2026-01-01&toExclusive=2027-01-01',
      '/reviews?limit=50',
      `/entries/${ids.entry}/history`,
      '/reports/entries?period=this_month&status=all&limit=50',
      '/reports/entries.csv?period=this_month&status=all',
      '/settings/firm',
      '/categories',
      '/employees',
    ];
    const bodies: string[] = [taxIds.body];
    for (const url of reads) {
      const response = await call('GET', url);
      expect({ url, status: response.status }).toEqual({ url, status: 200 });
      bodies.push(response.body);
    }
    // Error responses are codes, never the values that failed.
    const bad = await call('PUT', `/reference/clients/${ids.client}/tax-ids`, { pan: `${secrets.pan}X`, gstin: null });
    expect(bad.status).toBe(400);
    bodies.push(bad.body);

    const audit = await pool.query<{ text: string }>(
      `SELECT coalesce(before_json::text,'')||coalesce(after_json::text,'') AS text FROM entity_audit_log
       UNION ALL SELECT coalesce(before_json::text,'')||coalesce(after_json::text,'') FROM entry_audit_log`,
    );
    const haystacks = {
      responses: bodies.join('\n'),
      logs: logs.join('\n'),
      audit: audit.rows.map((r) => r.text).join('\n'),
    };
    const forbidden = [secrets.gmailToken, secrets.aiKey, secrets.pan, secrets.gstin, secrets.subject, secrets.body];
    for (const [where, text] of Object.entries(haystacks))
      for (const value of forbidden)
        expect({ where, leaked: text.includes(value) ? value : null }).toEqual({ where, leaked: null });
    // The client and employee names are not secret: the scan really did see the API's output.
    expect(haystacks.responses).toContain(`Gate client ${sentinel}`);
    expect(haystacks.responses).toContain(secrets.aiKey.slice(-4));
  });
});
