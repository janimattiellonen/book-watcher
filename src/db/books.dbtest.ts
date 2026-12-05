import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import type { SearchResult } from '../sources/types.js';
import {
  type BookStatus,
  linkListenerBook,
  listBooks,
  listListenerBooks,
  listQueuedBooks,
  markNotified,
  markOffersUnlisted,
  setStatus,
  upsertFromResult,
  type UpsertOptions,
  upsertOffer,
} from './books.js';
import { createListener, deleteListener, type ListenerInput } from './listeners.js';
import { createTestPool, truncateAll } from './testPool.js';

const db = createTestPool();

afterAll(() => db.end());

beforeEach(() => truncateAll(db));

const now = new Date('2026-10-29T12:00:00Z');
const later = new Date('2026-10-30T12:00:00Z');

function result(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    source: 'bokus',
    title: 'I stundens hetta',
    authors: ['Viveca Sten'],
    isbn: '9789137138466',
    format: 'ebook',
    language: 'sv',
    price: 59,
    currency: 'SEK',
    url: 'https://www.bokus.com/bok/9789137138466/i-stundens-hetta/',
    coverUrl: null,
    series: null,
    publishedYear: null,
    ...overrides,
  };
}

const watchInRange: UpsertOptions = { inRange: true, notify: true, now };

const listenerInput: ListenerInput = {
  name: 'Viveca Sten',
  author: 'Viveca Sten',
  language: 'sv',
  format: 'ebook',
  minPriceEur: null,
  maxPriceEur: null,
  sources: ['adlibris', 'bokus'],
  enabled: true,
};

describe('upsertFromResult', () => {
  it('creates a book in range as eligible, queued as new on a watch run', async () => {
    const { book, created } = await upsertFromResult(db, result(), watchInRange);

    expect(created).toBe(true);
    expect(book).toMatchObject({
      dedupeKey: 'isbn:9789137138466',
      isbn: '9789137138466',
      status: 'new',
      firstSeenAt: now,
      eligibleAt: now,
      notifyPending: true,
      notifyReason: 'new',
    });
  });

  it('does not queue a book found during a seed', async () => {
    const { book } = await upsertFromResult(db, result(), { ...watchInRange, notify: false });
    expect(book).toMatchObject({ eligibleAt: now, notifyPending: false, notifyReason: null });
  });

  it('queues a new book out of range as new too, without making it eligible', async () => {
    const { book, created } = await upsertFromResult(db, result(), {
      ...watchInRange,
      inRange: false,
    });
    expect(created).toBe(true);
    expect(book).toMatchObject({ eligibleAt: null, notifyPending: true, notifyReason: 'new' });
  });

  it('queues a known book as a price drop, and makes it eligible', async () => {
    await upsertFromResult(db, result(), { ...watchInRange, inRange: false, notify: false });

    const drop = await upsertFromResult(db, result(), {
      ...watchInRange,
      priceDrop: true,
      now: later,
    });

    expect(drop.created).toBe(false);
    expect(drop.book).toMatchObject({
      eligibleAt: later,
      notifyPending: true,
      notifyReason: 'price_drop',
    });
  });

  it('queues a known book only for a price drop, and for each one', async () => {
    const { book } = await upsertFromResult(db, result(), watchInRange);
    await markNotified(db, [book.id], now);

    const seenAgain = await upsertFromResult(db, result(), { ...watchInRange, now: later });
    expect(seenAgain.book).toMatchObject({ notifyPending: false, notifyReason: null });

    const drop = await upsertFromResult(db, result(), { ...watchInRange, priceDrop: true });
    expect(drop.book).toMatchObject({ notifyPending: true, notifyReason: 'price_drop' });
  });

  it('queues a price drop on the reading list, but not on a read or rejected book', async () => {
    const isbns = { accepted: '9789137138461', read: '9789137138462', rejected: '9789137138463' };
    for (const [status, isbn] of Object.entries(isbns)) {
      const { book } = await upsertFromResult(db, result({ isbn }), {
        ...watchInRange,
        notify: false,
      });
      await setStatus(db, [book.id], status as BookStatus);
    }

    const queued = async (isbn: string) =>
      (await upsertFromResult(db, result({ isbn }), { ...watchInRange, priceDrop: true })).book;

    expect(await queued(isbns.accepted)).toMatchObject({ notifyReason: 'price_drop' });
    expect(await queued(isbns.read)).toMatchObject({ notifyPending: false });
    expect(await queued(isbns.rejected)).toMatchObject({ notifyPending: false });
  });

  it('does not queue a price drop during a seed', async () => {
    await upsertFromResult(db, result(), { ...watchInRange, inRange: false, notify: false });
    const { book } = await upsertFromResult(db, result(), {
      ...watchInRange,
      priceDrop: true,
      notify: false,
    });
    expect(book.notifyPending).toBe(false);
  });

  it('keeps the reason new for a queued book whose price drops', async () => {
    await upsertFromResult(db, result(), { ...watchInRange, inRange: false });
    const { book } = await upsertFromResult(db, result(), { ...watchInRange, priceDrop: true });
    expect(book).toMatchObject({ notifyPending: true, notifyReason: 'new' });
  });

  it('keeps the status and details of a known book, filling in only what was missing', async () => {
    const { book } = await upsertFromResult(db, result({ language: null }), watchInRange);
    await setStatus(db, [book.id], 'read');

    const { book: seenAgain } = await upsertFromResult(
      db,
      result({
        source: 'adlibris',
        title: 'I stundens hetta (e-bok)',
        coverUrl: 'https://example.com/cover.jpg',
      }),
      { ...watchInRange, now: later },
    );

    expect(seenAgain).toMatchObject({
      id: book.id,
      title: 'I stundens hetta',
      language: 'sv',
      coverUrl: 'https://example.com/cover.jpg',
      status: 'read',
      firstSeenAt: now,
    });
  });

  it('stores the year, takes a newer one, and keeps it when a result has none', async () => {
    const { book } = await upsertFromResult(db, result({ publishedYear: 2025 }), watchInRange);
    expect(book.publishedYear).toBe(2025);

    const corrected = await upsertFromResult(db, result({ publishedYear: 2026 }), watchInRange);
    expect(corrected.book.publishedYear).toBe(2026);

    const adlibris = result({ source: 'adlibris', publishedYear: null });
    const withoutYear = await upsertFromResult(db, adlibris, watchInRange);
    expect(withoutYear.book).toMatchObject({ id: book.id, publishedYear: 2026 });
  });

  it('deduplicates a book without an ISBN by authors, title and format', async () => {
    const first = await upsertFromResult(db, result({ isbn: null }), watchInRange);
    const second = await upsertFromResult(
      db,
      result({ isbn: null, source: 'adlibris', title: 'I Stundens Hetta' }),
      watchInRange,
    );
    expect(second).toMatchObject({ created: false, book: { id: first.book.id, isbn: null } });
  });
});

describe('upsertOffer', () => {
  it('gives one book found on two sources two offers', async () => {
    const fromBokus = await upsertFromResult(db, result(), watchInRange);
    const fromAdlibris = await upsertFromResult(db, result({ source: 'adlibris' }), watchInRange);
    expect(fromAdlibris.book.id).toBe(fromBokus.book.id);
    const bookId = fromBokus.book.id;

    await upsertOffer(db, {
      bookId,
      source: 'bokus',
      url: 'https://www.bokus.com/bok/9789137138466/',
      price: 59,
      currency: 'SEK',
      priceEur: 5.13,
      now,
    });
    await upsertOffer(db, {
      bookId,
      source: 'adlibris',
      url: 'https://www.adlibris.com/fi/kirja/i-stundens-hetta-9789137138466',
      price: 6.9,
      currency: 'EUR',
      priceEur: 6.9,
      now,
    });

    const { rows } = await db.query('SELECT count(*)::int AS n FROM books');
    expect(rows[0]).toEqual({ n: 1 });
    await linkListenerBook(db, {
      listenerId: (await createListener(db, listenerInput)).id,
      bookId,
      foundDuringSeed: false,
      now,
    });
    const [listed] = await listBooks(db, { status: 'new' });
    expect(listed.offers).toEqual([
      expect.objectContaining({ source: 'adlibris', price: 6.9, priceEur: 6.9, listed: true }),
      expect.objectContaining({
        source: 'bokus',
        price: 59,
        currency: 'SEK',
        priceEur: 5.13,
        listed: true,
      }),
    ]);

    await markOffersUnlisted(db, [bookId], 'bokus', later);
    const [afterMark] = await listBooks(db, { status: 'new' });
    expect(afterMark.offers.map(({ source, listed }) => ({ source, listed }))).toEqual([
      { source: 'adlibris', listed: true },
      { source: 'bokus', listed: false },
    ]);
  });

  it('updates the price and last seen time of an existing offer', async () => {
    const { book } = await upsertFromResult(db, result(), watchInRange);
    const offer = {
      bookId: book.id,
      source: 'bokus' as const,
      url: 'https://www.bokus.com/bok/9789137138466/',
      price: 59,
      currency: 'SEK',
      priceEur: 5.13,
      now,
    };
    await upsertOffer(db, offer);
    await upsertOffer(db, { ...offer, price: 49, priceEur: 4.26, now: later });

    const { rows } = await db.query(
      'SELECT price, price_eur, first_seen_at, last_seen_at FROM book_offers',
    );
    expect(rows).toEqual([{ price: 49, price_eur: 4.26, first_seen_at: now, last_seen_at: later }]);
  });
});

describe('linkListenerBook', () => {
  it('keeps the first link, so a seeded book stays found during the seed', async () => {
    const { id: listenerId } = await createListener(db, listenerInput);
    const { book } = await upsertFromResult(db, result(), { ...watchInRange, notify: false });

    await linkListenerBook(db, { listenerId, bookId: book.id, foundDuringSeed: true, now });
    await linkListenerBook(db, { listenerId, bookId: book.id, foundDuringSeed: false, now: later });

    const { rows } = await db.query('SELECT found_during_seed, first_seen_at FROM listener_books');
    expect(rows).toEqual([{ found_during_seed: true, first_seen_at: now }]);
  });
});

describe('setStatus', () => {
  it('moves several books in one call and stamps the change', async () => {
    const a = await upsertFromResult(db, result(), watchInRange);
    const b = await upsertFromResult(db, result({ isbn: '9789137138467' }), watchInRange);

    expect(await setStatus(db, [a.book.id, b.book.id], 'accepted')).toBe(2);

    const { rows } = await db.query<{ status: string; changed: boolean }>(
      "SELECT status, status_changed_at > now() - interval '1 minute' AS changed FROM books",
    );
    expect(rows).toEqual([
      { status: 'accepted', changed: true },
      { status: 'accepted', changed: true },
    ]);
  });

  it('takes a book off the queue when it leaves Suggestions', async () => {
    const kept = await upsertFromResult(db, result({ isbn: '9789137138461' }), watchInRange);
    const moved = await upsertFromResult(db, result({ isbn: '9789137138462' }), watchInRange);

    await setStatus(db, [moved.book.id], 'accepted');

    expect((await listQueuedBooks(db)).map((book) => book.id)).toEqual([kept.book.id]);
  });

  it('leaves books already in that status untouched', async () => {
    const { book } = await upsertFromResult(db, result(), watchInRange);
    expect(await setStatus(db, [book.id], 'new')).toBe(0);
    const { rows } = await db.query('SELECT status_changed_at FROM books');
    expect(rows).toEqual([{ status_changed_at: null }]);
  });

  it('lets a book move from any status to any other', async () => {
    const { book } = await upsertFromResult(db, result(), watchInRange);
    await setStatus(db, [book.id], 'rejected');
    expect(await setStatus(db, [book.id], 'new')).toBe(1);
  });
});

describe('listBooks', () => {
  it('lists every suggestion, in range or not, the most recently found first', async () => {
    const earlier = new Date('2026-10-28T12:00:00Z');
    const oldest = await upsertFromResult(db, result({ isbn: '9789137138461' }), {
      ...watchInRange,
      now: earlier,
    });
    const outOfRange = await upsertFromResult(db, result({ isbn: '9789137138462' }), {
      ...watchInRange,
      inRange: false,
      now: later,
    });
    const middle = await upsertFromResult(db, result({ isbn: '9789137138463' }), watchInRange);

    const ids = (await listBooks(db, { status: 'new' })).map((book) => book.id);

    expect(ids).toEqual([outOfRange.book.id, middle.book.id, oldest.book.id]);
  });

  it('lists the books in another status, with the listeners that found them', async () => {
    const listener = await createListener(db, listenerInput);
    const { book } = await upsertFromResult(db, result(), watchInRange);
    await linkListenerBook(db, {
      listenerId: listener.id,
      bookId: book.id,
      foundDuringSeed: true,
      now,
    });
    await setStatus(db, [book.id], 'accepted');

    expect(await listBooks(db, { status: 'new' })).toEqual([]);
    const [accepted] = await listBooks(db, { status: 'accepted' });
    expect(accepted).toMatchObject({
      id: book.id,
      status: 'accepted',
      offers: [],
      listeners: [{ id: listener.id, name: 'Viveca Sten', minPriceEur: null, maxPriceEur: null }],
    });
  });

  it('filters by listener', async () => {
    const sten = await createListener(db, listenerInput);
    const lindgren = await createListener(db, {
      ...listenerInput,
      name: 'Astrid Lindgren',
      author: 'Astrid Lindgren',
    });
    const stenBook = await upsertFromResult(db, result(), watchInRange);
    const lindgrenBook = await upsertFromResult(
      db,
      result({ isbn: '9789129688313', title: 'Mio, min Mio', authors: ['Astrid Lindgren'] }),
      watchInRange,
    );
    await linkListenerBook(db, {
      listenerId: sten.id,
      bookId: stenBook.book.id,
      foundDuringSeed: false,
      now,
    });
    await linkListenerBook(db, {
      listenerId: lindgren.id,
      bookId: lindgrenBook.book.id,
      foundDuringSeed: false,
      now,
    });

    const ids = (await listBooks(db, { status: 'new', listenerId: lindgren.id })).map(
      (book) => book.id,
    );

    expect(ids).toEqual([lindgrenBook.book.id]);
  });

  it('keeps a deleted listener’s books and their status', async () => {
    const listener = await createListener(db, listenerInput);
    const { book } = await upsertFromResult(db, result(), watchInRange);
    await linkListenerBook(db, {
      listenerId: listener.id,
      bookId: book.id,
      foundDuringSeed: true,
      now,
    });
    await setStatus(db, [book.id], 'read');

    await deleteListener(db, listener.id);

    const [read] = await listBooks(db, { status: 'read' });
    expect(read).toMatchObject({ id: book.id, listeners: [] });
  });
});

describe('listQueuedBooks', () => {
  it('lists the queued books on Suggestions and the reading list, with listener ranges', async () => {
    const listener = await createListener(db, { ...listenerInput, maxPriceEur: 14 });
    const fresh = await upsertFromResult(db, result({ isbn: '9789137138461' }), watchInRange);
    const accepted = await upsertFromResult(db, result({ isbn: '9789137138462' }), {
      ...watchInRange,
      notify: false,
    });
    await setStatus(db, [accepted.book.id], 'accepted');
    await upsertFromResult(db, result({ isbn: '9789137138462' }), {
      ...watchInRange,
      priceDrop: true,
    });
    await upsertFromResult(db, result({ isbn: '9789137138463' }), {
      ...watchInRange,
      notify: false,
    });
    await linkListenerBook(db, {
      listenerId: listener.id,
      bookId: fresh.book.id,
      foundDuringSeed: false,
      now,
    });

    const queued = await listQueuedBooks(db);

    // Found at the same time, so the later row comes first.
    expect(queued).toMatchObject([
      { id: accepted.book.id, status: 'accepted', notifyReason: 'price_drop' },
      {
        id: fresh.book.id,
        notifyReason: 'new',
        listeners: [{ id: listener.id, minPriceEur: null, maxPriceEur: 14 }],
      },
    ]);
  });
});

describe('listListenerBooks', () => {
  it('lists every book one listener found, in any status, newest first', async () => {
    const sten = await createListener(db, listenerInput);
    const other = await createListener(db, { ...listenerInput, name: 'Other', author: 'Other' });
    const seeded = await upsertFromResult(db, result(), { inRange: true, notify: false, now });
    const outOfRange = await upsertFromResult(
      db,
      result({ isbn: '9789137138473', title: 'Out of range' }),
      { inRange: false, notify: true, now: later },
    );
    const notSten = await upsertFromResult(
      db,
      result({ isbn: '9789129688313', title: 'Mio, min Mio' }),
      watchInRange,
    );
    await linkListenerBook(db, {
      listenerId: sten.id,
      bookId: seeded.book.id,
      foundDuringSeed: true,
      now,
    });
    await linkListenerBook(db, {
      listenerId: sten.id,
      bookId: outOfRange.book.id,
      foundDuringSeed: false,
      now: later,
    });
    await linkListenerBook(db, {
      listenerId: other.id,
      bookId: notSten.book.id,
      foundDuringSeed: false,
      now,
    });
    await setStatus(db, [seeded.book.id], 'read');

    const books = await listListenerBooks(db, sten.id);

    const asListed = [{ id: sten.id, name: 'Viveca Sten', minPriceEur: null, maxPriceEur: null }];
    expect(
      books.map((book) => [book.title, book.status, book.foundDuringSeed, book.listeners]),
    ).toEqual([
      ['Out of range', 'new', false, asListed],
      ['I stundens hetta', 'read', true, asListed],
    ]);
  });
});
