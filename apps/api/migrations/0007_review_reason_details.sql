-- Suggestions for a review reason (for example candidate client IDs and scores). IDs and
-- numbers only: never raw email text, PAN/GSTIN or other secrets.
ALTER TABLE review_reasons ADD COLUMN details jsonb
  CHECK (details IS NULL OR jsonb_typeof(details) = 'object');

-- Nearest confirmed examples are found by trigram similarity on their description.
CREATE INDEX learning_examples_trgm_idx ON learning_examples USING gin (description_text gin_trgm_ops);
