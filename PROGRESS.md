# Progress and restart point

## 8 December 2026: T04–T07 finished and verified with recorded responses

The owner lifted the code-only rule for this pass. T04–T07 now have tests, and the bugs found in the audit below are fixed. Nothing here has been tried with live Google credentials or a deployment object store.

**Checks run on the working tree:**

- `pnpm test:api` with `TEST_DATABASE_URL`: 97/97 pass in 17 suites (was 48 in 11).
- `pnpm build:api`, `pnpm build:web`, `pnpm lint` and `pnpm format:check` all pass.
- Migrations 0004 and 0005 are applied to `timesight_test` only. Apply them to `timesight_demo` before running the worker against it.

**T04, encryption and secret hygiene** (`src/security/`):

- `EnvelopeService` uses AES-256-GCM with the key ID stored in the row and a purpose bound as associated data, so a ciphertext copied to another row or column cannot be opened.
- Keys come through a `KeyProvider` interface. `EnvironmentKeyProvider` reads `ACTIVE_KEY_ID` and `ENCRYPTION_KEYS_JSON`; a cloud KMS provider can implement the same interface once hosting is chosen.
- Every failure raises a code-only `EnvelopeError`; messages never contain plaintext or key material.
- `rotateStoredSecrets` re-encrypts Gmail refresh tokens, client PAN/GSTIN and AI keys under the active key, one transaction per column, and writes an audit row with counts only. Run it with `pnpm --filter @timesight/api rotate-keys` after a build. Keep the old key in `ENCRYPTION_KEYS_JSON` until the run succeeds.
- Client PAN/GSTIN: Admin-only `PUT /reference/clients/:id/tax-ids` validates the formats and stores them encrypted. The response and audit row say only whether each value is set.
- `redactSecrets` scrubs sensitive keys and buffers from audit metadata.
- Tests: `src/security/envelope.spec.ts`, `src/security/redact.spec.ts` and `test/secrets.int.spec.ts`. They cover the round trip, tampering, wrong or missing keys, a moved ciphertext, rotation (including that rotation runs only once), clearing a value, and the absence of plaintext or ciphertext in responses and audit JSON.

**T05, Gmail connection** (`src/gmail/gmail-connection.service.ts`):

- All Google calls now go through the `GmailApi` adapter (`src/gmail/gmail-api.ts`).
- Disconnect wipes the token, revokes it at Google on a best-effort basis, and **keeps the history cursor**, so a reconnect resumes from the last sync point.
- Connect, reconnect and disconnect are each audited.
- Reconnecting re-queues failed jobs, except those that failed permanently.
- Only an explicit OAuth rejection (`invalid_grant`, 400/401) marks the connection `reauthorization_required`; network faults stay retryable.

**T06, discovery and worker** (`src/gmail/gmail-sync.service.ts`):

- An advisory lock stops the API and worker from running discovery at the same time.
- A job can only be claimed while its mailbox is connected. A revoked token parks the job without spending an attempt.
- Permanent failures (message deleted from Gmail, message too large) are not retried. Jobs left by a crashed worker are swept back to `ready`, or to `failed` once out of attempts.
- `senderAddress` parses only a well-formed address.
- New Admin-only `GET /gmail/health` returns counts and failure codes, never message IDs or senders.
- Tests: `test/gmail-ingestion.int.spec.ts` (16 tests using the recorded adapter in `test/fakes/recorded-gmail.ts`) and `src/gmail/gmail-sync.spec.ts`. They cover forged state, the token never appearing in responses, refusing a different account, the first rescan, a removed or unknown sender (its raw message is never fetched), duplicate delivery without orphaned objects, transient and storage failures with backoff, deleted and oversized messages, a revoked token, network faults during token refresh, reconnect resuming the cursor, expired-cursor rescan, the crash sweeper, health output and disconnect.

**T07, object storage** (`src/storage/object-store.ts`):

- `ObjectStore` is an abstract class used for dependency injection; `LocalObjectStore` implements it. A deployment store such as S3 or GCS would be another subclass.
- Size limits are set per type: 35 MiB for raw MIME and 10 MiB for attachments.
- Errors are code-only `StorageError`s. Delete succeeds when the object is already gone.
- Migration `0005_email_raw_checksum.sql` adds `emails.raw_sha256` and `raw_size_bytes`, which the worker now fills in.
- Tests: `src/storage/object-store.spec.ts`.

**Still open in this area:**

- **Live checks:** Google OAuth and Gmail sync against a test mailbox, the worker running as its own process (`pnpm --filter @timesight/api worker`), and a cloud KMS and object-store provider all wait on credentials and the hosting choice. There is no frontend UI to connect Gmail yet.
- **Queued emails are not processed:** nothing parses MIME, saves `email_attachments` or advances an email's status. That is T08.
- **Sender spoofing risk:** the sender is checked against the `From` header only. Before trusting live mail, check the `Authentication-Results` header (DKIM/SPF alignment) so a forged `From` cannot create entries.
- **No alerts:** health is exposed only through the endpoint.
- **Not handled yet:** AI-key wiping on delete belongs to T16.
- **Dependency risk:** `xlsx@0.18.5` has known advisories (prototype pollution, ReDoS). Replace it before T08 parses untrusted attachments.

**Task status:** T01–T07 are done; T05–T07 are verified with recorded responses only. T08–T20 have not started; only the earlier synthetic demo pieces exist (the fixture parser, review confirm/discard, client creation and basic reports).

**Next:** T08, MIME and attachment parsing that turns queued emails into extraction runs and replaces `xlsx@0.18.5`. Then T09 and T10. T15 (SQL-only reporting role and permissions) can run alongside them.

## 8 December 2026: earlier status audit (history)

An audit of the uncommitted, untested T04–T07 code, committed as `f7181b7`, found these problems; this pass fixed them all:

- `worker.ts` did not compile because a local `process` function shadowed the global.
- Eight files failed Prettier.
- Migration 0004 was not applied anywhere.
- Disconnect cleared the history cursor, so reconnect rescanned instead of resuming.
- Jobs that ended `failed` were never queued again, so their messages were lost.
- Any token error marked the connection for reauthorization, even a network fault.
- Connect and reconnect were not audited.
- The raw-message checksum was not saved.
- Gmail and storage had no adapters, and none of the code had tests.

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
