# Progress and restart point

## 8 December 2026 — T01, T02 and T03 verification

- **T01:** Created a clean `timesight_demo` database, applied migrations 0001–0003, and seeded six synthetic entries. The ignored `apps/api/.env` now points to it. Browser sign-in succeeded. Adding two sample lines created one automatically confirmed entry and one pending entry; creating `New Demo Client` and confirming that entry worked, and discarding an invalid-hours entry removed it from review. The overview moved from 9.8 h across four confirmed entries to 11.3 h across six, with one remaining pending entry. No tracked demo data or credentials were added.
- **T02:** Added ESLint for API and Next.js, Prettier and CI lint/format gates. The existing API and web TypeScript configs have `strict: true`. Frozen install, formatting, lint, PostgreSQL tests and both builds passed locally. [GitHub Actions run 5](https://github.com/HaardikMishra020/timesight-ca-firm/actions/runs/47992273107) passed on commit `e69a90c`, including install, formatting, lint, PostgreSQL migration and tests, and both builds.
- **T03:** Added callback tests for identity-only scopes, PKCE, state, flow expiry, verified email and nonce; PostgreSQL tests cover immutable subject binding, unlisted/inactive users, Owner/Admin and dual memberships, settings authorization and secret-free audit. Rejected bindings now return 401. The suite has 48 passing tests with `TEST_DATABASE_URL`; both builds and lint/format pass. Live Google OAuth and browser logout with a real account remain unverified without credentials.
- **Next:** T04, encryption envelope and secret hygiene.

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
