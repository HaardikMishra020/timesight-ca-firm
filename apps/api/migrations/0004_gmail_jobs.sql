CREATE TABLE gmail_message_jobs (
  id uuid PRIMARY KEY,
  connection_id uuid NOT NULL REFERENCES gmail_connections(id),
  gmail_message_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('ready','running','done','failed')),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(connection_id,gmail_message_id)
);
CREATE INDEX gmail_message_jobs_ready_idx ON gmail_message_jobs(available_at,created_at)
  WHERE state = 'ready';
CREATE INDEX gmail_message_jobs_running_idx ON gmail_message_jobs(locked_at)
  WHERE state = 'running';
