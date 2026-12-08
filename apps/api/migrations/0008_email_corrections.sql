-- Manual correction-email supersession: an Admin records that one email corrects another from
-- the same employee. The original's active entries (optionally only some work dates) become
-- superseded, and stay superseded when the original is reprocessed, so totals never double count.
CREATE TABLE email_corrections (
  id uuid PRIMARY KEY,
  correcting_email_id uuid NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
  original_email_id uuid NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
  work_dates date[],
  created_by_id uuid NOT NULL REFERENCES app_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (correcting_email_id <> original_email_id),
  CHECK (work_dates IS NULL OR cardinality(work_dates) > 0),
  UNIQUE (correcting_email_id, original_email_id)
);
CREATE INDEX email_corrections_original_idx ON email_corrections(original_email_id);
CREATE INDEX email_corrections_creator_idx ON email_corrections(created_by_id);
