import type { SearchResult, SourceId } from '../sources/types.js';
import { dedupeKey, normalizeIsbn } from '../watcher/matching.js';
import type { Queryable } from './pool.js';

export const BOOK_STATUSES = ['new', 'accepted', 'read', 'rejected'] as const;
export type BookStatus = (typeof BOOK_STATUSES)[number];

/** Why a book is queued for the digest: it is new, or its price came within range. */
export type NotifyReason = 'new' | 'price_drop';

export interface Book {
  id: number;
  dedupeKey: string;
  isbn: string | null;
  title: string;
  authors: string[];
  language: string | null;
  format: string;
  coverUrl: string | null;
  /** The year the stores give; Bokus cards and Adlibris book pages show it. */
  publishedYear: number | null;
  status: BookStatus;
  statusChangedAt: Date | null;
  firstSeenAt: Date;
  /** The first time it was seen within a listener's price range. Nothing reads it now. */
  eligibleAt: Date | null;
  notifyPending: boolean;
  /** Set exactly when `notifyPending` is. */
  notifyReason: NotifyReason | null;
  notifiedAt: Date | null;
  seriesId: number | null;
  /** The book's number in its series; null without a series, or when the store gave none. */
  seriesPart: number | null;
}

interface BookRow {
  id: number;
  dedupe_key: string;
  isbn: string | null;
  title: string;
  authors: string[];
  language: string | null;
  format: string;
  cover_url: string | null;
  published_year: number | null;
  status: BookStatus;
  status_changed_at: Date | null;
  first_seen_at: Date;
  eligible_at: Date | null;
  notify_pending: boolean;
  notify_reason: NotifyReason | null;
  notified_at: Date | null;
  series_id: number | null;
  series_part: number | null;
}

function toBook(row: BookRow): Book {
  return {
    id: row.id,
    dedupeKey: row.dedupe_key,
    isbn: row.isbn,
    title: row.title,
    authors: row.authors,
    language: row.language,
    format: row.format,
    coverUrl: row.cover_url,
    publishedYear: row.published_year,
    status: row.status,
    statusChangedAt: row.status_changed_at,
    firstSeenAt: row.first_seen_at,
    eligibleAt: row.eligible_at,
    notifyPending: row.notify_pending,
    notifyReason: row.notify_reason,
    notifiedAt: row.notified_at,
    seriesId: row.series_id,
    seriesPart: row.series_part,
  };
}

export interface UpsertOptions {
  /** Whether the result is within the price range of the listener that found it. */
  inRange: boolean;
  /** The result brings the book within that range (`comesIntoRange`). Defaults to false. */
  priceDrop?: boolean;
  /** Queue the book for the digest if it is new or its price drop counts. False during a seed. */
  notify: boolean;
  now: Date;
}

export interface UpsertResult {
  book: Book;
  /** The book was not in the database before. */
  created: boolean;
}

/**
 * Records a search result as a book, deduplicated by ISBN (or authors, title and
 * format). A known book keeps its status and details; only a missing cover or language
 * is filled in, and a newer non-empty publication year replaces the stored one.
 *
 * With `notify`, a new book is queued for the digest whatever its price, and a known
 * book on Suggestions or the reading list is queued when its price drops. A book that is
 * already queued keeps its reason (notifications spec).
 */
export async function upsertFromResult(
  db: Queryable,
  result: SearchResult,
  { inRange, priceDrop = false, notify, now }: UpsertOptions,
): Promise<UpsertResult> {
  const queuesDrop = `$10::boolean AND $12::boolean AND NOT books.notify_pending
                      AND books.status IN ('new', 'accepted')`;
  const { rows } = await db.query<BookRow & { created: boolean }>(
    `INSERT INTO books
       (dedupe_key, isbn, title, authors, language, format, cover_url,
        first_seen_at, eligible_at, notify_pending, notify_reason, published_year)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
             CASE WHEN $9::boolean THEN $8::timestamptz END,
             $10::boolean, CASE WHEN $10::boolean THEN 'new' END, $11)
     ON CONFLICT (dedupe_key) DO UPDATE SET
       cover_url      = COALESCE(books.cover_url, EXCLUDED.cover_url),
       language       = COALESCE(books.language, EXCLUDED.language),
       published_year = COALESCE(EXCLUDED.published_year, books.published_year),
       eligible_at    = COALESCE(books.eligible_at, EXCLUDED.eligible_at),
       notify_pending = books.notify_pending OR (${queuesDrop}),
       notify_reason  = CASE WHEN ${queuesDrop} THEN 'price_drop' ELSE books.notify_reason END
     RETURNING *, (xmax = 0) AS created`,
    [
      dedupeKey(result),
      normalizeIsbn(result.isbn),
      result.title,
      result.authors,
      result.language,
      result.format,
      result.coverUrl,
      now,
      inRange,
      notify,
      result.publishedYear,
      priceDrop,
    ],
  );
  const row = rows[0];
  return { book: toBook(row), created: row.created };
}

/**
 * The prices a book has on record, found by its dedupe key: the given store's last price,
 * listed or not, and the other store's while that store still lists the book. Read before
 * a result's offer replaces its store's price, to tell whether the result is a price drop
 * (unlisted offers spec). Every offer is written from a search result, so its currency is
 * one a result has.
 */
export async function listOfferPrices(
  db: Queryable,
  dedupeKey: string,
  source: SourceId,
): Promise<{ price: number | null; currency: SearchResult['currency'] }[]> {
  const { rows } = await db.query<{ price: number | null; currency: SearchResult['currency'] }>(
    `SELECT o.price, o.currency
     FROM book_offers o JOIN books b ON b.id = o.book_id
     WHERE b.dedupe_key = $1 AND (o.source = $2 OR o.unlisted_at IS NULL)`,
    [dedupeKey, source],
  );
  return rows;
}

/**
 * Sets the status of one or many books in a single statement. Books already in that
 * status are left alone, so `status_changed_at` records a real change. Returns how many
 * books changed.
 */
export async function setStatus(
  db: Queryable,
  bookIds: readonly number[],
  status: BookStatus,
): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE books SET status = $2, status_changed_at = now(),
       notify_pending = notify_pending AND $2 = 'new',
       notify_reason  = CASE WHEN $2 = 'new' THEN notify_reason END
     WHERE id = ANY($1::bigint[]) AND status <> $2`,
    [bookIds, status],
  );
  return rowCount ?? 0;
}

export interface Offer {
  source: SourceId;
  url: string;
  price: number | null;
  currency: string | null;
  priceEur: number | null;
  /** False once a complete search no longer returned it (unlisted offers spec). */
  listed: boolean;
}

/** A listener that found a book, with its price range. */
export interface BookListener {
  id: number;
  name: string;
  minPriceEur: number | null;
  maxPriceEur: number | null;
}

export interface BookListItem extends Book {
  /** Ordered by source. */
  offers: Offer[];
  /** The listeners that found the book, ordered by name. */
  listeners: BookListener[];
  series: BookSeries | null;
}

export interface BookSeries {
  id: number;
  name: string;
  part: number | null;
}

/** A book row `b` with its offers, listeners and series, as `BookListItem` expects them. */
const BOOK_LIST_COLUMNS = `b.*,
  COALESCE((
    SELECT json_agg(json_build_object(
             'source', o.source, 'url', o.url, 'price', o.price,
             'currency', o.currency, 'priceEur', o.price_eur,
             'listed', o.unlisted_at IS NULL
           ) ORDER BY o.source)
    FROM book_offers o WHERE o.book_id = b.id
  ), '[]') AS offers,
  COALESCE((
    SELECT json_agg(json_build_object(
             'id', l.id, 'name', l.name,
             'minPriceEur', l.min_price_eur, 'maxPriceEur', l.max_price_eur
           ) ORDER BY lower(l.name), l.id)
    FROM listener_books lb JOIN listeners l ON l.id = lb.listener_id
    WHERE lb.book_id = b.id
  ), '[]') AS listeners,
  (SELECT s.name FROM series s WHERE s.id = b.series_id) AS series_name`;

type BookListRow = BookRow & {
  offers: Offer[];
  listeners: BookListener[];
  series_name: string | null;
};

function toBookListItem(row: BookListRow): BookListItem {
  return {
    ...toBook(row),
    offers: row.offers,
    listeners: row.listeners,
    series:
      row.series_id !== null && row.series_name !== null
        ? { id: row.series_id, name: row.series_name, part: row.series_part }
        : null,
  };
}

export interface BookListFilter {
  status: BookStatus;
  listenerId?: number;
  seriesId?: number;
}

/**
 * The books in one status, optionally only those one listener found or in one series
 * (or both). Suggestions (`new`) are every book in that status, whatever its price, and
 * are ordered by when the book was first found; the other views by when the book was
 * last moved, newest first.
 */
export async function listBooks(
  db: Queryable,
  { status, listenerId, seriesId }: BookListFilter,
): Promise<BookListItem[]> {
  const { rows } = await db.query<BookListRow>(
    `SELECT ${BOOK_LIST_COLUMNS}
     FROM books b
     WHERE b.status = $1
       AND ($2::bigint IS NULL OR EXISTS (
         SELECT 1 FROM listener_books lb WHERE lb.book_id = b.id AND lb.listener_id = $2
       ))
       AND ($3::bigint IS NULL OR b.series_id = $3)
     ORDER BY CASE WHEN $1 = 'new' THEN b.first_seen_at ELSE b.status_changed_at END
                DESC NULLS LAST,
              b.id DESC`,
    [status, listenerId ?? null, seriesId ?? null],
  );
  return rows.map(toBookListItem);
}

/** Every book queued for the digest, on Suggestions or the reading list, newest first. */
export async function listQueuedBooks(db: Queryable): Promise<BookListItem[]> {
  const { rows } = await db.query<BookListRow>(
    `SELECT ${BOOK_LIST_COLUMNS}
     FROM books b
     WHERE b.notify_pending
     ORDER BY b.first_seen_at DESC, b.id DESC`,
  );
  return rows.map(toBookListItem);
}

/**
 * Every book in one series, in any status, last part first. Books without a part come
 * last, by title.
 */
export async function listSeriesBooks(db: Queryable, seriesId: number): Promise<BookListItem[]> {
  const { rows } = await db.query<BookListRow>(
    `SELECT ${BOOK_LIST_COLUMNS}
     FROM books b
     WHERE b.series_id = $1
     ORDER BY b.series_part DESC NULLS LAST, lower(b.title), b.id`,
    [seriesId],
  );
  return rows.map(toBookListItem);
}

export interface ListenerBook extends BookListItem {
  /** The listener found it during its seed, so it is no news to the user. */
  foundDuringSeed: boolean;
}

/**
 * Every book one listener found, in any status and in range or not, the most recently
 * found first.
 */
export async function listListenerBooks(
  db: Queryable,
  listenerId: number,
): Promise<ListenerBook[]> {
  const { rows } = await db.query<BookListRow & { found_during_seed: boolean }>(
    `SELECT ${BOOK_LIST_COLUMNS}, link.found_during_seed
     FROM listener_books link JOIN books b ON b.id = link.book_id
     WHERE link.listener_id = $1
     ORDER BY link.first_seen_at DESC, b.id DESC`,
    [listenerId],
  );
  return rows.map((row) => ({ ...toBookListItem(row), foundDuringSeed: row.found_during_seed }));
}

/** Takes books off the digest queue once a digest containing them went out. */
export async function markNotified(
  db: Queryable,
  bookIds: readonly number[],
  now: Date,
): Promise<void> {
  await db.query(
    `UPDATE books SET notify_pending = false, notify_reason = NULL, notified_at = $2
     WHERE id = ANY($1::bigint[])`,
    [bookIds, now],
  );
}

export interface OfferInput {
  bookId: number;
  source: SourceId;
  url: string;
  price: number | null;
  currency: string | null;
  priceEur: number | null;
  now: Date;
}

/**
 * One offer per book and source, updated in place with the latest URL and price. A search
 * returned it, so the store lists it again if it had stopped.
 */
export async function upsertOffer(db: Queryable, offer: OfferInput): Promise<void> {
  await db.query(
    `INSERT INTO book_offers
       (book_id, source, url, price, currency, price_eur, first_seen_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
     ON CONFLICT (book_id, source) DO UPDATE SET
       url = EXCLUDED.url,
       price = EXCLUDED.price,
       currency = EXCLUDED.currency,
       price_eur = EXCLUDED.price_eur,
       last_seen_at = EXCLUDED.last_seen_at,
       unlisted_at = NULL`,
    [offer.bookId, offer.source, offer.url, offer.price, offer.currency, offer.priceEur, offer.now],
  );
}

/** A book one listener found that a store still lists, as `isListenersBook` reads it. */
export interface ListedBook {
  bookId: number;
  authors: string[];
  language: string | null;
  format: string;
}

/** The books a listener found that the store has a listed offer for. */
export async function listListedBooks(
  db: Queryable,
  listenerId: number,
  source: SourceId,
): Promise<ListedBook[]> {
  const { rows } = await db.query<ListedBook>(
    `SELECT b.id AS "bookId", b.authors, b.language, b.format
     FROM listener_books lb
     JOIN books b ON b.id = lb.book_id
     JOIN book_offers o ON o.book_id = b.id AND o.source = $2
     WHERE lb.listener_id = $1 AND o.unlisted_at IS NULL`,
    [listenerId, source],
  );
  return rows;
}

/** Marks the books' offers at the store as no longer listed; a marked offer keeps its time. */
export async function markOffersUnlisted(
  db: Queryable,
  bookIds: readonly number[],
  source: SourceId,
  now: Date,
): Promise<void> {
  if (bookIds.length === 0) return;
  await db.query(
    `UPDATE book_offers SET unlisted_at = $3
     WHERE book_id = ANY($1::bigint[]) AND source = $2 AND unlisted_at IS NULL`,
    [bookIds, source, now],
  );
}

/**
 * Records that a listener found a book. The first link wins, so a book first found
 * during the seed stays `found_during_seed` when later watch runs see it again.
 */
export async function linkListenerBook(
  db: Queryable,
  link: { listenerId: number; bookId: number; foundDuringSeed: boolean; now: Date },
): Promise<void> {
  await db.query(
    `INSERT INTO listener_books (listener_id, book_id, found_during_seed, first_seen_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (listener_id, book_id) DO NOTHING`,
    [link.listenerId, link.bookId, link.foundDuringSeed, link.now],
  );
}
