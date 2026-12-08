# Project todos

**Verification decision (8 December 2026):** The previous implementation session was code-only at the owner's request. It wrote no tests and ran no build, migration or browser checks. Unchecked items below are not complete.

**Status audit (8 December 2026):** T01–T03 are done. T04–T07 have uncommitted, untested code marked _(partial)_ below. Step 1 (same day) fixed the `worker.ts` build error and the formatting and applied migration 0004 to `timesight_test`: build, lint, format, the 48 existing tests and `build:web` all pass. The new code still has no tests. T08–T20 have not started. The details and the ordered next steps are in `PROGRESS.md`.

Each item is complete only when code, tests and documentation agree. See
`PROGRESS.md` for current evidence and `docs/IMPLEMENTATION_TASKS.md` for
independent session briefs. A usable frontend slice began before all backend
gates at the owner's request; the full PRD remains open.

## 0. Repository and foundations

- [x] Create local Git repository and copy the PRD.
- [x] Record engineering decisions and a complete work breakdown.
- [x] Create GitHub repository, connect remote and push planning commit (public by user choice).
- [x] Scaffold pnpm workspace, NestJS API and Next.js placeholder.
- [x] Configure strict TypeScript, lint, formatting, Jest and CI (T02 local gates passed; remote run recorded in PROGRESS.md).
- [x] Add environment examples, configuration validation and local PostgreSQL.
- [x] Convert planning DDL into versioned migrations; run on PostgreSQL.
- [x] Seed synthetic employees, clients, categories and sample messages.

## 1. Identity, secrets and settings

- [x] Google sign-in code with pre-approved email and immutable Google subject binding; callback and database tests passed (live credentials still needed).
- [x] Owner/Admin role membership and route authorization tests, including dual membership.
- [x] Firm timezone, financial year, threshold and settings audit tests.
- [ ] Encryption envelope with key IDs, KMS adapter and secret redaction tests. _(partial: AES-256-GCM envelope with environment keys and a `rotate()` helper; no KMS adapter, no row-rotation job, PAN/GSTIN not encrypted, no tests)_
- [ ] Separate Gmail OAuth grant; connect/disconnect/reconnect states. _(partial: connect, callback, disconnect and status exist with an encrypted token; reconnect rescans instead of resuming from last sync; connect is not audited; no tests)_

## 2. Gmail ingestion and durable jobs

- [ ] Poll scheduler, incremental history cursor and expired-cursor recovery. _(partial: code written and compiles; untested)_
- [ ] Verify active sender before storing body or attachments. _(partial: checks the metadata sender before fetching the raw message; untested)_
- [ ] Store raw messages/attachments and message metadata securely. _(partial: raw MIME is stored encrypted on the local filesystem; attachments are not split out or saved, the checksum is not persisted, no adapter interface)_
- [ ] Idempotent Gmail ID constraint and job deduplication/retry/sweeper. _(partial: migration 0004 applied to `timesight_test` only; jobs that end `failed` are never re-queued, so those messages are lost)_
- [ ] Email state machine and ingestion health endpoints/alerts. _(not started: queued emails are never processed; no health endpoints)_
- [ ] Tests for duplicate delivery, removed sender, revoked token and bad file.

## 3. Extraction and normalization

- [ ] Parse .xlsx, .xls and .csv with multi-sheet/layout mapping cache.
- [ ] Extract text lines via versioned AI gateway and strict DTO schema.
- [x] Deterministic hours parser; reject missing or invalid hours.
- [x] Date resolver including accepted sent-date fallback in firm timezone.
- [ ] Employee from verified sender only; validate per-line/day/future limits.
- [ ] Client seed/import, aliases, exact/fuzzy match and ambiguity handling.
- [ ] Category defaults, admin edits, learned examples and classification.
- [ ] Record run/provider/model/prompt, field confidence and review reasons.
- [ ] Transactional pending reprocessing with confirmed-entry guard.
- [ ] Unit and fixture tests for each format, rule and replay path.

## 4. Review, corrections and privacy

- [ ] Review queue grouped by reason with source trace and suggestions.
- [ ] Admin accept/edit/discard/create-client/alias and bulk resolution.
- [ ] Manual supersession of correction emails to protect totals.
- [ ] Client and category merges with repointing, no chains and audit.
- [ ] Append-only entry/config/AI-key audit without secret payloads.
- [ ] Delete one email and all derived content/object keys, with durable cleanup.
- [ ] Authorization, transaction and deletion integration tests.

## 5. Reports and AI insights backend

- [ ] SQL-only totals, trends and drill-down with shared filter compiler.
- [ ] Pending known hours plus missing/unallocated counts beside totals.
- [ ] Financial period resolver and cross-filter parity tests.
- [ ] SELECT-only reporting role/views and permission tests.
- [ ] BYOK AI connections, routing, capability gate, usage and pause handling.
- [ ] Validated Q&A plan; no free-form SQL; deterministic numeric answer.
- [ ] On-demand summaries with source entry IDs and invalidation strategy.
- [ ] Performance check at 12 months' synthetic scale.

## 6. Backend release gate

- [ ] All Jest unit/integration tests pass in CI on PostgreSQL.
- [ ] OpenAPI complete; errors, pagination and auth documented.
- [ ] Backup/restore and stuck-job recovery tested.
- [ ] Secrets/content absent from logs and responses.
- [ ] Golden-set harness ready for real samples and pilot metrics.
- [ ] Backend acceptance review against every P0 requirement.

## 7. Frontend

- [x] Usable synthetic demo: sign-in, sample ingestion, overview, grouped hours,
      review confirm/discard, client creation, and settings.
- [ ] Verify real owner/admin Google sign-in with credentials.
- [ ] Live ingestion health and source trace in review queue.
- [ ] Detailed client, employee and category dashboards.
- [ ] Drill-down, pending coverage, Q&A and summaries.
- [ ] End-to-end accessibility and performance tests.
