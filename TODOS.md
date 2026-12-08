# Project todos

**Status (8 December 2026):** T01–T20 are built, with 252 tests passing; T19/T20 are not committed yet. T05–T20 are verified only with recorded Gmail and AI responses, synthetic fixtures and the local object store; live Google, KMS, a real AI provider, deployment storage and real timesheet samples are still needed. Evidence is in `PROGRESS.md`.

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
- [x] Encryption envelope with key IDs, KMS adapter seam, rotation, PAN/GSTIN encryption and redaction tests. _(A cloud KMS provider is pending the hosting choice; AI-key wiping is part of T16.)_
- [x] Separate Gmail OAuth grant; connect/disconnect/reconnect states with audit; reconnect resumes the cursor. _(Recorded responses only; live OAuth not yet tried.)_

## 2. Gmail ingestion and durable jobs

- [x] Poll scheduler, incremental history cursor and expired-cursor recovery. _(The worker process has not been run live.)_
- [x] Verify active sender before storing body or attachments. _(Uses the `From` header only; add a DKIM/SPF `Authentication-Results` check before trusting live mail.)_
- [x] Store raw messages/attachments and message metadata securely. _(Raw MIME and spreadsheet attachments are encrypted, with checksum and size saved, behind the `ObjectStore` adapter; no deployment store yet.)_
- [x] Idempotent Gmail ID constraint and job deduplication/retry/sweeper; failed jobs re-queued on reconnect.
- [x] Email state machine and ingestion health endpoints/alerts. _(T19 adds the Mailbox tab and an in-app banner for reconnect, stuck and failed work; no email alerts or external monitoring yet.)_
- [x] Tests for duplicate delivery, removed sender, revoked token and bad file (oversized or unsupported content).

## 3. Extraction and normalization

- [x] Parse .xlsx, .xls and .csv with multi-sheet/layout mapping cache. _(SheetJS 0.20.3; Admin layout approval added in T12; real samples still to check.)_
- [x] Extract text lines via versioned AI gateway and strict DTO schema. _(Recorded provider only; no vendor adapter until the firm approves a provider.)_
- [x] Deterministic hours parser; reject missing or invalid hours.
- [x] Date resolver including accepted sent-date fallback in firm timezone.
- [x] Employee from verified sender only; validate per-line/day/future limits. _(Boundary tests added; the `From`-header spoofing check is still open.)_
- [x] Client seed/import, aliases, exact/fuzzy match and ambiguity handling. _(Trigram matching; embedding match not built.)_
- [x] Category defaults, admin edits, learned examples and classification. _(AI category classification is used on the prose path only.)_
- [x] Record run/provider/model/prompt, field confidence and review reasons.
- [x] Transactional pending reprocessing with confirmed-entry guard. _(Auto-confirmed rows are also kept.)_
- [x] Unit and fixture tests for each format, rule and replay path.

## 4. Review, corrections and privacy

- [x] Review queue grouped by reason with source trace and suggestions.
- [x] Admin accept/edit/discard/create-client/alias and bulk resolution. _(Client creation still returns 500 instead of 400/409 on a duplicate.)_
- [x] Manual supersession of correction emails to protect totals. _(Subject hint is advisory only.)_
- [x] Client and category merges with repointing, no chains and audit. _(No unmerge.)_
- [ ] Append-only entry/config/AI-key audit without secret payloads.
- [x] Delete one email and all derived content/object keys, with durable cleanup. _(Learned aliases from its entries are kept.)_
- [ ] Authorization, transaction and deletion integration tests. _(Partial: service-level Admin checks, rollback and deletion are covered; HTTP-level guard tests are not.)_

## 5. Reports and AI insights backend

- [x] SQL-only totals, trends and drill-down with shared filter compiler. _(T15: overview, breakdown, trend, entries with source, CSV and missing days.)_
- [x] Pending known hours plus missing/unallocated counts beside totals.
- [x] Financial period resolver and cross-filter parity tests.
- [x] SELECT-only reporting role/views and permission tests. _(The migration needs CREATEROLE where it runs.)_
- [x] BYOK AI connections, routing, capability gate, usage and pause handling. _(T16, with a recorded provider; no vendor adapter until the firm picks a provider.)_
- [x] Validated Q&A plan; no free-form SQL; deterministic numeric answer. _(T17; known-answer tests on synthetic data, the 50-question pilot set is still needed.)_
- [x] On-demand summaries with source entry IDs and invalidation strategy. _(T18: entries-hash cache plus statement-level triggers.)_
- [x] Performance check at 12 months' synthetic scale. _(60k rows, under 2 s locally; not measured on deployment hardware.)_

## 6. Backend release gate

- [ ] All Jest unit/integration tests pass in CI on PostgreSQL. _(252/252 locally; the updated `ci.yml` has not run because nothing is pushed.)_
- [x] OpenAPI complete; errors, pagination and auth documented. _(Release-gate test: all 76 operations tagged and summarised.)_
- [x] Backup/restore and stuck-job recovery tested. _(`db:backup`/`db:restore` drill on the demo database and in CI; sweep and lease tests.)_
- [x] Secrets/content absent from logs and responses. _(Release-gate test against the built server, plus `pnpm secret-scan` for the repository.)_
- [x] Golden-set harness ready for real samples and pilot metrics. _(`pilot:eval`, `pilot:metrics`; the firm's labels are still needed.)_
- [x] Backend acceptance review against every P0 requirement. _(`docs/RELEASE_CHECKLIST.md`; open P0s: vendor AI adapters, embeddings, KMS, hosting.)_

## 7. Frontend

- [x] Usable synthetic demo: sign-in, sample ingestion, overview, grouped hours,
      review confirm/discard, client creation, and settings.
- [ ] Verify real owner/admin Google sign-in with credentials.
- [x] Live ingestion health and source trace in review queue. _(T19: Mailbox tab, banner, and a trace on every review card and entry.)_
- [x] Detailed client, employee and category dashboards. _(T19 Reports tab.)_
- [x] Drill-down, pending coverage, Q&A and summaries. _(T15 Overview; T17 Ask tab; T18 summary panel; T19 Reports.)_
- [x] Admin AI provider settings and a paused/budget banner. _(T16.)_
- [x] Admin employee list (PRD F-3). _(T19: API and Settings › Employees.)_
- [ ] End-to-end accessibility and performance tests. _(Partial: jsx-a11y rules in lint, manual keyboard and 375 px checks; no automated browser tests or deployed performance run.)_
