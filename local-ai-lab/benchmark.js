// Local-AI benchmark: runs the synthetic emails through each configuration with Timesight's real
// text-extraction prompt, provider adapters, schema and evidence rules (dist build).
//
// Usage (from apps/api, after `pnpm build:api`):
//   node ../../local-ai-lab/benchmark.js ollama:qwen3.5:4b graph:qwen2.5:7b groq
//
//   ollama:<model>  Ollama on this machine
//   graph:<model>   the sidecar's LangGraph flow over that Ollama model (sidecar on :8100)
//   groq            the Groq connection saved in Timesight (key decrypted in memory, never printed;
//                   needs DATABASE_URL, ACTIVE_KEY_ID and ENCRYPTION_KEYS_JSON from apps/api/.env)
//
// Metrics per configuration: valid answers, field accuracy, confident errors (a wrong entry that
// Timesight's rules still rate at or above the 0.85 auto-confirm threshold), review share and
// latency. Only synthetic emails are sent anywhere.
const path = require('path');
const fs = require('fs');
const api = process.cwd();
const req = (p) => require(path.join(api, p));
const { z } = req('node_modules/zod');
const t = req('dist/ai/tasks.js');
const { ollamaProvider, groqProvider, openAiCompatibleProvider } = req('dist/ai/openai-compatible.js');
const { DEFAULT_CATEGORIES } = req('dist/categories/default-categories.js');
const emails = require('./benchmark-emails.js');

const THRESHOLD = 0.85;
const categories = DEFAULT_CATEGORIES.map((c) => ({ name: c.name, description: c.description }));
const norm = (s) => (s || '').toLowerCase();

function loadEnv() {
  const file = path.join(api, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2];
  }
}

async function groqTarget() {
  loadEnv();
  const { Pool } = req('node_modules/pg');
  const { EnvelopeService, EnvironmentKeyProvider, purposes } = req('dist/security/envelope.js');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const row = (
    await pool.query(
      `SELECT id,base_url,default_model,api_key_ciphertext,api_key_key_id FROM ai_connections
       WHERE provider_type='groq' AND status='active' ORDER BY created_at LIMIT 1`,
    )
  ).rows[0];
  await pool.end();
  if (!row) throw new Error('No active Groq connection in Timesight');
  const envelope = new EnvelopeService(new EnvironmentKeyProvider(process.env));
  const apiKey = envelope
    .decrypt(row.api_key_ciphertext, row.api_key_key_id, purposes.aiApiKey(row.id))
    .toString('utf8');
  return { provider: groqProvider({ apiKey, baseUrl: row.base_url }), model: row.default_model };
}

async function target(config) {
  if (config === 'groq') return groqTarget();
  const [kind, ...rest] = config.split(':');
  const model = rest.join(':');
  if (kind === 'ollama') return { provider: ollamaProvider({ apiKey: null, baseUrl: null }), model };
  if (kind === 'graph')
    return {
      provider: openAiCompatibleProvider({ apiKey: null, baseUrl: 'http://127.0.0.1:8100/v1' }),
      model: `timesight-extract-graph:${model}`,
    };
  throw new Error(`Unknown configuration ${config}`);
}

async function extract({ provider, model }, body) {
  const sanitized = t.sanitizeEmailText(body);
  const spec = t.textExtractionSpec(sanitized, categories, []);
  let started = Date.now();
  let response;
  // Free-tier rate limits (Groq) are waited out; only the successful call is timed.
  for (let attempt = 0; ; attempt++) {
    started = Date.now();
    try {
      response = await call(provider, model, spec);
      break;
    } catch (error) {
      if (error.code === 'AI_RATE_LIMITED' && attempt < 6) {
        await new Promise((resolve) => setTimeout(resolve, 20_000));
        continue;
      }
      return { ms: Date.now() - started, error: error.code || 'request failed' };
    }
  }
  const ms = Date.now() - started;
  const parsed = spec.schema.safeParse(response.output);
  if (!parsed.success) return { ms, error: 'schema' };
  try {
    return { ms, lines: t.linesFromTextExtraction(sanitized, parsed.data) };
  } catch {
    return { ms, error: 'evidence' };
  }
}

function call(provider, model, spec) {
  return provider.complete(
    {
      task: spec.task,
      model,
      promptVersion: spec.promptVersion,
      system: spec.system,
      input: spec.input,
      schemaName: spec.schemaName,
      jsonSchema: z.toJSONSchema(spec.schema),
      maxOutputTokens: spec.maxOutputTokens,
    },
    AbortSignal.timeout(180_000),
  );
}

const confidence = (line) =>
  Math.min(line.aiConfidence?.client ?? 1, line.aiConfidence?.category ?? 1, line.aiConfidence?.hours ?? 1);
// Timesight confirms only with a client, a category and hours, all at or above the threshold.
const sure = (line) =>
  line.minutes !== null && Boolean(line.clientRaw.trim()) && Boolean(line.categoryRaw) && confidence(line) >= THRESHOLD;

function findLine(lines, word) {
  const words = word.split(' ');
  return lines.find((line) => words.every((w) => norm(line.clientRaw).includes(w)));
}

/** Points earned and possible, plus confident errors, for one email. */
function score(expected, lines) {
  if (expected === 'no-confirmable') {
    const bad = lines.filter(sure).length;
    return { ok: bad ? 0 : 1, of: 1, confidentErrors: bad, notes: bad ? ['confirmable entry'] : [] };
  }
  let ok = lines.length === expected.length ? 1 : 0;
  const notes = ok ? [] : [`entries ${lines.length}/${expected.length}`];
  const matched = new Set();
  let confidentErrors = 0;
  for (const [word, category, minutes, date] of expected) {
    const line = findLine(lines, word);
    if (!line) {
      notes.push(`missing ${word}`);
      continue;
    }
    matched.add(line);
    ok++;
    const gotDate = line.workDate || norm(line.relativeDate) || null;
    const checks = [
      [line.categoryRaw === category, `${word} category=${line.categoryRaw}`],
      [(line.minutes ?? null) === minutes, `${word} minutes=${line.minutes}`],
      [date === null ? !line.workDate : gotDate === date, `${word} date=${gotDate}`],
    ];
    let wrong = false;
    for (const [pass, note] of checks) {
      if (pass) ok++;
      else {
        notes.push(note);
        wrong = true;
      }
    }
    if (wrong && sure(line)) confidentErrors++;
  }
  // Entries nobody wrote that would still be confirmed.
  confidentErrors += lines.filter((line) => !matched.has(line) && sure(line)).length;
  return { ok, of: 1 + expected.length * 4, confidentErrors, notes };
}

const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};

(async () => {
  const summary = [];
  for (const config of process.argv.slice(2)) {
    const tgt = await target(config);
    console.log(`\n### ${config}${config === 'groq' ? ` (${tgt.model})` : ''}`);
    let ok = 0;
    let of = 0;
    let valid = 0;
    let confidentErrors = 0;
    let entries = 0;
    let review = 0;
    const times = [];
    const only = process.env.BENCH_DEBUG;
    for (const [name, body, expected] of emails.filter(([n]) => !only || n === only)) {
      const result = await extract(tgt, body);
      times.push(result.ms);
      const possible = expected === 'no-confirmable' ? 1 : 1 + expected.length * 4;
      if (result.error) {
        of += possible;
        console.log(`${name.padEnd(14)} ${String(result.ms).padStart(6)}ms  INVALID (${result.error})`);
        continue;
      }
      valid++;
      const s = score(expected, result.lines);
      // BENCH_DEBUG=<email name> prints what the model returned for that email.
      if (process.env.BENCH_DEBUG === name)
        console.log(result.lines.map((l) => [l.clientRaw, l.categoryRaw, l.minutes, l.workDate, l.aiConfidence]));
      ok += s.ok;
      of += s.of;
      confidentErrors += s.confidentErrors;
      entries += result.lines.length;
      review += result.lines.filter((line) => !sure(line)).length;
      const flag = s.confidentErrors ? `  CONFIDENT ERROR x${s.confidentErrors}` : '';
      console.log(
        `${name.padEnd(14)} ${String(result.ms).padStart(6)}ms  ${s.ok}/${s.of}  ${s.notes.join('; ')}${flag}`,
      );
    }
    const row = {
      config: config === 'groq' ? `groq ${tgt.model}` : config,
      valid: `${valid}/${emails.length}`,
      accuracy: `${Math.round((100 * ok) / of)}% (${ok}/${of})`,
      confidentErrors,
      reviewShare: entries ? `${Math.round((100 * review) / entries)}%` : '-',
      p50: `${(percentile(times, 50) / 1000).toFixed(1)} s`,
      p95: `${(percentile(times, 95) / 1000).toFixed(1)} s`,
    };
    summary.push(row);
    console.log(JSON.stringify(row));
  }
  console.log('\n| Configuration | Valid | Accuracy | Confident errors | Review share | p50 | p95 |');
  console.log('| --- | --- | --- | --- | --- | --- | --- |');
  for (const r of summary)
    console.log(
      `| ${r.config} | ${r.valid} | ${r.accuracy} | ${r.confidentErrors} | ${r.reviewShare} | ${r.p50} | ${r.p95} |`,
    );
})().catch((error) => {
  console.error('benchmark failed:', error.message);
  process.exit(1);
});
