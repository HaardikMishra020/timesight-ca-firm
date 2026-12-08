# Progress and restart point

## Current unverified code session

At the owner's request, the previous session wrote implementation code without running tests, builds, migrations or browser checks, and without adding unit tests. The earlier T01–T03 results below do not validate that code. Do not mark remaining tasks complete until their acceptance checks are run.

## 8 December 2026: status audit of uncommitted T04–T07 code

This audit read the code and ran the existing checks. It did not change code, apply migrations or exercise the browser.

**Uncommitted work on `main` (on top of `3041998`):** `apps/api/src/security/envelope.ts` and module, `src/storage/object-store.ts` and module, `src/gmail/` (connection and sync controllers and services), `src/worker.ts`, `migrations/0004_gmail_jobs.sql`, and edits to `app.module.ts`, `config.ts`, `.env.example`, `.gitignore` (`apps/api/objects/`), `package.json` (`mailparser`, `xlsx@0.18.5`, `@types/mailparser`, `worker` script) and `pnpm-lock.yaml`. None of it has tests.

**Check results** (audit, then updated after step 1 on 8 December 2026; step 1 changed only formatting and the worker's function name, not behavior):

| Check                                    | Result                                                                                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm build:api`                         | Was failing: in `src/worker.ts`, a function named `process` shadowed the global `process` (TS2339). **Fixed in step 1** (renamed to `drainJobs`); now passes. |
| `pnpm format:check`                      | Was failing on 8 new files. **Fixed in step 1** with Prettier; now passes.                                                                                    |
| `pnpm lint`                              | Passes for the API and the web app.                                                                                                                           |
| `pnpm test:api` with `TEST_DATABASE_URL` | 48/48 pass in 11 suites, before and after step 1. These are the T01–T03 tests; none cover the new code.                                                       |
| `pnpm build:web`                         | Passes.                                                                                                                                                       |
| Migrations                               | **Step 1 applied 0004 to `timesight_test`** (0001–0004). `timesight_demo` still has 0001–0003; apply 0004 there before running the worker against it.         |
| Local `.env`                             | `ACTIVE_KEY_ID`, `ENCRYPTION_KEYS_JSON` and `OBJECT_STORE_DIR` are not set, so the encryption, storage and Gmail paths cannot run locally yet.                |

**What exists and what is still missing, by task:**

- **T04 encryption (partial).** An AES-256-GCM envelope (`v1 | nonce | tag | ciphertext`) with a key ID stored separately, purpose-bound AAD, a `rotate()` helper, and failure on a missing key or corrupt envelope. Still missing: a KMS adapter (only the environment-variable key provider exists), a rotation job that re-encrypts stored rows, encryption of client PAN/GSTIN (the `pan_ciphertext` and `gstin_*` columns are unused), redaction tests, and any tests at all.
- **T05 Gmail connection (partial).** An Admin-only `GET /gmail/connection`, `/start`, `/callback` and `POST /disconnect`. It requests the read-only scope with a signed, expiring state cookie bound to the user, checks the account through the Gmail profile, refuses a second account, encrypts the refresh token and leaves it out of responses, and wipes the token on disconnect with an audit row. Problems:
  1. Disconnect sets `history_id=NULL`, so reconnecting rescans from `connection_start_at` instead of resuming from the last sync point. The rescan is idempotent but does not meet the T05 acceptance check.
  2. Connect and reconnect are not audited.
  3. Any token-refresh error, including a network failure, marks the connection `reauthorization_required`.
  4. There are no state-transition or failure-path tests.
- **T06 discovery and worker (partial).** It covers incremental `history` paging, a full rescan when the cursor is missing or expired (HTTP 404), a `gmail_message_jobs` queue with `FOR UPDATE SKIP LOCKED`, exponential backoff up to 6 attempts, a 15-minute stuck-job sweeper, a check that the sender is an active employee before the raw message is fetched, `ON CONFLICT` deduplication, and a worker that polls every 10 minutes. Problems:
  1. The worker does not build (see above).
  2. Jobs that end `failed`, for example after 6 attempts while the token is revoked, are never queued again, because discovery's `ON CONFLICT DO NOTHING` skips them. Those messages are silently lost.
  3. Queued `emails` rows are never processed: nothing parses MIME, saves `email_attachments` or runs extraction. `mailparser` and `xlsx` are installed but not used.
  4. Gmail calls use `fetch` directly instead of an injectable adapter, so the recorded-response tests T06 requires cannot be written without refactoring.
  5. There are no ingestion health endpoints and no tests.
- **T07 object storage (partial).** A local-filesystem store that encrypts each object, creates files with `0600` permissions and never overwrites them (`wx`), has a 10 MiB limit and a MIME allowlist, validates keys, and removes orphaned objects after a duplicate insert or a failure. Problems: the SHA-256 it computes for the raw message is not saved (`emails` has no checksum column); there is no configurable adapter interface for the deployment object store; there are no failure fixtures or tests.
- **Dependency risk for T08:** `xlsx@0.18.5` is the last npm release of SheetJS and has known advisories (prototype pollution, ReDoS). Before parsing untrusted attachments, replace it with the vendor's current build or another parser.

**Task status:** T01–T03 are done and verified. T04–T07 are partly written and unverified. T08–T20 have not started; besides that, only the earlier synthetic demo pieces exist (the fixture parser, review confirm/discard, client creation and basic reports).

**Next, in order:**

1. ~~Rename the worker's `process` function, run Prettier, and make `pnpm build:api` pass.~~ Done 8 December 2026.
2. ~~Apply 0004 to `timesight_test`.~~ Done 8 December 2026.
3. Finish T04: envelope tests (round trip, wrong key ID, tampering, purpose mismatch, rotation), a KMS adapter interface, PAN/GSTIN encryption and a redaction test.
4. Finish T05 and T06: put the Gmail HTTP calls behind an adapter; resume from the last sync point on reconnect; re-queue `failed` jobs after reauthorization; audit connect events; add recorded-response tests for duplicate delivery, removed sender, revoked token, expired cursor and worker crash.
5. Finish T07: an adapter interface, checksum persistence and failure fixtures.
6. Then T08 (MIME and attachment parsing that turns queued emails into extraction runs), T09 and T10, which are the critical path to live ingestion.

T15 (SQL-only reporting role and permissions) can be built alongside the extraction work because its core report code already exists.

## 8 December 2026 — T01, T02 and T03 verification

- **T01:** Created a clean `timesight_demo` database, applied migrations 0001–0003, and seeded six synthetic entries. The ignored `apps/api/.env` now points to it. Browser sign-in succeeded. Adding two sample lines created one automatically confirmed entry and one pending entry; creating `New Demo Client` and confirming that entry worked, and discarding an invalid-hours entry removed it from review. The overview moved from 9.8 h across four confirmed entries to 11.3 h across six, with one remaining pending entry. No tracked demo data or credentials were added.
- **T02:** Added ESLint for API and Next.js, Prettier and CI lint/format gates. The existing API and web TypeScript configs have `strict: true`. Frozen install, formatting, lint, PostgreSQL tests and both builds passed locally. [GitHub Actions run 5](https://github.com/HaardikMishra020/timesight-ca-firm/actions/runs/47992273107) passed on commit `e69a90c`, including install, formatting, lint, PostgreSQL migration and tests, and both builds.
- **T03:** Added callback tests for identity-only scopes, PKCE, state, flow expiry, verified email and nonce; PostgreSQL tests cover immutable subject binding, unlisted/inactive users, Owner/Admin and dual memberships, settings authorization and secret-free audit. Rejected bindings now return 401. The suite has 48 passing tests with `TEST_DATABASE_URL`; both builds and lint/format pass. Live Google OAuth and browser logout with a real account remain unverified without credentials.
- **Next (superseded):** T04–T07 code has since been written without verification; see the status audit above.

Read [AGENTS.md](AGENTS.md), [docs/DECISIONS.md](docs/DECISIONS.md), [docs/ENGINEERING_PLAN.md](docs/ENGINEERING_PLAN.md), and then choose one task from [docs/IMPLEMENTATION_TASKS.md](docs/IMPLEMENTATION_TASKS.md). This file describes the repository as of the 8 December 2026 handoff; it is a status record, not a claim that the PRD is complete.

## Completed and locally verified

- Git repo on `main`, remote `https://github.com/HaardikMishra020/timesight-ca-firm.git` (public by owner choice). Planning PRD, schema and initial code were pushed through commit `1f97588` before the latest local work.
- pnpm monorepo with NestJS API, Next.js frontend, PostgreSQL 16/pgvector Compose service on localhost port 5434, migration runner and three migrations. `docs/schema-proposal.sql` is retained for review history; `apps/api/migrations/` is executable truth.
- Synthetic seed and pipe-delimited fixture parser; verified sender allowlist before email persistence, duplicate Gmail message guard, extraction-run and entry records, confirmed/pending decisions, and timezone sent-date fallback.
- Google sign-in code with state, PKCE, nonce, verified email, allowlist subject binding and signed cookie; route guard and Admin checks. Live Google OAuth was **not** tested without credentials.
- Settings read/update with audit; review queue, confirm/discard with entry audit; active client/category validation; client creation with alias and entity audit; SQL totals and grouped reports with pending/missing coverage.
- Next.js demo UI for sign-in, period/entity filters, confirmed/pending metrics, client/employee/category breakdown, review correction/discard and client creation, sample-line entry, and firm settings. Desktop overview and earlier mobile layout were visually inspected.
- Previous handoff verification: `39` Jest tests passed against `timesight_test`; both builds passed. [GitHub Actions run 3](https://github.com/HaardikMishra020/timesight-ca-firm/actions/runs/47989358110) passed on code commit `2a77eb4`. Current T01–T03 results are above.

## Partially complete or unverified

- The previous local database mismatch was resolved for T01 using a clean `timesight_demo` database. Do not run the migration runner on the older `timesight` database without checking it: it had planning DDL applied manually before migration tracking.
- Local `.env` is ignored by Git and contains a generated demo session secret; never commit it.
- Google sign-in needs OAuth credentials and an allowlisted real user. Gmail grant is a separate planned flow; signing in does not connect the mailbox.
- The API's OpenAPI document exists at `/openapi`, but coverage and DTO/error documentation are incomplete. Auth, authorization, security and settings edge cases need broader tests.

## Pending product work

Live Gmail grant and sync; durable worker/retry/sweeper; secure object storage; `.xlsx/.xls/.csv` parsers; versioned AI extraction; fuzzy client/category matching; transactional reprocessing and correction-email supersession; complete review/merge/delete workflows; reporting trends/drill-down and SELECT-only role; BYOK AI gateway, Q&A and summaries; live frontend surfaces; performance, backup/restore and pilot evaluation. Execute the scoped tasks in [docs/IMPLEMENTATION_TASKS.md](docs/IMPLEMENTATION_TASKS.md).

## Local restart and verification

From repository root: `docker compose up -d`, `pnpm install --frozen-lockfile`, and inspect `apps/api/.env` (ignored). Use a clean matching database URL, then `pnpm --filter @timesight/api migrate`, `pnpm build:api`, and `pnpm --filter @timesight/api seed:demo`. Run `pnpm --filter @timesight/api dev` and `pnpm --filter @timesight/web dev` in separate terminals. Open `http://localhost:3000` and use **Explore with sample data**.

For the PostgreSQL integration suite in PowerShell: set `$env:TEST_DATABASE_URL='postgres://timesight:timesight@localhost:5434/timesight_test'`, then run `pnpm test:api`. A missing `TEST_DATABASE_URL` skips the integration suite. Build checks: `pnpm build:api` and `pnpm build:web`. Keep real samples and credentials out of the public repo.
