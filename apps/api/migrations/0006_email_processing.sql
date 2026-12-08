-- Durable processing of queued emails: retry/backoff and a lease that recovers from worker crashes.
ALTER TABLE emails
  ADD COLUMN processing_attempts integer NOT NULL DEFAULT 0 CHECK (processing_attempts >= 0),
  ADD COLUMN processing_available_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX emails_processing_ready_idx ON emails(processing_available_at) WHERE status = 'queued';

-- Per-attachment outcome for the review source trace. Codes only; never file content.
ALTER TABLE email_attachments
  ADD COLUMN size_bytes integer CHECK (size_bytes IS NULL OR size_bytes > 0),
  ADD COLUMN extraction_status text NOT NULL DEFAULT 'parsed'
    CHECK (extraction_status IN ('parsed','layout_unrecognized','unreadable','encrypted','empty')),
  ADD COLUMN line_count integer NOT NULL DEFAULT 0 CHECK (line_count >= 0);
