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

