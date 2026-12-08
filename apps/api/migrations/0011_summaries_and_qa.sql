-- T17/T18: Q&A outcome columns and the summary cache.
-- Summaries hold prose derived from confirmed entries. A row is valid only for the exact set of
-- entries it was written from (entries_hash); any change to an entry in its scope and period
-- deletes it, so a stale summary is never served and deleted email content does not linger.

ALTER TABLE qa_log
  ADD COLUMN status text CHECK (status IN ('answered','no_data','clarify','unsupported','unavailable')),
  ADD COLUMN answer_source text CHECK (answer_source IN ('ai','template')),
  ADD COLUMN source_entry_count integer CHECK (source_entry_count >= 0);

CREATE TABLE summaries (
  id uuid PRIMARY KEY,
  scope_type text NOT NULL CHECK (scope_type IN ('firm','client','employee','category')),
  scope_id uuid,
  period_from date NOT NULL,
  period_to_exclusive date NOT NULL,
  entries_hash text NOT NULL,
  entry_count integer NOT NULL CHECK (entry_count > 0),
  prompt_version text NOT NULL,
  provider_type text NOT NULL,
  model text NOT NULL,
  sentences jsonb NOT NULL,
  source_entry_ids uuid[] NOT NULL,
  created_by_id uuid NOT NULL REFERENCES app_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope_type = 'firm') = (scope_id IS NULL)),
  CHECK (period_from < period_to_exclusive)
);
CREATE UNIQUE INDEX summaries_key_uq
  ON summaries(scope_type, COALESCE(scope_id, '00000000-0000-0000-0000-000000000000'::uuid),
               period_from, period_to_exclusive, prompt_version);
CREATE INDEX summaries_scope_idx ON summaries(scope_type, scope_id);
CREATE INDEX summaries_created_by_idx ON summaries(created_by_id);
CREATE INDEX summaries_source_entries_idx ON summaries USING gin(source_entry_ids);

-- Summaries are written from confirmed entries only, so a change matters when an entry was or
-- becomes confirmed. Each statement removes, in one pass, summaries for the firm scope and the
-- changed entries' clients, employees and categories (before and after) whose period contains
-- the work date, and any summary citing a changed entry. This covers edits, review decisions,
-- merges (repointing), reprocessing and email deletion (cascade). Statement-level triggers with
-- transition tables keep bulk writes cheap, and return at once while no summary is cached.
CREATE FUNCTION drop_summaries_for(changed jsonb) RETURNS void LANGUAGE sql AS $$
  DELETE FROM summaries s
  USING jsonb_to_recordset(changed) AS c(id uuid, work_date date, client_id uuid, employee_id uuid, category_id uuid)
  WHERE s.source_entry_ids @> ARRAY[c.id]
     OR (c.work_date >= s.period_from AND c.work_date < s.period_to_exclusive
         AND (s.scope_type = 'firm'
              OR (s.scope_type = 'client' AND s.scope_id = c.client_id)
              OR (s.scope_type = 'employee' AND s.scope_id = c.employee_id)
              OR (s.scope_type = 'category' AND s.scope_id = c.category_id)));
$$;

CREATE FUNCTION drop_summaries_for_entries() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  changed jsonb;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM summaries) THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT jsonb_agg(to_jsonb(n)) INTO changed FROM new_rows n WHERE n.status = 'confirmed';
  ELSIF TG_OP = 'DELETE' THEN
    SELECT jsonb_agg(to_jsonb(o)) INTO changed FROM old_rows o WHERE o.status = 'confirmed';
  ELSE
    SELECT jsonb_agg(x.entry) INTO changed
    FROM old_rows o JOIN new_rows n ON n.id = o.id
    CROSS JOIN LATERAL (VALUES (o.status, to_jsonb(o)), (n.status, to_jsonb(n))) AS x(status, entry)
    WHERE x.status = 'confirmed'
      AND (o.status, o.minutes, o.work_date, o.client_id, o.employee_id, o.category_id, o.description)
          IS DISTINCT FROM (n.status, n.minutes, n.work_date, n.client_id, n.employee_id, n.category_id, n.description);
  END IF;
  IF changed IS NOT NULL THEN
    PERFORM drop_summaries_for(changed);
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER time_entries_summaries_insert
  AFTER INSERT ON time_entries REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION drop_summaries_for_entries();
CREATE TRIGGER time_entries_summaries_update
  AFTER UPDATE ON time_entries REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION drop_summaries_for_entries();
CREATE TRIGGER time_entries_summaries_delete
  AFTER DELETE ON time_entries REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION drop_summaries_for_entries();
