-- Up Migration

-- When a complete search by a listener that found the book no longer returned it at this
-- store; null while the store lists it. Unlisted offers spec.
ALTER TABLE book_offers ADD COLUMN unlisted_at timestamptz;

-- Down Migration

ALTER TABLE book_offers DROP COLUMN unlisted_at;
