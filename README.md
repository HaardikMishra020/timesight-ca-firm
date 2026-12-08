# Timesight

Timesight turns a CA firm's emailed timesheets into auditable time entries and reports.

The repository includes a working synthetic-data dashboard and review workflow.
The original PRD is at `docs/prd-timesight.pdf`.

## Decisions already made

- Single firm for v1; PostgreSQL is the source of truth.
- A missing work date uses the email's sent date in the firm's timezone. This is
  sufficient for automatic confirmation, while `work_date_inferred` remains true.
- All reported numbers come from SQL, not an LLM.
- Real samples will be supplied later. Synthetic fixtures are used until then.

Start with `AGENTS.md` and `PROGRESS.md` for a new development session. See
`docs/ENGINEERING_PLAN.md` for architecture, `docs/DECISIONS.md` for the owner's
reviewed decisions, `docs/IMPLEMENTATION_TASKS.md` for scoped work, and
`TODOS.md` for the checklist.

## Run the demo locally

Use Node.js 22+ and pnpm 11. Start PostgreSQL with `docker compose up -d`,
then run `pnpm install`. Copy `apps/api/.env.example` to `apps/api/.env`.
Replace `SESSION_SECRET` with at least 32 random characters. The example is
set for the Docker database on port 5434 and local demo mode.

Run `pnpm --filter @timesight/api migrate`, `pnpm build:api`, and
`pnpm --filter @timesight/api seed:demo`. In separate terminals, run
`pnpm --filter @timesight/api dev` and `pnpm --filter @timesight/web dev`.
Open `http://localhost:3000` and choose **Explore with sample data**.
The demo includes sample employees, clients, categories and timesheets. The
review page can process extra synthetic lines in the form
`Client | Work description | Hours`, for example
`Sharma & Sons | GST filing | 2h`. It can confirm or discard pending entries
and create a client during review. Demo routes reject production mode.

For integration tests, create a separate `timesight_test` database, run the
migrations against it, and set `TEST_DATABASE_URL` before `pnpm --filter
@timesight/api test`. Tests without that variable skip PostgreSQL integration.
The local demo database named in `apps/api/.env` must also be the database you
migrate and seed. Do not run migrations against a database that received the
planning DDL manually. Run `pnpm install --frozen-lockfile`, `pnpm lint`, and
`pnpm format:check` for the repository quality gates. CI runs these checks,
PostgreSQL integration tests, and both builds.

## Operations

`docs/OPERATIONS.md` covers backups (database, object store and keys), the restore drill, stuck-work
recovery, the repository secret scan and the pilot commands (`pilot:metrics`, `pilot:eval`).
`docs/RELEASE_CHECKLIST.md` maps every P0 requirement to its evidence and lists the external
integrations that are still unverified. Run `pnpm secret-scan` before pushing; the repository is
public.

## Current scope

The API covers sign-in, the Gmail grant and sync, spreadsheet and text extraction, matching,
review, merges, email deletion, SQL reports, BYOK AI settings, validated Q&A and summaries. The
web app has Overview, Reports (client, employee and category detail), Ask, Review queue,
Mailbox (ingestion health and source trace) and Settings (firm rules, employees, merges, AI). All
of it is tested only with synthetic fixtures and recorded Google and AI responses. No AI vendor
adapter or embedding search is built yet, and live Google, a KMS and real timesheets are still to
be tried; see `docs/RELEASE_CHECKLIST.md`.
