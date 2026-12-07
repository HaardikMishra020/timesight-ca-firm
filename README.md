# Timesight

Timesight turns a CA firm's emailed timesheets into auditable time entries and reports.

This repository is being built backend first. The web app is scaffolded but no frontend
features are implemented yet. The original PRD is at `docs/prd-timesight.pdf`.

## Decisions already made

- Single firm for v1; PostgreSQL is the source of truth.
- A missing work date uses the email's sent date in the firm's timezone. This is
  sufficient for automatic confirmation, while `work_date_inferred` remains true.
- All reported numbers come from SQL, not an LLM.
- Real samples will be supplied later. Synthetic fixtures are used until then.

See `docs/ENGINEERING_PLAN.md` and `TODOS.md` for scope and progress.

## Local backend

Start PostgreSQL with `docker compose up -d`, then run `pnpm install`,
`pnpm --filter @timesight/api migrate`, and `pnpm --filter @timesight/api seed:demo`.
Copy `apps/api/.env.example` to `apps/api/.env`, set a unique `SESSION_SECRET`,
and start the API with `pnpm --filter @timesight/api dev`. The synthetic seed
contains no real firm data.

For integration tests, create a separate `timesight_test` database, run the
migrations against it, and set `TEST_DATABASE_URL` before `pnpm --filter
@timesight/api test`. Tests without that variable skip PostgreSQL integration.

## Current backend scope

The working backend includes database migrations, synthetic ingestion, Google
sign-in code, settings, review confirmation/discard, and SQL hour reports.
Live Gmail sync, spreadsheet parsing, AI extraction, complete review workflows,
and Q&A/summaries remain open in `TODOS.md`. Google sign-in needs real OAuth
credentials before an end-to-end verification.

