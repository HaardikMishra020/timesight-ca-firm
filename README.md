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

## Current scope

The API includes database migrations, synthetic ingestion, Google sign-in code,
settings, review confirmation/discard, client creation and SQL hour reports.
The Next.js interface covers sample sign-in, overview filters and breakdowns,
review, sample ingestion and settings. Live Gmail sync, spreadsheet parsing,
AI extraction, correction email handling, Q&A and summaries remain open in
`TODOS.md`. Google sign-in needs real OAuth credentials for end-to-end testing;
real timesheet samples will be used to validate the parsers later.
