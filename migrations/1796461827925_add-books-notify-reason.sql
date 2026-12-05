-- Up Migration

-- Why a book is queued for the digest: it is new, or its price came within range. Set
-- exactly when notify_pending is. New-book and price-drop e-mails spec.
ALTER TABLE books ADD COLUMN notify_reason text;

-- Until now only new books and first drops into range were queued; call them all new.
UPDATE books SET notify_reason = 'new' WHERE notify_pending;

ALTER TABLE books
  ADD CONSTRAINT ck_books_notify_reason
    CHECK (notify_reason IN ('new', 'price_drop')),
  ADD CONSTRAINT ck_books_notify_reason_pending
    CHECK ((notify_reason IS NOT NULL) = notify_pending);

-- Down Migration

ALTER TABLE books
  DROP CONSTRAINT ck_books_notify_reason_pending,
  DROP CONSTRAINT ck_books_notify_reason,
  DROP COLUMN notify_reason;
