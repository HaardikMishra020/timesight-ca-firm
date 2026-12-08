-- Checksum and size of the raw Gmail MIME object. Nullable: synthetic demo emails have no raw object.
ALTER TABLE emails
  ADD COLUMN raw_sha256 bytea,
  ADD COLUMN raw_size_bytes integer CHECK (raw_size_bytes IS NULL OR raw_size_bytes > 0),
  ADD CONSTRAINT emails_raw_checksum_pair CHECK ((raw_sha256 IS NULL) = (raw_size_bytes IS NULL));
