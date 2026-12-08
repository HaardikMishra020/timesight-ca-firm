# Progress and restart point

Read [AGENTS.md](AGENTS.md), [docs/DECISIONS.md](docs/DECISIONS.md), [docs/ENGINEERING_PLAN.md](docs/ENGINEERING_PLAN.md), and then choose one task from [docs/IMPLEMENTATION_TASKS.md](docs/IMPLEMENTATION_TASKS.md). This file describes the repository as of the 8 December 2026 handoff; it is a status record, not a claim that the PRD is complete.

## Completed and locally verified

- Git repo on `main`, remote `https://github.com/HaardikMishra020/timesight-ca-firm.git` (public by owner choice). Planning PRD, schema and initial code were pushed through commit `1f97588` before the latest local work.
- pnpm monorepo with NestJS API, Next.js frontend, PostgreSQL 16/pgvector Compose service on localhost port 5434, migration runner and three migrations. `docs/schema-proposal.sql` is retained for review history; `apps/api/migrations/` is executable truth.
- Synthetic seed and pipe-delimited fixture parser; verified sender allowlist before email persistence, duplicate Gmail message guard, extraction-run and entry records, confirmed/pending decisions, and timezone sent-date fallback.
- Google sign-in code with state, PKCE, nonce, verified email, allowlist subject binding and signed cookie; route guard and Admin checks. Live Google OAuth was **not** tested without credentials.
- Settings read/update with audit; review queue, confirm/discard with entry audit; active client/category validation; client creation with alias and entity audit; SQL totals and grouped reports with pending/missing coverage.
- Next.js demo UI for sign-in, period/entity filters, confirmed/pending metrics, client/employee/category breakdown, review correction/discard and client creation, sample-line entry, and firm settings. Desktop overview and earlier mobile layout were visually inspected.
- Latest local verification before this handoff: `39` Jest tests passed against `timesight_test`; `pnpm build:api` and `pnpm build:web` passed. [GitHub Actions run 3](https://github.com/HaardikMishra020/timesight-ca-firm/actions/runs/47989358110) passed on code commit `2a77eb4`, including a clean install, PostgreSQL migration, tests and both builds.

## Partially complete or unverified

- The feature changes after `1f97588` were included in `2a77eb4` and passed its remote CI. The remaining end-to-end browser path still needs the local DB alignment below.
- The last browser test of the latest build reached **“Seed demo users first”** on demo sign-in. The ignored local `apps/api/.env` points at `timesight`, while the seed for that check ran against `timesight_demo`. The latter has migrations and synthetic data. Point the local `.env` at `timesight_demo`, or seed a clean database matching its URL, then repeat the browser flow. Do not run the migration runner on the existing `timesight` database without checking it: it had the planning DDL applied manually before migration tracking.
- API and web servers started for browser checks were stopped at handoff. The Compose PostgreSQL container remained running at the last check. Local `.env` is ignored by Git and contains a generated demo session secret; never commit it.
- The demo sample ingestion endpoint and client-creation UI compile and have underlying ingestion/client service tests, but their full browser interaction was interrupted by the local DB mismatch. Verify both after reconnecting the local environment.
- Google sign-in needs OAuth credentials and an allowlisted real user. Gmail grant is a separate planned flow; signing in does not connect the mailbox.
- The API's OpenAPI document exists at `/openapi`, but coverage and DTO/error documentation are incomplete. Auth, authorization, security and settings edge cases need broader tests.

## Pending product work

Live Gmail grant and sync; durable worker/retry/sweeper; secure object storage; `.xlsx/.xls/.csv` parsers; versioned AI extraction; fuzzy client/category matching; transactional reprocessing and correction-email supersession; complete review/merge/delete workflows; reporting trends/drill-down and SELECT-only role; BYOK AI gateway, Q&A and summaries; live frontend surfaces; performance, backup/restore and pilot evaluation. Execute the scoped tasks in [docs/IMPLEMENTATION_TASKS.md](docs/IMPLEMENTATION_TASKS.md).

## Local restart and verification

From repository root: `docker compose up -d`, `pnpm install --frozen-lockfile`, and inspect `apps/api/.env` (ignored). Use a clean matching database URL, then `pnpm --filter @timesight/api migrate`, `pnpm build:api`, and `pnpm --filter @timesight/api seed:demo`. Run `pnpm --filter @timesight/api dev` and `pnpm --filter @timesight/web dev` in separate terminals. Open `http://localhost:3000` and use **Explore with sample data**.

For the PostgreSQL integration suite in PowerShell: set `$env:TEST_DATABASE_URL='postgres://timesight:timesight@localhost:5434/timesight_test'`, then run `pnpm test:api`. A missing `TEST_DATABASE_URL` skips the integration suite. Build checks: `pnpm build:api` and `pnpm build:web`. Keep real samples and credentials out of the public repo.
