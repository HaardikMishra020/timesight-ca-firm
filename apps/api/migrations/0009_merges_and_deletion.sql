-- T13 merges: a merged client or category is read-only history. No row may start pointing at
-- one, and merges never form chains (the merge service flattens earlier merges onto the new target).
ALTER TABLE clients ADD CONSTRAINT clients_not_self_merged CHECK (merged_into_id IS NULL OR merged_into_id <> id);
ALTER TABLE categories ADD CONSTRAINT categories_not_self_merged CHECK (merged_into_id IS NULL OR merged_into_id <> id);

-- FOR SHARE waits for an in-flight merge (which holds FOR UPDATE) and then sees its result, so an
-- entry confirmed or extracted concurrently with a merge can never end up on the merged record.
CREATE FUNCTION reject_merged_client() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM clients WHERE id = NEW.client_id AND merged_into_id IS NULL FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TS_CLIENT_MERGED' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION reject_merged_category() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM categories WHERE id = NEW.category_id AND merged_into_id IS NULL FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TS_CATEGORY_MERGED' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER time_entries_client_insert BEFORE INSERT ON time_entries
  FOR EACH ROW WHEN (NEW.client_id IS NOT NULL) EXECUTE FUNCTION reject_merged_client();
CREATE TRIGGER time_entries_client_update BEFORE UPDATE OF client_id ON time_entries
  FOR EACH ROW WHEN (NEW.client_id IS NOT NULL AND NEW.client_id IS DISTINCT FROM OLD.client_id)
  EXECUTE FUNCTION reject_merged_client();
CREATE TRIGGER time_entries_category_insert BEFORE INSERT ON time_entries
  FOR EACH ROW WHEN (NEW.category_id IS NOT NULL) EXECUTE FUNCTION reject_merged_category();
CREATE TRIGGER time_entries_category_update BEFORE UPDATE OF category_id ON time_entries
  FOR EACH ROW WHEN (NEW.category_id IS NOT NULL AND NEW.category_id IS DISTINCT FROM OLD.category_id)
  EXECUTE FUNCTION reject_merged_category();
CREATE TRIGGER client_aliases_client_insert BEFORE INSERT ON client_aliases
  FOR EACH ROW EXECUTE FUNCTION reject_merged_client();
CREATE TRIGGER client_aliases_client_update BEFORE UPDATE OF client_id ON client_aliases
  FOR EACH ROW WHEN (NEW.client_id IS DISTINCT FROM OLD.client_id) EXECUTE FUNCTION reject_merged_client();
CREATE TRIGGER learning_examples_category_insert BEFORE INSERT ON learning_examples
  FOR EACH ROW EXECUTE FUNCTION reject_merged_category();
CREATE TRIGGER learning_examples_category_update BEFORE UPDATE OF category_id ON learning_examples
  FOR EACH ROW WHEN (NEW.category_id IS DISTINCT FROM OLD.category_id) EXECUTE FUNCTION reject_merged_category();

-- Checked at commit: a merged row points at an unmerged row, and nothing points at a merged row.
CREATE FUNCTION reject_merge_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE chained boolean;
BEGIN
  EXECUTE format(
    'SELECT EXISTS (SELECT 1 FROM %1$I child JOIN %1$I parent ON parent.id = child.merged_into_id
       WHERE parent.merged_into_id IS NOT NULL AND (child.id = $1 OR parent.id = $1))',
    TG_TABLE_NAME) INTO chained USING NEW.id;
  IF chained THEN
    RAISE EXCEPTION 'TS_MERGE_CHAIN' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER clients_no_merge_chain AFTER INSERT OR UPDATE OF merged_into_id ON clients
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_merge_chain();
CREATE CONSTRAINT TRIGGER categories_no_merge_chain AFTER INSERT OR UPDATE OF merged_into_id ON categories
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_merge_chain();

-- T14 deletion: a deleted email must not come back through a Gmail rescan. Only the Gmail ID is
-- kept, never content.
CREATE TABLE deleted_gmail_messages (
  gmail_connection_id uuid NOT NULL REFERENCES gmail_connections(id),
  gmail_message_id text NOT NULL,
  deleted_by_id uuid NOT NULL REFERENCES app_users(id),
  deleted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (gmail_connection_id, gmail_message_id)
);
CREATE INDEX deleted_gmail_messages_actor_idx ON deleted_gmail_messages(deleted_by_id);

-- Durable object-store cleanup. Rows are written in the same transaction that drops the last
-- database reference, then retried until the store confirms the delete. email_id has no foreign
-- key because the email is usually gone by then.
CREATE TABLE object_deletions (
  id uuid PRIMARY KEY,
  object_key text NOT NULL UNIQUE,
  reason text NOT NULL CHECK (reason IN ('email_deleted','attachment_replaced')),
  email_id uuid,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code text,
  available_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CHECK ((state = 'done') = (completed_at IS NOT NULL))
);
CREATE INDEX object_deletions_pending_idx ON object_deletions(available_at) WHERE state = 'pending';
