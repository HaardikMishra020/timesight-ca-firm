-- T15 reporting. One view for drill-down and grouped totals over active entries (confirmed and
-- pending review), so every total and its entry list come from the same rows. Literal status
-- predicates keep the partial indexes usable. Descriptions are extracted entry data; raw email
-- content, subjects, object keys and secrets are not exposed.
CREATE VIEW reporting_entries AS
  SELECT te.id, te.status, te.work_date, te.work_date_inferred, te.minutes, te.description,
         te.client_id, c.canonical_name AS client_name,
         te.employee_id, e.name AS employee_name,
         te.category_id, cat.name AS category_name,
         te.confirmation_source, te.email_id, em.gmail_message_id, em.sent_at, te.source_ref
  FROM time_entries te
  JOIN employees e ON e.id = te.employee_id
  JOIN emails em ON em.id = te.email_id
  LEFT JOIN clients c ON c.id = te.client_id
  LEFT JOIN categories cat ON cat.id = te.category_id
  WHERE te.status IN ('confirmed','needs_review');

-- Employees and firm settings for lists and "days with no timesheet"; no contact details.
CREATE VIEW reporting_employees AS
  SELECT id, name, active FROM employees;

-- SELECT-only role for report queries. It reads the reporting views and nothing else; the views
-- run with their owner's rights, so the role needs no base-table access. The application login
-- is made a member so report queries can SET LOCAL ROLE inside a read-only transaction.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'timesight_reporting') THEN
    CREATE ROLE timesight_reporting NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM timesight_reporting;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM timesight_reporting;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM timesight_reporting;
GRANT USAGE ON SCHEMA public TO timesight_reporting;
GRANT SELECT ON reporting_confirmed_entries, reporting_pending_entries, reporting_entries, reporting_employees
  TO timesight_reporting;
DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'timesight_reporting', 'MEMBER') THEN
    EXECUTE format('GRANT timesight_reporting TO %I', current_user);
  END IF;
END $$;

-- T16 AI configuration.
-- Test results and failures are stored as codes only; the key is never stored in clear or logged.
ALTER TABLE ai_connections
  ADD COLUMN last_test_status text CHECK (last_test_status IN ('passed','failed')),
  ADD COLUMN last_error_code text,
  ADD COLUMN capabilities text[] NOT NULL DEFAULT '{}';

-- Pipeline pause (PRD B-8): set when a provider rejects the key or stays unavailable after
-- retries. Emails needing AI stay queued while paused. `paused_until` NULL means until an Admin
-- saves a working key or resumes; a transient outage pauses for a short, fixed time.
ALTER TABLE ai_settings
  ADD COLUMN paused_at timestamptz,
  ADD COLUMN paused_until timestamptz,
  ADD COLUMN paused_reason text,
  ADD CONSTRAINT ai_settings_pause_consistent CHECK (paused_at IS NOT NULL OR (paused_until IS NULL AND paused_reason IS NULL));

-- Admin-editable price table (PRD B-7) for estimating cost when a provider does not report it.
CREATE TABLE ai_model_prices (
  provider_type text NOT NULL,
  model text NOT NULL,
  input_usd_per_million numeric(12,6) NOT NULL CHECK (input_usd_per_million >= 0),
  output_usd_per_million numeric(12,6) NOT NULL CHECK (output_usd_per_million >= 0),
  updated_by_id uuid NOT NULL REFERENCES app_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_type, model)
);
CREATE INDEX ai_model_prices_updated_by_idx ON ai_model_prices(updated_by_id);
CREATE INDEX ai_usage_log_created_idx ON ai_usage_log(created_at);
