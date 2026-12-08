#!/usr/bin/env node
// Scans tracked files for credentials and real tax identifiers before anything reaches the public
// repository (T20). Reports file, line and rule only; matched values are never printed.
//   node scripts/secret-scan.mjs            tracked files
//   node scripts/secret-scan.mjs --staged   files staged for the next commit
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const RULES = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Google OAuth client secret', /\bGOCSPX-[A-Za-z0-9_-]{20,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Google OAuth token', /\bya29\.[A-Za-z0-9_-]{20,}|\b1\/\/0[A-Za-z0-9_-]{30,}/],
  ['GitHub token', /\b(ghp|gho|ghs|ghu)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{40,}/],
  ['Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['API key (sk-)', /\bsk-(proj-)?[A-Za-z0-9]{32,}\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['database URL with password', /postgres(ql)?:\/\/[^:\s/]+:(?!timesight@)[^@\s]+@(?!localhost|127\.0\.0\.1|\[::1\])/],
  ['encryption key value', /ENCRYPTION_KEYS_JSON\s*=\s*['"]?\{/],
  ['session secret value', /SESSION_SECRET\s*=\s*(?!replace-with)[^\s'"]{16,}/],
  ['PAN', /\b[A-Z]{3}[ABCFGHLJPT][A-Z][0-9]{4}[A-Z]\b/],
  ['GSTIN', /\b[0-3][0-9][A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/],
];
// Synthetic identifiers used by tests and fixtures; they are not anyone's real PAN or GSTIN.
const ALLOWED = new Set(['ABCDE1234F', '27ABCDE1234F1Z5', 'QWERT9876Z', '29QWERT9876Z1Z3']);
const SKIP = [/^docs\/prd-timesight\.pdf$/, /^pnpm-lock\.yaml$/, /\.(png|jpe?g|gif|ico|pdf|xlsx|xls|zip)$/i];

const staged = process.argv.includes('--staged');
const files = execFileSync(
  'git',
  staged ? ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACM'] : ['ls-files', '-z'],
  {
    encoding: 'utf8',
  },
)
  .split('\0')
  .filter(Boolean);

const findings = [];
for (const file of files) {
  // Environment files hold real settings; only the committed examples may be tracked.
  if (/(^|\/)\.env(\.|$)/.test(file) && !file.endsWith('.env.example')) {
    findings.push(`${file}: tracked environment file`);
    continue;
  }
  if (SKIP.some((pattern) => pattern.test(file))) continue;
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    continue; // deleted in the working tree
  }
  if (text.includes('\0')) continue; // binary
  text.split(/\r?\n/).forEach((line, index) => {
    for (const [name, pattern] of RULES) {
      const match = line.match(pattern);
      if (match && !ALLOWED.has(match[0])) findings.push(`${file}:${index + 1}: ${name}`);
    }
  });
}

if (findings.length) {
  process.stderr.write(`Possible secrets or real identifiers (${findings.length}):\n${findings.join('\n')}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`Secret scan: ${files.length} files clean.\n`);
}
