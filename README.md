# Timesight

Timesight turns the timesheets that a CA (chartered accountant) firm's employees email in into
auditable time entries and reports. Employees keep working the way they do today: they email a
spreadsheet or a few lines of free text. Timesight reads the firm's Gmail inbox, extracts every
piece of client work, matches it to the firm's clients and work categories, and confirms what it is
sure of. Anything unclear goes to a review queue. Partners then see where the firm's time goes, by
client, employee and type of work, and can ask questions in plain English.

The original product requirements are in [docs/prd-timesight.pdf](docs/prd-timesight.pdf).

## Contents

- [Features](#features)
- [How an email becomes time entries](#how-an-email-becomes-time-entries)
- [Architecture](#architecture)
- [Repository layout](#repository-layout)
- [Setup](#setup)
- [Running the project](#running-the-project)
- [Testing and quality checks](#testing-and-quality-checks)
- [Further documentation](#further-documentation)
- [Current limits](#current-limits)

## Features

**Email ingestion**

- Connects one Gmail mailbox with Google OAuth (read-only access). A background worker checks it
  for new mail every 10 minutes; **Sync data** in the Mailbox page checks at once.
- Only email from registered employees is processed. Each email's raw content is stored encrypted.
- Reads spreadsheet attachments (`.xlsx`, `.xls`, `.csv`) with flexible column layouts. An
  unfamiliar layout is mapped once (by AI if configured, or by an Admin) and remembered per
  employee.
- Reads plain-text lines in the form `Client | Work description | Hours | Date`.
- With an AI provider configured, reads **free-form text** ("Yesterday 2 hours on Mehta GST, then
  45 mins call with Gupta Assoc."). Only the new part of a reply is read, so earlier messages in a
  thread are not counted twice.

**Dates and hours**

- Understands dates written as `06-12-2026`, `6 Dec 2026` or relative words: today, yesterday, day
  before yesterday, last Friday, 3 days ago. A date written once ("On 6 Dec, A then B") covers every
  entry after it.
- A missing work date falls back to the email's sent date in the firm's timezone and stays marked
  as inferred.
- Hours such as `2h`, `1.5 hrs`, `45 mins` and `1:30` are parsed by the application, never by the
  AI. A range ("2-3 hours") is not guessed; it goes to review.

**Matching and confidence**

- Clients are matched by exact name, known aliases, close spelling and, with AI, partial or informal
  names ("Mehta", "MT", "Sharma ji's firm"). The AI may only choose from a short candidate list
  built by the application, and its confidence is capped at 90%.
- Names that fit two clients equally (for example "Patel" with Patel Sons and Patel Traders) always
  go to review.
- Work categories come from rules, confirmed examples and keywords, with AI classification as a
  fallback.
- Every line gets a confidence score for client, category and hours. The overall score is the
  lowest of the three. A line is auto-confirmed only if every check passes and the overall score
  reaches the firm's threshold (85% by default).

**Review queue**

- Shows each unclear line with its reasons (unknown client, ambiguous client, missing hours,
  unclear date, unusual day total, low confidence), a per-part confidence breakdown, the closest
  matching clients and a link to the original email.
- An Admin can resolve, accept or discard a line, create a client on the spot and apply a choice to
  every line with the same spelling. Choices are learned for future emails.

**Reports and dashboard**

- Overview with totals, work distribution, trend, missing days and ingestion health for any period
  (week, month, financial year or custom).
- Reports drill down by client, employee and category, with every entry traceable to its source
  email. CSV export.
- All numbers come from parameterized SQL over reporting views.

**AI features (bring your own key)**

- Admins add their own AI provider key (Groq or any OpenAI-compatible endpoint), choose models per
  task, and set daily and monthly budgets. AI work can be paused at any time.
- **Ask**: questions in plain English ("How many hours did Parth spend on Mehta yesterday?"). The AI
  turns the question into a structured plan; SQL computes the answer; the AI only words it, and
  every number in the wording is checked against the computed figures. Questions the app cannot
  answer exactly are declined instead of being broadened.
- **Summaries** of the firm, a client, an employee or a category for a period, with every sentence
  tied to the entries it is based on and every figure checked.
- Without an AI provider, everything except free-form text extraction, AI matching, Ask wording and
  summaries keeps working.

**Administration**

- Firm settings: timezone, financial-year start and confidence threshold.
- Employees, clients (with aliases and encrypted PAN/GSTIN) and categories.
- Merge duplicate clients or categories, with a preview first.
- Reprocess an email after a fix: auto-confirmed and pending entries are rebuilt, while entries an
  Admin confirmed or edited are kept. Correction emails can replace earlier days.
- Delete an email and everything derived from it.
- Audit log of every change to an entry, backups with verified restore, and key rotation.

## How an email becomes time entries

```
Gmail inbox
   │  worker: discover + sync (Gmail API, read-only)
   ▼
emails (raw content encrypted in the object store)
   │  worker: extraction run
   ├─ spreadsheet ─► layout detection ─► rows
   ├─ pipe lines  ─► deterministic parser
   └─ free text   ─► AI extraction (quotes checked against the email)
   ▼
lines ─► dates resolved (sent-date fallback, relative words)
      ─► client + category matching (rules, aliases, spelling, AI candidates)
      ─► confidence = min(client, category, hours) and validation
   ▼
time_entries: confirmed  ──►  reporting views ──► dashboard, reports, CSV, Ask, summaries
              needs_review ─► review queue ──► Admin decision ──► confirmed
```

## Architecture

| Part             | Technology                                                        | Role                                                                                       |
| ---------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **API**          | NestJS 11 on Fastify, TypeScript, raw `pg` with parameterized SQL | Auth, Gmail connection, review, reports, admin, AI settings, Ask and summaries (port 3001) |
| **Worker**       | Same codebase (`dist/worker.js`)                                  | Gmail discovery and sync, email extraction, scheduled cleanup                              |
| **Web**          | Next.js 16, React 19                                              | The dashboard (port 3000)                                                                  |
| **Database**     | PostgreSQL 16 with pgvector and pg_trgm                           | Source of truth; numbered SQL migrations; read-only reporting role and views               |
| **Object store** | Local directory (`OBJECT_STORE_DIR`)                              | Encrypted raw emails and attachments                                                       |
| **AI gateway**   | Provider adapters (Groq, OpenAI-compatible)                       | Routing per task, budgets, pause, usage log, strict JSON schemas                           |

Design rules that hold everywhere:

- **Single firm** per deployment for v1.
- **Numbers come from SQL.** An AI response never executes SQL and never supplies a final figure.
- **AI output is untrusted.** Every AI response is validated against a strict schema; quotes must
  exist in the email; client and category picks must come from the application's own list; numbers
  in AI wording must match computed figures.
- **Secrets stay out of logs and responses.** Gmail tokens, AI keys, PAN/GSTIN and raw emails are
  encrypted with AES-256-GCM (envelope keys from `ENCRYPTION_KEYS_JSON` or a KMS) and never
  appear in logs, audit JSON or API responses.
- **Every entry is traceable** to its email, extraction run, source row or text span, and model.

The architecture decision record and the full plan are in
[docs/ENGINEERING_PLAN.md](docs/ENGINEERING_PLAN.md).

## Repository layout

```
apps/api/            NestJS API and worker
  src/auth/          Google sign-in, sessions, roles
  src/gmail/         Gmail OAuth connection, discovery and sync
  src/extraction/    Spreadsheet, text and layout parsers; reprocessing
  src/ingestion/     Email processing, matching, AI-assisted matching, entry persistence
  src/review/        Review queue and actions
  src/reports/       Reporting API and CSV export
  src/ai/            AI gateway, provider adapters, connections, prompts
  src/qa/            Ask (question planning and validated answers)
  src/summaries/     AI summaries with fact checks
  src/domain/        Dates, hours, confidence rules
  migrations/        Numbered SQL migrations (never edit an applied one)
  scripts/           migrate, seed, backup and restore
  test/              Integration tests (need TEST_DATABASE_URL)
apps/web/app/        Next.js dashboard
packages/shared/     Shared types
docs/                Plan, decisions, operations runbook, release checklist, PRD
compose.yaml         Local PostgreSQL (pgvector) on port 5434
```

## Setup

### Prerequisites

- Node.js 22 or newer and pnpm 11
- Docker (for PostgreSQL)
- For real Gmail: a Google Cloud project (see below)
- For AI features: an API key from Groq or another OpenAI-compatible provider

### 1. Install and start the database

```bash
pnpm install
docker compose up -d          # PostgreSQL 16 + pgvector on localhost:5434
```

### 2. Configure the API

Copy `apps/api/.env.example` to `apps/api/.env`. The file is git-ignored; never commit it.

| Variable                                                              | What to set                                                                                                                                                    |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                                        | `postgres://timesight:timesight@localhost:5434/<database>`. Use `timesight` for the demo or a separate database (for example `timesight_live`) for real Gmail. |
| `SESSION_SECRET`                                                      | At least 32 random characters.                                                                                                                                 |
| `ACTIVE_KEY_ID`, `ENCRYPTION_KEYS_JSON`                               | An encryption key, required for Gmail tokens and AI keys. Generate one with the command below.                                                                 |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`                            | From your Google Cloud OAuth client (real sign-in and Gmail only).                                                                                             |
| `GOOGLE_REDIRECT_URI`, `GOOGLE_GMAIL_REDIRECT_URI`                    | Keep the defaults for local use: `http://localhost:3001/auth/google/callback` and `http://localhost:3001/gmail/connection/callback`.                           |
| `FIRM_TIMEZONE`, `FINANCIAL_YEAR_START_MONTH`, `CONFIDENCE_THRESHOLD` | Firm defaults (`Asia/Kolkata`, `4`, `0.85`). They can be changed later in Settings.                                                                            |
| `DEMO_MODE`                                                           | `true` only for the sample-data demo. **Never in production.** Set `false` for real Gmail.                                                                     |

Generate an encryption key (prints the two lines to paste into `.env`; do not share them):

```bash
node -e "const keys={'local-1':require('crypto').randomBytes(32).toString('base64')}; console.log('ACTIVE_KEY_ID=local-1'); console.log('ENCRYPTION_KEYS_JSON='+JSON.stringify(keys))"
```

The web app reads `NEXT_PUBLIC_API_URL` and defaults to `http://localhost:3001`.

### 3. Create the database schema

```bash
pnpm build:api
pnpm --filter @timesight/api migrate
pnpm --filter @timesight/api seed-categories   # the 13 default work categories
```

Run the migrations against the same database that `DATABASE_URL` names.

### 4a. Option A: sample-data demo (no Google needed)

With `DEMO_MODE=true`:

```bash
pnpm --filter @timesight/api seed:demo
```

Then start the servers (see [Running the project](#running-the-project)), open
<http://localhost:3000> and choose **Explore with sample data**.

### 4b. Option B: real Google sign-in and Gmail

1. In [Google Cloud Console](https://console.cloud.google.com/), create a project and enable the
   **Gmail API**.
2. Configure the OAuth consent screen. While it is in **Testing** mode, add every Google account
   that will sign in or connect Gmail as a **test user**; otherwise Google shows
   `Error 403: access_denied`.
3. Create an **OAuth client ID** of type _Web application_ with these authorized redirect URIs:
   - `http://localhost:3001/auth/google/callback`
   - `http://localhost:3001/gmail/connection/callback`
4. Put the client ID and secret in `apps/api/.env` and set `DEMO_MODE=false`.
5. Only approved accounts can sign in. Add the first Admin to the database once (replace the email):

   ```bash
   docker exec timesight-postgres-1 psql -U timesight -d <database> -c \
     "WITH u AS (INSERT INTO app_users(id,email) VALUES (gen_random_uuid(),'you@example.com') RETURNING id)
      INSERT INTO app_user_roles(user_id,role) SELECT id,'admin' FROM u"
   ```

6. Start the servers, open <http://localhost:3000>, choose **Continue with Google**, then in
   **Mailbox** connect Gmail with the same account.
7. In **Settings**, add employees with the email addresses they send timesheets from, and add your
   clients. Timesheets from other senders are ignored.

### 5. Optional: connect an AI provider

In **Settings → AI providers**, add a connection:

- **Groq**: paste your Groq API key and choose a model (for example `openai/gpt-oss-20b`).
- **OpenAI-compatible**: base URL, key and model of any compatible endpoint.

Then pick single routing (one connection for every task) or per-task routing, and optionally set
daily or monthly budgets. Keys are encrypted at rest and never shown again.

## Running the project

Open three terminals at the repository root:

```bash
# 1. API (reloads on code changes)
pnpm --filter @timesight/api dev

# 2. Worker: Gmail sync and email processing (needs a build: pnpm build:api)
pnpm --filter @timesight/api worker

# 3. Web dashboard
pnpm --filter @timesight/web dev
```

Open <http://localhost:3000>. The API runs on <http://localhost:3001>.

- The worker runs compiled code. After changing API code, run `pnpm build:api` and restart the
  worker; the API dev server reloads by itself.
- To process an email again after a fix, use **Reprocess** in the Mailbox page.
- For production: `pnpm build:api`, `pnpm build:web`, then `pnpm start:api`, `pnpm start:web` and
  the worker, with `NODE_ENV=production`, a real encryption key and `DEMO_MODE=false`.

## Testing and quality checks

```bash
# One-time: a separate test database
docker exec timesight-postgres-1 psql -U timesight -d postgres -c "CREATE DATABASE timesight_test"
DATABASE_URL=postgres://timesight:timesight@localhost:5434/timesight_test pnpm --filter @timesight/api migrate

# Unit and integration tests (integration tests skip without TEST_DATABASE_URL)
TEST_DATABASE_URL=postgres://timesight:timesight@localhost:5434/timesight_test pnpm test:api

pnpm lint
pnpm format:check
pnpm build:api
pnpm build:web
pnpm secret-scan        # run before every push: the repository is public
```

Google and AI calls in tests use recorded fakes, so tests need no network or keys. CI
(`.github/workflows/ci.yml`) runs all of these plus a backup-and-restore drill.

## Further documentation

| Document                                                     | Contents                                                         |
| ------------------------------------------------------------ | ---------------------------------------------------------------- |
| [PROGRESS.md](PROGRESS.md)                                   | What has been built, task by task                                |
| [docs/ENGINEERING_PLAN.md](docs/ENGINEERING_PLAN.md)         | Product scope, architecture decision record, data model          |
| [docs/DECISIONS.md](docs/DECISIONS.md)                       | The owner's decisions                                            |
| [docs/IMPLEMENTATION_TASKS.md](docs/IMPLEMENTATION_TASKS.md) | Scoped implementation tasks                                      |
| [docs/OPERATIONS.md](docs/OPERATIONS.md)                     | Backups, restore drill, stuck work, key rotation, pilot          |
| [docs/RELEASE_CHECKLIST.md](docs/RELEASE_CHECKLIST.md)       | Every requirement mapped to its evidence, and what is still open |
| [TODOS.md](TODOS.md)                                         | Checklist                                                        |
| [AGENTS.md](AGENTS.md)                                       | Rules for coding agents working in this repository               |

## Current limits

- One firm per deployment.
- Tested with synthetic data, recorded Google and AI responses, and a live Gmail and Groq trial.
  Real firm timesheets and a pilot are still to come.
- AI providers: Groq and OpenAI-compatible endpoints. Other vendors and embedding-based search are
  not built yet; the candidate-list approach covers semantic client matching for now.
- Encryption keys come from environment variables; a cloud KMS is not wired up yet.
- The Gmail OAuth app must be verified by Google before accounts outside the test-user list can
  connect.
