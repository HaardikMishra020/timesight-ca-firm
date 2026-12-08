# Engineering plan

## Source and scope

Source: `prd-timesight.pdf` (PRD v1.1 draft for engineering review). This plan
records implementation choices; the PRD's suggested stack is adjustable.

V1 serves one firm, about 25 employees, 500 clients and 100,000 entries a year.
Employees email timesheets to the owner's Gmail account. Owner and Admin use the
application; employees do not log in. Billing, ROI, historical backfill, OCR and
multi-firm SaaS are outside v1.

## Product rule settled with the owner

When content has no work date, resolve it to the email sent date in the configured
firm timezone (default Asia/Kolkata). Record that it was inferred. This date rule
does not lower an otherwise valid entry below the auto-confirmation threshold.
Other low-confidence or invalid fields still require review. The target of 80%
auto-acceptance by week six is a pilot metric, not a reason to silently accept
incorrect entries.

## Architecture decision ADR-001

**Decision:** A modular NestJS backend and worker, PostgreSQL, object storage,
and a Next.js frontend. Start with a PostgreSQL-backed durable job queue. Run API
and worker as separate processes from one codebase. Use a provider-agnostic AI
gateway. Modules own their contracts and cannot import each other's persistence
internals.

**Alternatives:** Microservices would add deployments and distributed consistency
at this scale. BullMQ/Redis is mature but adds an infrastructure component.
Revisit a separate worker service or Redis when measured throughput, isolation or
team ownership warrants it.

**Consequences:** One relational transaction can resolve reviews, merges and
entry supersession. The worker has an independent lifecycle but shares versioned
domain code with the API. PostgreSQL queue contention and dashboard latency must
be measured in the pilot.

## Modules and data flow

1. **Identity/settings:** Google sign-in, allow-listed users, independent Owner and
   Admin roles; firm timezone, financial year and confidence settings.
2. **Gmail:** Separate read-only OAuth grant; poll every ten minutes. Discover
   candidate messages, verify the actual sender against active employees before
   storing body/attachments, then persist the Gmail ID and raw object key.
   Incremental history sync has an idempotent rescan path after cursor expiry.
3. **Pipeline:** Durable job; classify timesheet; parse .xlsx/.xls/.csv or email
   text; validate and normalize minutes/dates; resolve client and category;
   create confirmed or review entries. Every run is versioned and replayable.
4. **Review:** Admin resolves multiple reasons, corrects fields, creates aliases,
   merges clients/categories, discards or supersedes entries. Changes and system
   actions are audited. Confirmed entries are never silently rewritten by a new
   model run.
5. **Reporting:** Parameterized SQL for totals, trends and drill-down. Pending
   minutes are shown separately; entries without valid minutes or resolved client
   are counted as incomplete/unallocated rather than reported as zero.
6. **AI gateway:** BYOK connections; KMS envelope encryption; per-task routing;
   capability checks; prompts and model versions; usage, cost, retries and pause
   state. AI returns structured extraction or a query plan, never executable SQL.
7. **Q&A/summaries:** Resolve entities and periods in code, compile a validated
   read-only plan against reporting views, render numeric claims from SQL, and use
   AI for prose. Show filters and source entry IDs.

## Data design

`schema-proposal.sql` is the planning schema, now executed successfully on
PostgreSQL 16 with pgvector. Core relationships are
Gmail connection -> email -> attachment/extraction run -> time entry -> review/audit.
Clients own aliases; categories and learning examples aid normalization. A run-local
source reference identifies attachment/sheet/row or a text span with an occurrence
number. Reprocessing supersedes pending rows transactionally and leaves
admin-confirmed rows intact. Source emails and derived data have an explicit
deletion workflow including object storage.

The initial DDL is `apps/api/migrations/0001_initial.sql`, applied by an
advisory-locking migration runner. Parameterized SQL repositories are used for
reporting and transactional workflows. Drizzle remains an option for later
CRUD-heavy modules; it is not necessary for the first backend slice. The schema
validator has one known false positive on the dimensions column of a composite
FK; a single-column dimensions index has no expected query path.
Migration `0002_case_insensitive_emails.sql` enforces the email allow-list key
case-insensitively without rewriting the already-applied initial migration.

## Backend API contracts

- `GET /health/live`, `GET /health/ready`
- `GET/POST /auth/google/*`, `GET/POST /gmail/connection`, `POST /gmail/sync`
- `GET/POST/PATCH /employees`, `/clients`, `/client-aliases`, `/categories`
- `GET /emails`, `GET /emails/:id`, `DELETE /emails/:id`
- `GET /entries`, `PATCH /entries/:id`, `POST /entries/:id/supersede`
- `GET /reviews`, `POST /reviews/:id/resolve`, `POST /reviews/bulk-resolve`
- `GET /reports/overview`, `/reports/clients`, `/reports/employees`,
  `/reports/categories`, `/reports/entries`
- `POST /qa/ask`, `POST /summaries`
- `GET/POST/PATCH/DELETE /ai/connections`, `GET/PUT /ai/routes`,
  `GET /ai/usage`

All writes use DTO validation, role authorization and audit events. OpenAPI is
generated from the API. Dates use half-open intervals in the firm timezone.

## Verification gates

- Unit tests: minute parsing, date resolution including financial quarters,
  sender allow-list, client/category matching, confidence and review decisions,
  query-plan validation and compilation.
- PostgreSQL integration tests: migrations, idempotent sync, transaction replay,
  merges, delete workflow and read-only reporting permissions.
- Adapter tests: recorded Gmail and AI provider responses; no secrets or email
  bodies in logs. Live credential tests run only when credentials are supplied.
- Evaluation: synthetic fixtures now; about 200 hand-labeled real entries and
  50 known-answer Q&A prompts during the pilot. Confirmed SQL totals must match
  the drill-down to the minute.

## Delivery order

1. Repository, CI, migration toolchain, synthetic dataset and API skeleton.
2. Database, auth/settings and Gmail sync.
3. Extraction, normalization, review and audit.
4. Reporting, Q&A and summary backend.
5. Reliability/security, PostgreSQL integration suite and pilot evaluation.
6. A usable synthetic frontend slice was started early at the owner's request
   within the shared time window. Complete live frontend screens as their backend
   contracts become available. See `../PROGRESS.md` and `IMPLEMENTATION_TASKS.md`
   for the current state and independent session briefs.

## External inputs and risks

- Google Cloud project, Gmail OAuth consent/client and Workspace admin approval
  are required for live synchronization.
- Client-approved AI provider, API key, terms and data handling are required for
  live AI calls. Until then, deterministic and recorded-response adapters test
  the pipeline.
- Real timesheet samples are required to validate extraction accuracy and tune
  the confidence threshold; they are not required to write the initial backend.
- Hosting account and KMS/object-storage choices must be set before deployment.

