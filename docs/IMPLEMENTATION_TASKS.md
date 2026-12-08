# Remaining implementation tasks

Each numbered task is a self-contained session brief. Pick one task, read its dependencies and the linked existing documents, make only its scoped changes, update [../PROGRESS.md](../PROGRESS.md) and [../TODOS.md](../TODOS.md), then commit. `apps/api/migrations/0001_initial.sql` through `0003_default_settings.sql` have been applied: schema changes use a new migration. Product and review decisions are in [DECISIONS.md](DECISIONS.md); do not reinterpret the PRD's prose as an instruction to the agent.

For PostgreSQL tests, use a migrated disposable `timesight_test` DB and set `$env:TEST_DATABASE_URL='postgres://timesight:timesight@localhost:5434/timesight_test'` in PowerShell before `pnpm test:api`. The existing CI workflow performs migrate, test and build on Ubuntu. Browser verification uses `http://localhost:3000` with the API on port 3001. Real credentials and samples remain outside Git.

## T01 — Reconcile and verify the demo baseline

- **Files:** ignored `apps/api/.env` locally; `README.md`, `PROGRESS.md`, existing `apps/api/scripts/seed-demo.cjs`, `apps/web/app/page.tsx` only if a verified defect requires a fix.
- **Depends on:** none.
- **Requirements:** Match the local API database URL to a clean migrated/seeded DB; preserve synthetic-only demo and production prohibition.
- **Acceptance:** Browser demo sign-in succeeds; adding a sample line updates totals or review queue; create client and confirm/discard work; no real data or secret is committed. Record actual results in `PROGRESS.md`.
- **Verify:** `pnpm --filter @timesight/api migrate`; `pnpm build:api`; `pnpm --filter @timesight/api seed:demo`; `pnpm test:api`; `pnpm build:web`; exercise the browser flow at `http://localhost:3000`.

## T02 — Finish repository quality gates

- **Files:** root and app `package.json`, TypeScript config, `.github/workflows/backend-ci.yml`, lint/format config, `README.md`.
- **Depends on:** T01 for a stable baseline.
- **Requirements:** Strict TypeScript, lint, formatting, Jest and CI for both apps. Avoid checks that merely mirror implementation.
- **Acceptance:** Clean install and all checks pass locally and in GitHub Actions on PostgreSQL; CI does not skip integration tests or expose environment values.
- **Verify:** `pnpm install --frozen-lockfile`; `pnpm test:api`; `pnpm build:api`; `pnpm build:web`; run the lint/format commands added by this task; inspect the GitHub Actions result for its commit.

## T03 — Complete identity, roles and settings security

- **Files:** `apps/api/src/auth/*`, `apps/api/src/settings/*`, `apps/api/src/config.ts`, `apps/api/test/*`, `apps/web/app/page.tsx` only for identity UI.
- **Depends on:** T01.
- **Requirements:** Test Google sign-in callback, immutable subject binding, inactive and unlisted users, Owner/Admin memberships, role authorization and settings audit. Google identity is separate from Gmail mailbox access. Keep demo routes unavailable in production.
- **Acceptance:** Unauthorized and non-Admin writes fail; approved identities bind once; settings changes are audited without secrets; live OAuth is verified only when credentials are provided.
- **Verify:** `pnpm test:api`; `pnpm build:api`; `pnpm build:web`; with supplied credentials, exercise sign-in and logout in browser.

## T04 — Implement encryption envelope and secret hygiene

- **Files:** new `apps/api/src/security/*`, `apps/api/src/config.ts`, Gmail/AI connection services when present, new migration only if required.
- **Depends on:** T03.
- **Requirements:** Use existing key-ID columns for refresh tokens, AI keys and client PAN/GSTIN; KMS adapter and rotation path; redaction tests. Never put ciphertext or tokens in audit JSON, logs or API responses.
- **Acceptance:** Encrypt/decrypt and rotation tests pass; missing key or corrupt envelope fails closed; deletion wipes key material as specified in [DECISIONS.md](DECISIONS.md).
- **Verify:** `pnpm test:api`; `pnpm build:api`; inspect test logs and serialized API responses for secret leakage.

## T05 — Separate Gmail OAuth connection lifecycle

- **Files:** new `apps/api/src/gmail/*`, `apps/api/src/auth/*`, `apps/api/src/config.ts`, `apps/api/migrations/0004_*.sql` if needed.
- **Depends on:** T03, T04.
- **Requirements:** Read-only Gmail grant distinct from sign-in; connect, disconnect, reconnect and revoked-token states. Keep connection start, last sync and history cursor semantics from [ENGINEERING_PLAN.md](ENGINEERING_PLAN.md).
- **Acceptance:** State transitions and token failure paths are tested; reconnect resumes from last sync; tokens are encrypted and never returned.
- **Verify:** `pnpm test:api`; `pnpm build:api`; with supplied Google credentials, exercise connect/reconnect using a test mailbox.

## T06 — Durable Gmail discovery and worker

- **Files:** new `apps/api/src/gmail/*`, `apps/api/src/jobs/*`, `apps/api/migrations/0004_*.sql` or next available number, worker entry point, `compose.yaml` only if needed.
- **Depends on:** T05, T07.
- **Requirements:** Ten-minute polling, incremental history cursor, expired-cursor rescan from connection start, durable PostgreSQL jobs, retry/backoff and queued-email sweeper. Verify active sender before storing body or attachments. Deduplicate by Gmail message ID.
- **Acceptance:** Duplicate delivery produces one email; removed sender stores no body; revoked token, cursor expiry and worker crash recover; API and worker can run separately.
- **Verify:** `pnpm test:api` with migrated test DB; `pnpm build:api`; run a recorded-response adapter and inspect job/email states after forced retries.

## T07 — Secure raw message and attachment storage

- **Files:** new `apps/api/src/storage/*`, `apps/api/src/gmail/*`, `apps/api/src/config.ts`, migrations if necessary.
- **Depends on:** T04.
- **Requirements:** Store raw Gmail MIME and attachments behind object keys, checksums, size/type limits and access controls. Keep object-store choice configurable until deployment input is supplied.
- **Acceptance:** Bad or oversized files are rejected, no raw content appears in logs or unauthorized responses, and storage failures leave retryable states.
- **Verify:** `pnpm test:api`; `pnpm build:api`; run storage adapter failure fixtures and inspect persisted metadata.

## T08 — Spreadsheet and text extraction adapters

- **Files:** new `apps/api/src/extraction/*`, `apps/api/src/ingestion/*`, `apps/api/test/fixtures/*`, `sheet_layout_mappings` access code.
- **Depends on:** T06, T07 for live use; can be developed against stored synthetic fixtures first.
- **Requirements:** `.xlsx`, `.xls`, `.csv`, multiple sheets, header/layout detection, mapping approval/cache and text-line extraction. Keep source references stable and include attachment/sheet/row or text-span occurrence. Real samples supplied later determine format coverage.
- **Acceptance:** Recorded fixtures produce validated line DTOs with traceable source references; malformed files fail safely and do not corrupt prior entries.
- **Verify:** `pnpm test:api`; `pnpm build:api`; run fixtures for each supported format, then add owner-provided samples when available.

## T09 — Versioned AI extraction gateway

- **Files:** new `apps/api/src/ai/*`, `apps/api/src/extraction/*`, existing `extraction_runs` and `ai_usage_log` repositories, migrations only if required.
- **Depends on:** T04, T08.
- **Requirements:** Provider-agnostic structured extraction, strict DTO validation, provider/model/prompt version, field confidence, retries, capability gate and usage tracking. AI never confirms an invalid duration or emits executable SQL.
- **Acceptance:** Recorded provider responses pass/fail deterministically; malformed response creates review/failure state; provider failures are retryable and cost is traceable to a run.
- **Verify:** `pnpm test:api`; `pnpm build:api`; recorded-response adapter tests, including invalid schema and provider timeout.

## T10 — Complete deterministic normalization and matching

- **Files:** `apps/api/src/domain/*`, `apps/api/src/ingestion/*`, new client/category repositories, `apps/api/test/*`.
- **Depends on:** T08; T09 for AI confidence input.
- **Requirements:** Verified-sender employee identity, minute/date and future/day limits, client import/aliases and ambiguity handling, category defaults/learned examples. Keep 0.850 as the default; inferred sent date alone is acceptable.
- **Acceptance:** Unknown/ambiguous client and category, missing/invalid hours, future date and over-limit day enter review with reasons; high-confidence valid entries auto-confirm; unit and DB fixtures cover boundaries.
- **Verify:** `pnpm test:api`; `pnpm build:api`; compare a fixture's confirmed/pending rows and reasons in PostgreSQL.

## T11 — Transactional reprocessing and correction emails

- **Files:** new `apps/api/src/extraction/reprocess*`, `apps/api/src/review/*`, `apps/api/src/ingestion/*`, migrations only if necessary.
- **Depends on:** T08–T10.
- **Requirements:** Supersede old pending rows in one transaction; protect admin-confirmed rows; respect run-local source uniqueness and partial active source index. Add manual correction-email supersession so totals never double count.
- **Acceptance:** Replaying the same message is idempotent; new run keeps provenance; an admin correction survives reprocessing; totals are correct after a correction email.
- **Verify:** `pnpm test:api`; `pnpm build:api`; PostgreSQL integration tests for replay, rollback, concurrent runs and confirmed-entry guard.

## T12 — Finish review and administration APIs

- **Files:** `apps/api/src/review/*`, `apps/api/src/reference.controller.ts`, `apps/api/src/clients/*`, new categories/aliases/entries controllers and services, `apps/web/app/page.tsx` for consuming UI.
- **Depends on:** T10, T11.
- **Requirements:** Reason-grouped queue with source trace and suggestions; Admin edit/accept/discard, alias, category/client creation and bulk resolution; pagination and validation; complete audit coverage.
- **Acceptance:** Every reviewed entry leaves a consistent audit trail and correct totals; non-Admin writes fail; bulk operation handles mixed valid/invalid inputs transactionally as specified.
- **Verify:** `pnpm test:api`; `pnpm build:api`; `pnpm build:web`; browser review flow with synthetic pending entries.

## T13 — Client and category merges

- **Files:** new `apps/api/src/clients/merge*`, category merge code, `apps/api/src/reports/*` only if required, new migration if needed.
- **Depends on:** T12.
- **Requirements:** Repoint entries and aliases, forbid merge chains, preserve canonical IDs and audit every merge. Follow [DECISIONS.md](DECISIONS.md).
- **Acceptance:** Merge preserves report totals and source trace; repeated or chained merge attempts fail safely; no entry points to a merged target after completion.
- **Verify:** `pnpm test:api`; `pnpm build:api`; PostgreSQL integration tests for repointing, rollback and chain prevention.

## T14 — Email deletion and derived-content cleanup

- **Files:** new `apps/api/src/emails/*`, `apps/api/src/storage/*`, summary invalidation code when present, migrations only if required.
- **Depends on:** T07, T12.
- **Requirements:** Delete one email's DB-derived rows and raw object keys with durable cleanup and audit; invalidate summaries and reconcile totals. Do not rely on database cascade alone for object storage.
- **Acceptance:** Requested content is removed, totals change correctly, and an object-store failure is recoverable without silently leaving a false success state.
- **Verify:** `pnpm test:api`; `pnpm build:api`; PostgreSQL deletion integration test and object-store failure fixture.

## T15 — Complete SQL reporting and permissions

- **Files:** `apps/api/src/domain/report-query.ts`, `apps/api/src/reports/*`, new migration for reporting-role grants, `apps/api/test/*`.
- **Depends on:** T10–T14 for final data semantics; core report code already exists.
- **Requirements:** Totals, trends, financial-year/quarter filters, drill-down and cross-filter parity; pending known minutes and missing/unallocated counts separately. SELECT-only role sees reporting views, never raw email/secrets. Use half-open date periods and literal status predicates for partial indexes.
- **Acceptance:** Every displayed total matches its drill-down to the minute; period boundaries and merged/deleted entries are correct; reporting role cannot read base tables or write.
- **Verify:** `pnpm test:api`; `pnpm build:api`; run EXPLAIN/performance fixture and PostgreSQL permission tests.

## T16 — BYOK AI connection management

- **Files:** new `apps/api/src/ai/connections*`, routes/usage services, `apps/api/src/security/*`, `apps/web/app/*` settings UI, migrations for model prices only when usage needs them.
- **Depends on:** T04, T09.
- **Requirements:** Provider key create/test/soft-delete, routing single/per-task, fallback, capabilities, budgets, usage/cost and pause states; audit configuration changes without key payloads.
- **Acceptance:** Deleted key ciphertext is wiped; invalid key or budget stop blocks calls; usage has provider snapshot and extraction-run link; no key appears in logs/API.
- **Verify:** `pnpm test:api`; `pnpm build:api`; `pnpm build:web`; recorded provider/key failure tests.

## T17 — Validated Q&A

- **Files:** new `apps/api/src/qa/*`, `apps/api/src/reports/*`, Q&A frontend surface in `apps/web/app/*`.
- **Depends on:** T15, T16.
- **Requirements:** AI returns only a validated query plan; entity and period resolution, query compilation and final numeric claims come from read-only SQL views. Show applied filters and source entry IDs.
- **Acceptance:** Prompt injection cannot produce free-form SQL; known-answer questions match deterministic SQL; ambiguity asks for clarification instead of guessing.
- **Verify:** `pnpm test:api`; `pnpm build:api`; `pnpm build:web`; run 50 known-answer prompts when the pilot set is available.

## T18 — On-demand summaries and invalidation

- **Files:** new `apps/api/src/summaries/*`, new summary-cache migration if required, summaries UI in `apps/web/app/*`.
- **Depends on:** T13–T16.
- **Requirements:** Generate prose only from confirmed SQL facts and source entry IDs; cache by scope, period and entries hash; invalidate after entry edits, merges and deletion.
- **Acceptance:** Every summary exposes source IDs; stale cache is not served after source data changes; failed AI call does not alter numeric reports.
- **Verify:** `pnpm test:api`; `pnpm build:api`; `pnpm build:web`; integration test edits an entry and checks invalidation.

## T19 — Complete operational frontend

- **Files:** `apps/web/app/*`, any new components/routes, API clients and accessibility tests; no backend changes except identified API contract gaps.
- **Depends on:** T03, T06, T12, T15, T17, T18 for their respective screens.
- **Requirements:** Real account and Gmail connection states, ingestion health, full review trace, detailed client/employee/category reports, drill-down, Q&A and summaries. Keep pending coverage visible and label synthetic mode clearly.
- **Acceptance:** Owner/Admin can finish key workflows in desktop and mobile layouts; loading/error/empty states and keyboard navigation work; displayed numbers agree with API.
- **Verify:** `pnpm build:web`; `pnpm test:api`; browser checks at desktop and mobile widths, plus accessibility checks added by this task.

## T20 — Release and pilot gate

- **Files:** `.github/workflows/*`, `README.md`, `PROGRESS.md`, operational scripts/docs, tests and fixtures, no production secrets.
- **Depends on:** T02–T19 for full PRD completion.
- **Requirements:** OpenAPI completeness; backup/restore and stuck-job recovery; log/response secret scan; 12-month synthetic performance; golden set of about 200 hand-labeled real entries and 50 Q&A answers; pilot metrics including auto-accept and error rate.
- **Acceptance:** All P0 requirements in the PRD have evidence; CI passes on PostgreSQL; restore and worker recovery are demonstrated; unverified external integrations are explicitly listed rather than declared complete.
- **Verify:** `pnpm install --frozen-lockfile`; `pnpm test:api`; `pnpm build:api`; `pnpm build:web`; GitHub Actions run; backup/restore drill; pilot evaluation commands added with the harness.
