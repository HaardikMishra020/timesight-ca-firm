# Progress and restart point

## 8 December 2026: T19 operational frontend and T20 release gate

T19 and T20 are built and checked locally. The work is not committed or pushed, so the GitHub Actions run has not happened. Everything is still verified only with synthetic fixtures and recorded Gmail and AI responses. `docs/RELEASE_CHECKLIST.md` maps every P0 requirement to its evidence and lists what is unverified.

**Checks run on the working tree:**

- `pnpm test:api` with `TEST_DATABASE_URL`: 252/252 pass in 34 suites (was 243 in 30). The run left the test database empty.
- `pnpm build:api`, `pnpm build:web`, `pnpm lint` (now with the full jsx-a11y recommended rules), `pnpm format:check` and `pnpm secret-scan` pass.
- **Restore drill:** the demo database was backed up through the Docker container and restored into a new `timesight_restore_drill`. It matched the manifest (8 entries, 765 confirmed minutes, 11 migrations) and the reporting role could read it. Restoring a second time over it also passed. An archive with one flipped byte was refused before anything was written. The drill database was then dropped.
- **Browser check on the demo stack, desktop and 375 px mobile:**
  - The amber "Synthetic data" label shows, along with the signed-in email and role.
  - **Reports:** per-client totals (150 + 300 + 315 min) and per-employee totals (195 + 150 + 420 min) both add to the Overview's 765. Search, selection, trend, entries and trace work.
  - **Mailbox:** shows connection, health and recent emails. Reprocess on a synthetic email gives a readable message.
  - **Settings:** shows the employee list.
  - No tab overflows at 375 px, and Sign out is now reachable on mobile.
  - Keyboard: Tab and Enter move through the navigation with a visible focus ring, and `aria-current` follows.

**T19: operational frontend** (`apps/web/app/*`):

- **Reports tab:** a client, employee or category view (PRD D-2 to D-4).
  - A searchable list with hours, entries and pending hours for everyone.
  - A detail view: headline, change on the previous period, trend, split by the other two dimensions, and entries with source links and CSV.
  - Missing days for an employee, and a summary.
  - The period follows the Overview.
- **Mailbox tab (Admin):**
  - The Gmail connection with connect, reconnect, disconnect and sync.
  - Job counts and a stuck warning, failure reasons, and email states.
  - Recent emails filtered by status, with trace and reprocess. Deletions still owed to storage.
  - An ingestion banner on every Admin screen when Google needs reconnecting or work failed (F-6), plus a status line on the Overview (D-1).
- **Trace:** loads only when opened, on Overview entries, Reports entries, Mailbox emails and every review card.
  - Shows the email state, extraction runs with provider, model and parser/prompt versions, attachments, corrections and entry counts.
  - Shows the entry's audit history (who, when, what changed). No email text.
- **Employees (PRD F-3, a missing P0):** `GET/POST /employees` and `PATCH /employees/:id`, Admin-only and audited, plus Settings › Employees.
  - Addresses are unique in any case.
  - Deactivating someone stops new mail at the next sync and keeps their entries.
- **Workspace mode:** `/auth/me` now returns the email and `mode` (`synthetic` only with `DEMO_MODE=true` outside production).
  - The sidebar shows the real user and roles.
  - The topbar says "Synthetic data" (amber) or "Live data".
  - The sample-timesheet form shows only in synthetic mode.
- **Accessibility:**
  - `eslint-plugin-jsx-a11y` recommended rules run as errors in `pnpm lint` and CI.
  - Focus is visible everywhere, segment buttons use `aria-pressed`, and wide tables scroll inside their card on mobile.
  - Sign out is in the mobile topbar.

**T20: release and pilot gate:**

- **`test/release-gate.int.spec.ts`** builds the API and runs the real server as a child process (Jest cannot load `@fastify/cookie`'s ESM parser in-process).
  - Every route must be in `/openapi-json` with a tag and summary, and the operation count must equal the route decorators (76).
  - It seeds a Gmail token, an AI key, PAN/GSTIN and email subject and body, sets tax IDs through HTTP, and calls 18 read endpoints plus a failing write.
  - None of those values may appear in responses, server stdout or stderr, or audit JSON.
  - It found 9 undocumented auth and Gmail-connection routes, now documented.
- **`scripts/secret-scan.mjs` (`pnpm secret-scan`):** tracked or staged files are checked for keys, tokens, URLs with passwords, `.env` files and PAN/GSTIN shapes. It reports the rule only, never the value, and runs first in CI.
- **Backup and restore:** `pnpm db:backup` and `pnpm db:restore` (`apps/api/scripts/db-*.cjs`).
  - Each backup writes a custom-format dump and a manifest: counts, migrations, confirmed minutes, entry checksum and SHA-256.
  - A restore checks the archive checksum, needs `--confirm <db>`, refuses the source database by default, recreates the reporting role, restores in one transaction, then verifies against the manifest.
  - `--docker <container>` works without local client tools.
- **Pilot:** `pnpm pilot:metrics` and `pnpm pilot:eval` (`src/pilot/*`, `src/pilot-cli.ts`).
  - Metrics cover auto-accept, review, observed error (auto-confirmed lines an Admin later edited) and review reasons per sent-date window.
  - The golden-set evaluation gives per-field accuracy with merged records resolved, missing lines, and auto-confirmed wrong lines.
  - Questions run through validated Q&A; those without a plan skip when no AI is configured.
- **CI** (`.github/workflows/ci.yml`, renamed from `backend-ci.yml`): adds the secret scan, a seeded backup and restore drill on the runner's PostgreSQL client tools, and the pilot metrics command.
- **Docs:** `docs/OPERATIONS.md` (backups including object store and keys, recovery, stuck work, secret scan, pilot commands and label format) and `docs/RELEASE_CHECKLIST.md`.

**Tests added:** `release-gate.int.spec.ts` (2), `pilot.int.spec.ts` (3), `employees.int.spec.ts` (2), `describe-user.spec.ts` (2).

**Still open for v1** (details in `docs/RELEASE_CHECKLIST.md`):

- **P0 not built:** AI vendor adapters (B-1), embedding similarity (F-33, B-9), a KMS provider, deployment and hosting.
- **Unverified:** live Google sign-in and Gmail, sender authentication beyond `From`, real samples and the golden set, and the GitHub Actions run (including whether the runner's `pg_dump` matches PostgreSQL 16).
- **P1 not built:** weekly digest (A-3), anomaly flags (A-4) and follow-up questions (A-5).

## 8 December 2026: T17 validated Q&A and T18 summaries

T17 and T18 are built and tested against synthetic fixtures and a recorded AI provider only. Committed in 67a790a. No vendor AI adapter exists, so no real model has planned a question or written a summary.

**Checks run on the working tree:**

- `pnpm test:api` with `TEST_DATABASE_URL`: 243/243 pass in 30 suites (was 224 in 28). The run left the test database empty.
- `pnpm build:api`, `pnpm build:web`, `pnpm lint` and `pnpm format:check` pass.
- Migration 0011 is applied to `timesight_test` and `timesight_demo`.
- Browser check on the local demo stack:
  - The Ask tab and the Overview summary panel render. With no AI connection, both say so clearly and the figures are unaffected.
  - Sending a ready-made plan to `POST /qa/ask` (no AI needed) answered "Riya Shah 3.5 h; Aman Patel 1.5 h" for Mehta Traders this month, matching the dashboard's 300 minutes. "Sharma" asked "Did you mean Sharma & Sons?".

**T17: validated Q&A** (`src/qa/*`, `POST /qa/ask`):

- **Plan only:** the model returns only a strict JSON plan:
  - Metric: total hours, entry count, distinct clients or distinct employees.
  - Group: client, employee, category, week or month.
  - Entity names as written, a status, and a period (preset, month, financial quarter, financial year or explicit dates).
  - Unknown keys and values fail validation. There is no field for SQL.
- **Code does the rest:**
  - Periods are computed in code from the firm's timezone and financial year. A month or quarter without a year means its latest occurrence that has started; no period means this financial year, which the answer states.
  - Names are resolved against the master tables. Clients use the ingestion matcher, except that a fuzzy match is accepted only when no other client is close. Employees match by exact name, then a whole word, then similarity. Categories match by name, part of a name, example phrase, then similarity.
  - Anything unclear returns `clarify` with options. The client resends the returned plan with its choice, so the AI is not asked again.
- **SQL:** `compileQaQuery` builds parameterized SQL from allow-listed fragments over `reporting_entries`, run as the read-only reporting role.
- **Response:** the value or rows, the filters in words ("client = X, period = 1 Oct 2026 to 31 Dec 2026, confirmed entries only"), pending hours, and up to 200 source entry IDs.
- **Answer wording:** a deterministic template answer is always built. The model may reword it, but its text is used only if every number in it appears in the result.
- **Edge cases:** an empty period says "There is no data for …" (and mentions pending entries). Unsupported questions (profit, fees …) say what can be answered.
- **Log:** every question is logged in `qa_log` with its plan, query hash, status and answer.
- New routable AI tasks: `qa_planning`, `qa_answer` and `summary`.

**T18: on-demand summaries** (`src/summaries/*`, migration 0011):

- **Endpoints:** `GET /summaries` returns the cached summary only if it is still current. `POST /summaries` writes one. Scope is the firm, a client, an employee or a category, with a period.
- **Facts the model sees:** confirmed entries only, read through the reporting role. These are the totals, breakdowns, and up to 60 entries with references E1….
- **Output check:**
  - The model returns 3 to 6 sentences, and each must cite entries.
  - Unknown references or any number not in the facts reject the output; nothing is cached or shown.
  - Totals shown beside a summary come from SQL.
- **Cache:** one row per scope, period and prompt version, holding the entries hash and the cited entry IDs.
  - Statement-level triggers on `time_entries` delete affected summaries. That covers the firm scope, the entry's client, employee and category before and after the change, and any summary that cites the entry. So it covers edits, review decisions, merges, reprocessing and email deletion.
  - Reads also check the hash, so a stale row is never served.
  - A failed AI call changes nothing in reports.

**Web:**

- A new Ask tab: question box, examples, the answer with filters applied, pending hours, a supporting table, clarification buttons and source entry IDs.
- The Overview has a summary panel for the firm, or the one client, employee or category filtered on.

**Tests:**

- `src/qa/plan.spec.ts` (11): plan validation and injection, period resolution, SQL allow-listing, number check, answer text.
- `test/qa-summaries.int.spec.ts` (8):
  - Ten known-answer questions plus a grouped one, matched against SQL computed directly from `time_entries`.
  - Filters, pending hours and AI-answer fallback; clarification and choices.
  - Unsupported, unknown and empty cases; injection; summary citations and cache.
  - Invalidation on edit, merge and deletion; rejected and failed AI output.

**Fixed on the way:**

- Month labels now read "Dec 2026" instead of "2026-12".
- The 60k-row performance test now has a 60 s limit. Loading the rows alone takes about 3.4 s locally (with or without the new triggers); the 2 s report budget is still asserted.

**Still open:**

- No vendor adapter; real plans and summaries need the firm's choice of provider.
- The 50-question pilot evaluation needs real data.
- Follow-up questions (A-5), weekly digest (A-3) and anomaly flags (A-4) are not built.

## 8 December 2026: T15 reporting backend and dashboard, T16 BYOK AI settings

T15 and T16 are built and tested against synthetic fixtures and a recorded AI provider only. Committed in 29a13a3. No vendor AI adapter exists, so no real provider has been called.

**Checks run on the working tree:**

- `pnpm test:api` with `TEST_DATABASE_URL`: 224/224 pass in 28 suites (was 201 in 25). The run left the test database empty.
- `pnpm build:api`, `pnpm build:web`, `pnpm lint` and `pnpm format:check` pass.
- Migration 0010 is applied to `timesight_test` and `timesight_demo`.
- Browser check on the local demo stack:
  - Overview showed 12.8 confirmed hours this month, the trend, distribution, entries with source links and missing days. "This financial year" resolved to FY 2026-27 (2026-04-01 to 2027-04-01).
  - CSV export downloaded the same confirmed entries.
  - Settings → AI providers: adding a key failed cleanly with "Server encryption keys are not configured" because the demo `.env` has no encryption key (nothing was stored). A keyless self-hosted connection saved and its test failed with "No adapter is installed for this provider yet". It was then deleted.

**Bugs fixed on the way:**

- Missing days counted days later in the period that have not happened yet (78 instead of 18 for December). The day series now stops at today in the firm timezone.
- Saving an AI key with no encryption key configured returned 500. It now returns 503 `ENCRYPTION_NOT_CONFIGURED`.

**T15: reporting** (`src/domain/periods.ts`, `src/domain/report-query.ts`, `src/reports/reporting.ts`, migration 0010):

- **Reporting role:** views `reporting_entries` (confirmed and needs-review entries with names and source email) and `reporting_employees`. Role `timesight_reporting` (NOLOGIN) can SELECT only the four reporting views. Every report query runs in `BEGIN READ ONLY` + `SET LOCAL ROLE timesight_reporting`, so report SQL cannot read base tables or write. Creating the role needs CREATEROLE wherever the migration runs.
- **Periods:** this/last week (Monday start), this/last month, this/previous quarter, this/previous financial year, or a custom range of at most 3 years. Presets resolve on the firm's calendar date in its timezone and financial-year start month. The comparison period is the same length, immediately before.
- **Endpoints** (each takes `period` or `from`/`toExclusive`, plus client, employee and category filters; merged IDs resolve to the survivor):
  - `GET /reports/overview`: confirmed and pending minutes and entries, pending entries missing minutes, previous-period figures, and unallocated pending entries over all time.
  - `GET /reports/breakdown?groupBy=`: confirmed and pending per client, employee or category, with the unallocated group.
  - `GET /reports/trend?bucket=day|week|month`: empty buckets are zero.
  - `GET /reports/entries`: keyset-paged drill-down (status confirmed, pending or all), each with its source email, plus totals for the same filter so the list adds up to the figure.
  - `GET /reports/entries.csv`: CSV export. Cells starting with `= + - @` are prefixed with an apostrophe.
  - `GET /reports/missing-days`: working days (Monday to Saturday) up to today on which an active employee has no entry.
  - `GET /reports/period` resolves a preset; `GET /reports/hours` is kept and now reads through the role.
- All arithmetic is parameterized SQL; nothing comes from AI.
- **Web:** the Overview has a period selector, a pending badge, comparison with the previous period, a trend chart, distribution rows that apply a cross-filter when clicked, an entries table with a Gmail link per entry, Load more, CSV export, and a missing-days list.

**T16: BYOK AI settings** (`src/ai/connections.ts`, `src/ai/ai.controller.ts`, `src/ai/pause.ts`, migration 0010):

- Admin-only `/ai` routes: providers, connections (create, update, test, delete), settings (routing mode and budget), per-task routes with fallback, the model price table, usage by task/provider/model, status and resume.
- **Keys:** envelope-encrypted under a purpose bound to the connection ID and shown back only as the last four characters. Never in logs, audit JSON or usage rows; the tests check this. Delete is soft: the ciphertext and last four are wiped, usage history stays, and delete is refused while the connection is routed.
- **Test connection:** one minimal structured call. Passing requires `{ok:true}` and the `structured_output` capability. The call is logged in usage as `connection_test`. Only connections whose last test passed can be routed. Base URLs must be https (http only for localhost) with no credentials, query or fragment.
- **Cost:** when a provider reports no cost, the price table estimates it from tokens. Status reports day and month spend against the limits, with an alert of none, near (80%) or exceeded.
- **Pause (PRD B-8), a behavior change:** an AI outage or rejected key no longer fails emails.
  - A rejected key marks the connection invalid and pauses AI indefinitely.
  - Rate limits, timeouts and outages pause it for 15 minutes.
  - A hard-stopped budget holds work.
  - Held emails stay `queued` with `ai_paused` or `ai_budget_exceeded`, and their attempt is given back.
  - Saving a key that passes its test, or an Admin resume, releases them. Resume is refused while no routed connection works.
- **Web:** Admins see a banner on every page while AI is paused, over budget or a routed key is broken. Settings has an AI providers section: connections, an add form, routing and budget, per-task routes, prices, and usage this month.

**Tests:** `src/domain/periods.spec.ts` (6), `src/domain/report-query.spec.ts` (+2), `test/reports.int.spec.ts` (8, including role permissions and a 60k-row check under 2 s), `test/ai-connections.int.spec.ts` (7), and `test/ai-matching.int.spec.ts`, whose outage test was rewritten for the hold-and-resume behavior.

**Still open:**

- No vendor adapter; adding one needs the firm's choice of provider.
- The demo `.env` has no encryption key, so keys cannot be saved there until one is added.
- Q&A, summaries and the AI insights screen are not built.
- The performance check ran on synthetic data on this machine only.

## 8 December 2026: T13 merges and T14 email deletion

T13 and T14 are built and tested against synthetic fixtures and the local object store only. Committed in 821e3a0.

**Checks run on the working tree:**

- `pnpm test:api` with `TEST_DATABASE_URL`: 201/201 pass in 25 suites (was 189 in 24). The run left the test database empty.
- `pnpm build:api`, `pnpm build:web`, `pnpm lint` and `pnpm format:check` pass.
- Migration 0009 is applied to `timesight_test` and `timesight_demo`.
- Browser check on the local demo stack:
  - Settings → Merge duplicates previewed "1 entries and 1 aliases will move", then merged "New Demo Client" into "Sharma & Sons".
  - "Delete email" on a review card removed a synthetic sample email, and the queue emptied.
  - The demo database keeps both changes.

**Bug fixed on the way:** the API's CORS setup allowed only GET, HEAD and POST (the Fastify plugin default), so browsers blocked PUT, PATCH and DELETE. That included the existing settings save. `src/main.ts` now allows PUT, PATCH and DELETE as well.

**T13: client and category merges** (`src/clients/merge.ts`, migration 0009):

- `POST /reference/clients/:id/merge` and `POST /categories/:id/merge` take `{targetId, dryRun?}`. Admin only.
- One transaction:
  - Every entry of any status moves to the target, with its version bumped and an entry audit row (`client_merge` or `category_merge`).
  - Client aliases move, and the duplicate's name becomes a target alias.
  - For categories, learning examples move and example phrases are combined.
  - The duplicate stays as an inactive record pointing at the target, so old IDs still resolve.
  - Records merged into the duplicate earlier now point straight at the target, so chains never form.
  - Entity audit rows `merge` and `merge_in` record IDs and counts only.
- `dryRun` runs the merge, reports the counts and rolls back.
- Errors: `SOURCE_MERGED`, `TARGET_MERGED`, `TARGET_INACTIVE`, `SAME_RECORD` and `NOT_FOUND`.
- **Database guards:**
  - Triggers refuse any new entry, alias or learning example that points at a merged client or category. They take a share lock, so an assignment racing a merge either waits and is repointed, or fails with 409 `CLIENT_MERGED`.
  - A deferred constraint trigger refuses merge chains, and a CHECK refuses self-merges.
- Review-queue candidates stored before a merge now show the surviving record, once.
- Report totals do not change: the moved minutes now count under the target.

**T14: email deletion** (`src/emails/delete-email.ts`, `src/storage/object-cleanup.ts`, migration 0009):

- `DELETE /emails/:id` (Admin) removes in one transaction:
  - The email and its entries, review reasons, runs, attachments, entry history, learning examples and correction links.
  - Its raw MIME and attachment object keys are queued in `object_deletions` in that same transaction.
- After COMMIT the objects are deleted at once.
  - If the store fails, the response says `cleanup: "pending"` with counts, never a plain success.
  - The worker retries with backoff (1 minute doubling to 6 hours, no give-up).
  - `GET /emails/cleanup` shows what is still owed and the error codes.
- **Totals:**
  - Report totals drop by exactly the deleted confirmed minutes, because reports read live rows. There is no summary cache yet, so nothing else needs invalidating.
  - If the deleted email corrected others, their superseded confirmed entries count again (audited `correction_restore`). Those emails are re-queued to rebuild their pending lines.
- A `deleted_gmail_messages` tombstone (Gmail ID only) stops a rescan from importing the message again.
- An email a worker is extracting right now (active lease) is refused with `EMAIL_BUSY`.
- The audit row holds status, counts and minutes only: no subject, filenames or object keys.
- Attachment objects replaced during reprocessing now go through the same durable queue instead of a best-effort delete.
- **Web:** Settings has a "Merge duplicates" form (Admins only; preview, then merge). Review cards have "Delete email" with a confirmation.

**Tests** (`test/merge-delete.int.spec.ts`, 11; `test/gmail-ingestion.int.spec.ts`, +1):

- **Merges:**
  - Repointing with totals unchanged, flattening, audit, and queue candidates.
  - A later email with the merged spelling matching the survivor.
  - Repeated, chained, self, inactive and non-Admin merges.
  - Database guards.
  - An assignment racing a merge.
  - Rollback on failure.
  - Category merge with learning examples and phrases.
- **Deletion:**
  - Full removal with exact totals and objects gone.
  - A store outage reported as pending and then recovered.
  - Deleting a correction email.
  - Busy, missing and non-Admin cases.
  - A rescan not re-importing a deleted message.

**Still open after T13/T14:**

- **Learned aliases** created by confirming entries from a deleted email are kept. They are Admin decisions, but their text came from that email.
- **Synthetic emails:** a deleted correction cannot re-queue a synthetic original, so that original's pending lines are not rebuilt.
- **No unmerge:** an undo is not built; the audit trail records what moved.
- **Carried over:** client creation returns 500 on a duplicate, auto-confirmed rows are kept on reprocess, no real AI provider, no embeddings, sender spoofing, real samples and the day-first date assumption.

**Next:** T15 (complete SQL reporting and the read-only reporting role), then T16 (AI connection management).

## 8 December 2026: T11 reprocessing and corrections, T12 review and admin APIs

T11 and T12 are built and tested against synthetic fixtures and the recorded AI fake only. Committed as `a75316f`.

**Checks run on the working tree:**

- `pnpm test:api` with `TEST_DATABASE_URL`: 189/189 pass in 24 suites (was 174 in 23). The run left no fixture rows behind.
- `pnpm build:api`, `pnpm build:web`, `pnpm lint` and `pnpm format:check` pass.
- Migration 0008 is applied to `timesight_test` and `timesight_demo`. The demo database now has 0001–0008; it had stopped at 0003.
- Browser check on the local demo stack: the review queue showed reason filters with counts, the suggestion line with confidence, the source trace and Confirm/Discard. Picking a client and confirming the entry emptied the queue. The only console errors were two 401s from the session check before sign-in.

**T11: transactional reprocessing and corrections** (`src/extraction/reprocess.ts`, `src/ingestion/email-processor.ts`, migration 0008):

- A reprocess commits in the same transaction as the new run:
  - Earlier `needs_review` rows from the email are marked `superseded`, with `superseded_in_run_id` and then `superseded_by_id` set, and their open reasons are resolved.
  - Confirmed rows are never touched. Their source refs are protected, so a replay does not insert a duplicate.
  - Any failure rolls back to the previous state.
- Replaying an email is idempotent. Stored attachment objects are reused when the part and SHA-256 match, and replaced objects are deleted only after COMMIT.
- Concurrent workers cannot process the same email twice; the existing claim lock covers reprocessing.
- `requestReprocess` is all-or-nothing for a list of emails. It re-queues them, resets attempts, increments `processing_version` and audits each one.
- **Correction emails** (table `email_corrections`): an Admin records that email B corrects email A, optionally for specific work dates.
  - Both emails must be from the same employee, and B must have a completed run.
  - Cycles are rejected.
  - A's confirmed and pending entries for those dates become `superseded`, so totals count only B.
  - A later reprocess of A applies the recorded correction again.
- A subject such as "revised" or "correction" adds the advisory review reason `possible_correction`. It never supersedes anything by itself.

**T12: review and admin APIs:**

- `GET /reviews` (`src/review/review-queue.ts`):
  - Lists pending entries oldest first, with keyset paging and an optional reason filter.
  - Returns counts per reason, the current suggestion with field confidences, and named client and category candidates.
  - Each item also has a source trace (email, Gmail id, employee, source ref, attachment filename, provider, model and prompt version) and how many other pending entries share its raw client name.
  - `GET /reviews/count` feeds the badge.
- Review actions (`src/review/review-actions.ts`, `review.controller.ts`):
  - `POST /reviews/:id/accept`, `/resolve` and `/discard` take an optional `expectedVersion`. A stale version returns 409.
  - `POST /reviews/bulk` applies a list of actions all-or-nothing. If any item fails it returns 422 `BULK_REJECTED` with each failure, and nothing is saved.
  - `POST /reviews/bulk/client` assigns a client to every pending entry with the same raw name, confirms those with nothing left open, and learns the alias.
  - `PATCH /entries/:id` edits a confirmed entry, with `expectedVersion` required. `GET /entries/:id/history` returns its audit trail.
- Email administration (`src/emails/`): `GET /emails`, `GET /emails/:id`, `POST /emails/:id/reprocess`, `POST /emails/reprocess` (by ids, or every email with pending entries) and `POST /emails/:id/corrects`. Responses carry metadata only, never the subject or body.
- Reference administration (`src/admin/`):
  - Category list, create and edit.
  - Client aliases: list, add, delete. Deleting the last alias is refused.
  - `GET /layouts/pending` and `POST /layouts/:id/approve`, which can also re-queue the emails waiting on that layout. Header text is not returned.
- Every route is Admin-only and every change writes `entity_audit_log`. Audit JSON leaves out raw client names, descriptions and email content.
- **Web** (`apps/web/app/page.tsx`): the review queue now shows reason filters, the suggestion with its confidence, candidate chips, the source trace with an "Open email" Gmail link, and Accept suggestion, Confirm and Discard (each sending the entry version). An "apply to all N" checkbox runs the bulk client assignment. "Load more" follows the cursor.

**Tests** (`test/review-reprocess.int.spec.ts`, 15):

- Reprocessing: replay idempotency, an Admin correction surviving a reprocess, rollback on a failing commit, concurrent workers, and reprocess guards.
- Corrections: by work date, effect on totals, re-applied on reprocess, and the exists, cycle, employee-mismatch and not-processed errors.
- Review: queue grouping and paging, bulk client assignment, accept with a version, accept on an incomplete entry, bulk all-or-nothing, and confirmed edits with audit.
- Admin: categories, aliases, and layout approval with reprocess.

**Still open after T11/T12:**

- **Auto-confirmed rows:** reprocessing keeps every confirmed row, including those confirmed automatically. A wrong auto-confirmation needs an Admin edit, discard or correction.
- **Correction detection:** corrections are recorded by hand. The subject hint is advisory only.
- **Client creation error:** `createClient` in `reference.controller` still throws a plain `Error`, which maps to 500 instead of 400/409.
- **Merges:** client and category merges with repointing (T13) are not built.
- **Carried over:** no real AI provider, no embeddings, sender spoofing, real samples and the day-first date assumption.

**Next:** T13 (client and category merges) and T14 (email deletion and derived-content cleanup), then T15 (SQL reporting and permissions) and T16 (AI connection management).

## 8 December 2026: T09 AI extraction gateway and T10 matching

T09 and T10 are built and tested with a recorded AI provider and synthetic fixtures only. **No real AI provider is wired:** the firm has not approved one, so the adapter registry is empty, and in production every AI task reports `AI_NOT_CONFIGURED` while the deterministic paths keep working. Committed as `f4b5d0c`.

**Checks run on the working tree:**

- `pnpm test:api` with `TEST_DATABASE_URL`: 174/174 pass in 23 suites (was 134 in 19). Two full runs left no fixture rows behind.
- `pnpm build:api`, `pnpm build:web`, `pnpm lint` and `pnpm format:check` pass.
- The compiled Nest application context boots, and the gateway answers `AI_NOT_CONFIGURED` when nothing is configured.
- Migration 0007 is applied to `timesight_test` only. `timesight_demo` still needs 0004–0007.

**T09: AI gateway** (`src/ai/`):

- **Provider seam** (`provider.ts`): an `AiProvider` turns one structured request into one JSON value. Adapters are registered by `ai_connections.provider_type` under `AI_PROVIDER_FACTORIES`; the registry is empty in `ai.module.ts`.
- **Gateway** (`ai-gateway.ts`):
  - **Routing:** resolves the route from `ai_settings`, either a single connection or per-task routes with a fallback. The API key is decrypted with its purpose-bound envelope only for the call.
  - **Gates:** the capability gate needs `structured_output`. A budget hard stop applies over firm-timezone day and month totals.
  - **Retries:** each attempt has a timeout (60 s by default) and up to 2 retries with backoff. Auth and rejected-request errors go straight to the fallback route instead of retrying.
  - **Validation:** output is checked against a strict zod schema, so extra fields such as `sql` are rejected. After the retries, malformed output is a permanent `AI_OUTPUT_INVALID`; timeouts, rate limits and outages stay retryable.
  - **Usage:** every attempt, including failed and malformed ones, becomes an `ai_usage_log` row with the provider snapshot, model, prompt version, tokens, latency, status and error code. Rows are written in the same transaction as the extraction run they belong to.
- **Prompts** (`tasks.ts`, versions `text-extract-v1` and `layout-map-v1`):
  - Email and sheet content goes only in delimited data blocks, never in the system prompt. Text that tries to close a block is neutralized.
  - Categories and the 20 most recent confirmed examples are sent as few-shot context.
- **The AI never does arithmetic or confirms an invalid duration:**
  - The model copies `hours_text` and `date_text` as written. `parseMinutes` and `parseContentDate` convert them, so "2h" and "3.5 hrs" become exactly 120 and 210 minutes.
  - Every entry must quote `evidence` found in the email. One fabricated quote fails the whole response with `AI_EVIDENCE_MISMATCH`.
  - Hours or dates not inside the quote are dropped, which sends the entry to review.
  - Model confidence caps matching confidence (minimum), and the same 0.850 rules decide.
- **Pipeline** (`email-processor.ts`):
  - **Prose:** a prose body (no delimited lines, no spreadsheet attachment, at least one digit) goes to AI text extraction. If no provider is configured, the email fails visibly with `ai_not_configured`.
  - **Unrecognized sheet layouts:** the AI proposes a column mapping, which is checked so every column is a distinct, non-empty header cell. It is auto-approved only at or above the firm threshold; otherwise it is stored unapproved for an Admin. A stored proposal or approval means **zero further AI calls** for that sender's layout.
  - **Runs:** the extraction run records the provider, model and prompt versions. A retried email still gets a failed run holding its paid attempts, so cost always traces to a run.

**T10: normalization and matching:**

- **Clients** (`src/ingestion/matching.ts`):
  - **Exact:** an exact normalized alias gives confidence 1.0.
  - **Compact:** the same name without spaces gives 0.95.
  - **Fuzzy:** `pg_trgm` similarity over aliases of active, unmerged clients. A best match of at least 0.6 is used with its similarity as confidence, so most fuzzy matches go to review.
  - **Ambiguous:** a runner-up within 0.1 gives `ambiguous_client`.
  - **Suggestions:** an unknown client gets up to three candidates at 0.3 or above.
  - Migration `0007` adds `review_reasons.details` (candidate IDs and scores only) and a trigram index on `learning_examples`.
- **Categories:**
  - **Stated:** a stated category maps by full name, or by one part of a name such as "TDS" in "TDS / TCS", with confidence 0.98. Stating "Other / Uncategorized" gives 0.5, so it goes to review.
  - **Phrases:** example phrases match whole words (0.9). Phrases from two categories are ambiguous.
  - **Learned:** next comes the nearest Admin-confirmed example by trigram similarity, then a keyword fallback.
- **Defaults:** the PRD Appendix A list (13 categories with descriptions and phrases) is in `src/categories/default-categories.ts`. It is seeded by `pnpm --filter @timesight/api seed-categories`, not a migration, and existing categories are never changed.
- **Client import:** Admin `POST /reference/clients/import` with `{ csv }`, taking a name plus optional code, PAN and GSTIN.
  - Valid rows create the client and its seed alias in one transaction.
  - Invalid rows are skipped with a code (missing name, invalid PAN/GSTIN, duplicate in the file, existing name or code).
  - PAN and GSTIN are stored encrypted; responses and audit rows say only `panSet`/`gstinSet`.
- **Learning:** an Admin review confirmation adds the employee's spelling as a `learned` alias (audited, and never taking a spelling that already belongs to a client) and the description as a confirmed category example.
- **Validation limits:** boundary tests cover 960 versus 961 minutes, a 720 versus 721 minute day, today versus a future date, and the inclusive 0.850 threshold.

**Tests added:**

- `src/ai/ai-gateway.spec.ts` (9): not configured, unsupported adapter, capability gate, success with usage, malformed-output retries, timeout, recovery on retry, auth failure falling back, budget stop.
- `src/ai/tasks.spec.ts` (10): the PRD acceptance example, hours outside the quote, missing or invalid hours, fabricated evidence, dates, strict schema, injection containment, layout checks.
- `src/ingestion/matching.spec.ts` (7) and three new confirmation tests.
- `test/ai-matching.int.spec.ts` (11): AI prose end to end with run and usage, malformed output, fabricated evidence, an outage retrying then succeeding, no provider, a confident layout proposal and its cache, a low-confidence proposal, fuzzy/ambiguous/unknown clients with suggestions, learning reused by the next email, CSV import, and the default category seed.
- `test/persist-synthetic.int.spec.ts` now also deletes the admin's audit rows, because review confirmations audit learned aliases.

**Still open after T09/T10:**

- **Real provider:** no adapter exists. Adding one needs the firm's choice of provider and T16 (connection create/test/delete, model prices). Without prices, `estimated_cost_usd` stays empty unless the adapter reports a cost, so the budget hard stop has nothing to count yet.
- **AI category classification:** sheet rows are still classified by rules and examples only. The AI picks categories only on the prose path.
- **Embeddings:** no embedding match yet (the PRD's fourth client-matching step); trigram similarity stands in.
- **Admin endpoints:** no endpoints yet to approve a layout, edit categories or reprocess an email (T11/T12).
- **Carried over from T08:** sender spoofing, real samples and the day-first date assumption.

**Next:** T11 (transactional reprocessing and correction emails), then T12 (review and admin APIs, including layout approval and suggestions in the queue).

## 8 December 2026: T08 spreadsheet and text extraction

Queued Gmail emails now become extraction runs and time entries. The work uses only synthetic fixtures, which are generated at test time; no binary files or real firm data are committed.

**Checks run on the working tree:**

- `pnpm test:api` with `TEST_DATABASE_URL`: 134/134 pass in 19 suites (was 97).
- `pnpm build:api`, `pnpm build:web`, `pnpm lint`, `pnpm format:check` and `pnpm install --frozen-lockfile` all pass.
- Migration 0006 is applied to `timesight_test` only. `timesight_demo` still needs 0004–0006.

**Dependency change:**

- `xlsx@0.18.5` (npm, with known advisories) is replaced by SheetJS **0.20.3**, the vendor's latest, which is distributed only from `https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`. Its integrity hash is pinned in `pnpm-lock.yaml`, and CI needs network access to that host.
- The unused `@types/mailparser` stub is removed (`mailparser` ships its own types).

**What was built:**

- **MIME parsing** (`src/extraction/mime.ts`): reads body text (HTML is converted to text when there is no plain-text part) and attachments. Spreadsheets are picked by extension and confirmed by their opening bytes (ZIP for xlsx, OLE for xls, non-binary for csv). A file whose extension and content disagree is not stored. Inline images and other file types are ignored.
- **Spreadsheets** (`src/extraction/sheet-parser.ts`): reads xlsx, xls and csv, up to 20 sheets, 5,000 rows and 50 columns each. Only cell values are read; formulas, HTML and macros are not evaluated.
  - The header row is found within the first 15 rows by known column names for client, hours, category, description and date.
  - A layout is auto-approved only when exactly one column matches each role.
  - Blank rows and total rows are skipped.
  - Plain numbers are read as decimal hours, cells formatted as `h:mm` as durations, and date serials from both date systems are converted.
  - CSV is read as text so `07/12/2026` stays day-first.
- **Layout cache:** each layout is keyed by a fingerprint of its header row.
  - Detected layouts are saved approved.
  - Ambiguous or unrecognized layouts are saved as `approved=false` with `{"status":"awaiting_admin_mapping"}`, and the email fails with `layout_unrecognized`.
  - An Admin-approved mapping for the same fingerprint is reused for later emails. Approval is a direct database update until T12 adds an endpoint.
- **Text bodies** (`src/extraction/text-parser.ts`): reads `Client | Description | Duration | Optional date` lines separated by `|` or tabs. Greetings and prose are skipped, and reading stops at a signature or quoted reply. Free-form prose is left for T09.
- **Source references:**
  - Spreadsheet lines: `att:<part>:sheet:<index>:row:<n>`.
  - Body lines: `body:<sha256-12>:<occurrence>`, which stays the same when unrelated lines move.
- **Dates** (`src/domain/dates.ts`): content dates in ISO, day-first numeric (DD/MM/YYYY) or month-name forms. A date that cannot be read gets its own `invalid_date` review reason; only an absent date uses the sent-date fallback.
- **Validation:** the ingestion path now flags `future_date` using the firm-timezone date.
- **Pipeline** (`src/ingestion/email-processor.ts`, run by the worker after Gmail jobs):
  - Claiming an email sets a 15-minute lease, which recovers from a worker crash.
  - It reads the encrypted raw message, stores each spreadsheet attachment encrypted, and writes `email_attachments` rows with the checksum, size, extraction status and line count.
  - Body lines are used **only when no attachment produced lines**, so a body that restates an attached sheet is not counted twice.
  - The run, attachments, layout mappings, entries, review reasons and email status commit in **one transaction**.
  - Email status ends as `processed`, `partial` (entries need review, or some part failed), `failed` (nothing read and a part failed) or `ignored` (no timesheet content). Codes go in `status_reason`.
  - A transient error retries with backoff up to 6 attempts, then the email fails with a failed run. A missing or corrupt raw object and an unreadable MIME message fail permanently.
  - Synthetic demo emails are never picked up.
- **Shared persistence:** `src/ingestion/persist-lines.ts` now holds the validation, matching and insert logic, and the synthetic fixture path uses it too. Client aliases match only active, unmerged clients. Categories match by exact name first, then by keyword.
- **Tests:**
  - `src/extraction/extraction.spec.ts` covers each format, multiple sheets, serials and time formats, invalid durations, ambiguous and unrecognized headers, fingerprint stability, a corrupt workbook, text parsing and MIME classification.
  - New date and confirmation cases.
  - `test/email-processing.int.spec.ts` (10 tests) covers xlsx with a restating body, a text-only body with the timezone fallback, xls and csv together, malformed and mislabelled files with earlier entries untouched, the layout cache with Admin approval, an ignored email, storage retry and retry exhaustion, a missing raw object, crash lease recovery, and synthetic emails being skipped.
- **Bugs caught by these tests and fixed:**
  - SheetJS discards number formats unless `cellNF` is set, so `h:mm` hours would have been read as decimal hours.
  - A corrupt ZIP was being reported as "encrypted"; only a real "password-protected" error counts as encrypted now.

**Still open after T08:**

- **Admin layouts:** no endpoint to approve a layout or reprocess an email yet (T11/T12).
- **Fuzzy matching:** fuzzy client and category matching (T10).
- **AI extraction:** free-form text and AI extraction (T09).
- **Sender spoofing:** the `From`-header spoofing risk noted below is still open.
- **Real samples:** real timesheet samples are needed to check format coverage.
- **Date order:** numeric dates are assumed day-first.

**Next (superseded):** T09 and T10 are now done; see the section above.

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

**Next (superseded):** T08 is now done; see the section above.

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
