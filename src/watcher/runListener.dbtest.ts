import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { listBooks, markNotified, setStatus } from '../db/books.js';
import {
  createListener,
  getListener,
  type Listener,
  type ListenerInput,
  updateListener,
} from '../db/listeners.js';
import { listRecentRuns } from '../db/runs.js';
import { createTestPool, truncateAll } from '../db/testPool.js';
import { BlockedError, type SearchResult, type SourceId } from '../sources/types.js';
import { type RunDeps, runListener, type SourceSearchResult } from './runListener.js';

const db = createTestPool();

afterAll(() => db.end());

beforeEach(() => truncateAll(db));

const seedTime = new Date('2026-10-29T12:00:00Z');
const watchTime = new Date('2026-10-30T12:00:00Z');

const listenerInput: ListenerInput = {
  name: 'Viveca Sten',
  author: 'Viveca Sten',
  language: 'sv',
  format: 'ebook',
  minPriceEur: null,
  maxPriceEur: 10,
  sources: ['bokus', 'adlibris'],
  enabled: true,
};

function book(isbn: string, overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    source: 'bokus',
    title: `Book ${isbn.slice(-3)}`,
    authors: ['Viveca Sten'],
    isbn,
    format: 'ebook',
    language: 'sv',
    price: 59, // 5.13 EUR at the test rate
    currency: 'SEK',
    url: `https://www.bokus.com/bok/${isbn}/`,
    coverUrl: null,
    series: null,
    publishedYear: null,
    ...overrides,
  };
}

function adlibris(isbn: string, overrides: Partial<SearchResult> = {}): SearchResult {
  return book(isbn, {
    source: 'adlibris',
    language: null,
    price: 6.99,
    currency: 'EUR',
    url: `https://www.adlibris.com/fi/kirja/book-${isbn}`,
    ...overrides,
  });
}

/** A search that stopped at the page limit with more results left. */
interface PageLimited {
  pageLimited: SearchResult[];
}

type FakeSource = SearchResult[] | Error | PageLimited;

/** Runs a listener against fake sources, at a fixed time, recording the searches made. */
async function run(
  listener: Listener,
  fakes: Partial<Record<SourceId, FakeSource>>,
  now = seedTime,
  sekToEur = 0.087,
) {
  const searched: SourceId[] = [];
  const log: string[] = [];
  let pauses = 0;
  const deps: RunDeps = {
    db,
    search: (source): Promise<SourceSearchResult> => {
      searched.push(source);
      const fake = fakes[source] ?? [];
      if (fake instanceof Error) return Promise.reject(fake);
      return Promise.resolve(
        Array.isArray(fake)
          ? { results: fake, truncated: false }
          : { results: fake.pageLimited, truncated: true },
      );
    },
    now: () => now,
    pause: () => {
      pauses++;
      return Promise.resolve();
    },
    sekToEur,
    log: (message) => log.push(message),
    // The series lookups have their own tests; these runs don't make any.
    loadBookPage: () => Promise.reject(new Error('no book pages in these tests')),
    maxSeriesLookups: 0,
  };
  const summary = await runListener(deps, listener);
  return { summary, searched, log, pauses };
}

async function reload(listener: Listener): Promise<Listener> {
  const reloaded = await getListener(db, listener.id);
  if (!reloaded) throw new Error('listener vanished');
  return reloaded;
}

async function allBooks() {
  const { rows } = await db.query<{
    isbn: string;
    status: string;
    notify_pending: boolean;
    notify_reason: string | null;
    eligible_at: Date | null;
  }>('SELECT isbn, status, notify_pending, notify_reason, eligible_at FROM books ORDER BY isbn');
  return rows;
}

/** The digest's effect on the queue, as `sendDailyDigest` leaves it. */
async function digestSent() {
  const { rows } = await db.query<{ id: number }>('SELECT id FROM books WHERE notify_pending');
  await markNotified(
    db,
    rows.map((row) => row.id),
    watchTime,
  );
}

async function queued() {
  return (await allBooks())
    .filter((row) => row.notify_pending)
    .map(({ isbn, notify_reason }) => ({ isbn, notify_reason }));
}

describe('runListener: seed', () => {
  it('records every matching book silently and activates the listener', async () => {
    const listener = await createListener(db, listenerInput);

    const { summary, searched, pauses } = await run(listener, {
      bokus: [book('9789100000001'), book('9789100000002')],
      adlibris: [adlibris('9789100000001'), adlibris('9789100000003')],
    });

    expect(summary).toMatchObject({ kind: 'seed', activated: true });
    expect(searched).toEqual(['bokus', 'adlibris']);
    expect(pauses).toBe(1);

    const books = await allBooks();
    expect(books.map((row) => row.isbn)).toEqual([
      '9789100000001',
      '9789100000002',
      '9789100000003',
    ]);
    expect(books.every((row) => row.status === 'new' && !row.notify_pending)).toBe(true);

    const { rows: links } = await db.query<{ found_during_seed: boolean }>(
      'SELECT found_during_seed FROM listener_books WHERE listener_id = $1',
      [listener.id],
    );
    expect(links).toHaveLength(3);
    expect(links.every((link) => link.found_during_seed)).toBe(true);

    const [shared] = await listBooks(db, { status: 'new' }).then((items) =>
      items.filter((item) => item.isbn === '9789100000001'),
    );
    expect(shared.offers.map((offer) => offer.source)).toEqual(['adlibris', 'bokus']);
    expect(shared.offers.find((offer) => offer.source === 'bokus')?.priceEur).toBe(5.13);

    expect(await reload(listener)).toMatchObject({
      seedState: 'active',
      seededAt: seedTime,
      lastRunAt: seedTime,
    });
  });

  it('records one run per source with the result count and the new books', async () => {
    const listener = await createListener(db, listenerInput);

    await run(listener, {
      bokus: [book('9789100000001'), book('9789100000002', { authors: ['Camilla Sten'] })],
      adlibris: [adlibris('9789100000001')],
    });

    const runs = await listRecentRuns(db, { limit: 10 });
    expect(
      runs.map(({ source, kind, status, results, newBooks }) => ({
        source,
        kind,
        status,
        results,
        newBooks,
      })),
    ).toEqual(
      expect.arrayContaining([
        { source: 'bokus', kind: 'seed', status: 'ok', results: 2, newBooks: 1 },
        { source: 'adlibris', kind: 'seed', status: 'ok', results: 1, newBooks: 0 },
      ]),
    );
  });

  it('leaves the listener pending when one source fails, and records the error', async () => {
    const listener = await createListener(db, listenerInput);

    const { summary, log } = await run(listener, {
      bokus: [book('9789100000001')],
      adlibris: new BlockedError('Security checkpoint did not clear'),
    });

    expect(summary.activated).toBe(false);
    expect(summary.sources).toEqual([
      { source: 'bokus', status: 'ok', results: 1, newBooks: 1, error: null },
      {
        source: 'adlibris',
        status: 'failed',
        results: null,
        newBooks: null,
        error: 'BlockedError: Security checkpoint did not clear',
      },
    ]);
    expect(log).toEqual([
      'Viveca Sten / adlibris: failed, BlockedError: Security checkpoint did not clear',
    ]);
    expect(await reload(listener)).toMatchObject({
      seedState: 'pending',
      seededAt: null,
      lastRunAt: seedTime,
    });
    const [failed] = await listRecentRuns(db, { limit: 10 }).then((runs) =>
      runs.filter((r) => r.source === 'adlibris'),
    );
    expect(failed).toMatchObject({ status: 'failed', finishedAt: seedTime });
  });

  it('stores books outside the price range as suggestions, without queueing them', async () => {
    const listener = await createListener(db, { ...listenerInput, sources: ['bokus'] });

    await run(listener, { bokus: [book('9789100000001', { price: 199 })] });

    expect(await allBooks()).toMatchObject([
      { isbn: '9789100000001', eligible_at: null, notify_pending: false },
    ]);
    expect(await listBooks(db, { status: 'new' })).toHaveLength(1);
  });
});

describe('runListener: watch', () => {
  async function seeded(fakes: Partial<Record<SourceId, FakeSource>>) {
    const listener = await createListener(db, listenerInput);
    await run(listener, fakes);
    return reload(listener);
  }

  it('queues every new book whatever its price, and price drops, but not known books', async () => {
    const listener = await seeded({
      bokus: [book('9789100000001'), book('9789100000002', { price: 199 })],
      adlibris: [adlibris('9789100000001')],
    });

    const { summary } = await run(
      listener,
      {
        bokus: [
          book('9789100000001'),
          book('9789100000002'),
          book('9789100000003'),
          book('9789100000004', { price: 199 }),
          book('9789100000005', { price: null }),
        ],
        adlibris: [adlibris('9789100000001')],
      },
      watchTime,
    );

    expect(summary).toMatchObject({ kind: 'watch', activated: false });
    const status = 'new';
    expect(await allBooks()).toEqual([
      {
        isbn: '9789100000001',
        status,
        notify_pending: false,
        notify_reason: null,
        eligible_at: seedTime,
      },
      {
        isbn: '9789100000002',
        status,
        notify_pending: true,
        notify_reason: 'price_drop',
        eligible_at: watchTime,
      },
      {
        isbn: '9789100000003',
        status,
        notify_pending: true,
        notify_reason: 'new',
        eligible_at: watchTime,
      },
      {
        isbn: '9789100000004',
        status,
        notify_pending: true,
        notify_reason: 'new',
        eligible_at: null,
      },
      {
        isbn: '9789100000005',
        status,
        notify_pending: true,
        notify_reason: 'new',
        eligible_at: null,
      },
    ]);
    const { rows: links } = await db.query<{ found_during_seed: boolean }>(
      `SELECT found_during_seed FROM listener_books lb JOIN books b ON b.id = lb.book_id
       WHERE b.isbn = '9789100000003'`,
    );
    expect(links).toEqual([{ found_during_seed: false }]);
    expect((await reload(listener)).lastRunAt).toEqual(watchTime);
  });

  it('never changes a book status', async () => {
    const listener = await seeded({ bokus: [book('9789100000001')] });
    const [known] = await listBooks(db, { status: 'new' });
    await setStatus(db, [known.id], 'rejected');

    await run(listener, { bokus: [book('9789100000001', { price: 29 })] }, watchTime);

    expect(await allBooks()).toMatchObject([{ status: 'rejected', notify_pending: false }]);
  });

  it('queues a price drop on the reading list, but not on a read or rejected book', async () => {
    const isbns = ['9789100000001', '9789100000002', '9789100000003'];
    const listener = await seeded({ bokus: isbns.map((isbn) => book(isbn, { price: 199 })) });
    const { rows } = await db.query<{ id: number }>('SELECT id FROM books ORDER BY isbn');
    await setStatus(db, [rows[0].id], 'accepted');
    await setStatus(db, [rows[1].id], 'read');
    await setStatus(db, [rows[2].id], 'rejected');

    await run(listener, { bokus: isbns.map((isbn) => book(isbn)) }, watchTime);

    expect(await queued()).toEqual([{ isbn: isbns[0], notify_reason: 'price_drop' }]);
  });

  it('sends no drop when the other store already sells the book within range', async () => {
    const listener = await seeded({
      bokus: [book('9789100000001', { price: 199 })],
      adlibris: [adlibris('9789100000001')],
    });

    await run(
      listener,
      { bokus: [book('9789100000001')], adlibris: [adlibris('9789100000001')] },
      watchTime,
    );

    expect(await queued()).toEqual([]);
  });

  it('queues a book each time it comes back within range', async () => {
    const listener = await seeded({ bokus: [book('9789100000001', { price: 199 })] });
    const drop = { isbn: '9789100000001', notify_reason: 'price_drop' };

    await run(listener, { bokus: [book('9789100000001')] }, watchTime);
    expect(await queued()).toEqual([drop]);
    await digestSent();

    await run(listener, { bokus: [book('9789100000001', { price: 199 })] }, watchTime);
    expect(await queued()).toEqual([]);

    await run(listener, { bokus: [book('9789100000001')] }, watchTime);
    expect(await queued()).toEqual([drop]);
  });

  it('does not take a new SEK_TO_EUR rate for a price drop', async () => {
    // 120 SEK is 10.44 € at the seed's rate, above the 10 € maximum, and 9.60 € at 0.08.
    const listener = await seeded({ bokus: [book('9789100000001', { price: 120 })] });

    await run(listener, { bokus: [book('9789100000001', { price: 120 })] }, watchTime, 0.08);

    expect(await queued()).toEqual([]);
  });

  it('keeps the reason new for a queued new book whose price drops before the digest', async () => {
    const listener = await seeded({ bokus: [] });

    await run(listener, { bokus: [book('9789100000001', { price: 199 })] }, watchTime);
    await run(listener, { bokus: [book('9789100000001')] }, watchTime);

    expect(await queued()).toEqual([{ isbn: '9789100000001', notify_reason: 'new' }]);
  });

  it('marks a source suspicious when it returns nothing after earlier results, and writes nothing', async () => {
    const listener = await seeded({ bokus: [book('9789100000001')], adlibris: [] });

    const { summary } = await run(listener, { bokus: [], adlibris: [] }, watchTime);

    expect(summary.sources.map(({ source, status }) => ({ source, status }))).toEqual([
      { source: 'bokus', status: 'suspicious' },
      // Adlibris never had results for this listener, so an empty search is just empty.
      { source: 'adlibris', status: 'ok' },
    ]);
    expect(await allBooks()).toHaveLength(1);
    expect((await reload(listener)).lastRunAt).toEqual(watchTime);
  });

  it('updates the offer price of a known book', async () => {
    const listener = await seeded({ bokus: [book('9789100000001')] });

    await run(listener, { bokus: [book('9789100000001', { price: 49 })] }, watchTime);

    const { rows } = await db.query<{ price: number; last_seen_at: Date }>(
      'SELECT price, last_seen_at FROM book_offers',
    );
    expect(rows).toEqual([{ price: 49, last_seen_at: watchTime }]);
  });
});

describe('runListener: offers no longer listed', () => {
  const laterTime = new Date('2026-10-31T12:00:00Z');

  async function seeded(fakes: Partial<Record<SourceId, FakeSource>>) {
    const listener = await createListener(db, listenerInput);
    await run(listener, fakes);
    return reload(listener);
  }

  async function offers() {
    const { rows } = await db.query<{
      isbn: string;
      source: string;
      price: number | null;
      unlisted_at: Date | null;
    }>(
      `SELECT b.isbn, o.source, o.price, o.unlisted_at
       FROM book_offers o JOIN books b ON b.id = o.book_id
       ORDER BY b.isbn, o.source`,
    );
    return rows;
  }

  async function unlisted() {
    return (await offers())
      .filter((offer) => offer.unlisted_at !== null)
      .map(({ isbn, source, unlisted_at }) => ({ isbn, source, unlisted_at }));
  }

  it('marks a book a complete search did not return, and leaves its other store alone', async () => {
    const isbns = ['9789100000001', '9789100000002'];
    const listener = await seeded({
      bokus: isbns.map((isbn) => book(isbn)),
      adlibris: isbns.map((isbn) => adlibris(isbn)),
    });

    await run(
      listener,
      { bokus: [book(isbns[0])], adlibris: isbns.map((isbn) => adlibris(isbn)) },
      watchTime,
    );

    expect(await unlisted()).toEqual([{ isbn: isbns[1], source: 'bokus', unlisted_at: watchTime }]);
  });

  it('marks nothing after a page-limited, failed or suspicious search', async () => {
    const isbns = ['9789100000001', '9789100000002'];
    const listener = await seeded({ bokus: isbns.map((isbn) => book(isbn)) });

    await run(listener, { bokus: { pageLimited: [book(isbns[0])] } }, watchTime);
    await run(listener, { bokus: new BlockedError('checkpoint') }, watchTime);
    const { summary } = await run(listener, { bokus: [] }, watchTime);

    expect(summary.sources[0].status).toBe('suspicious');
    expect(await unlisted()).toEqual([]);
  });

  it('does not mark a book that no longer matches the listener', async () => {
    const seededListener = await seeded({ bokus: [book('9789100000001')] });
    const listener = await updateListener(db, seededListener.id, {
      ...listenerInput,
      author: 'Camilla Läckberg',
    });
    if (!listener) throw new Error('listener vanished');

    await run(
      listener,
      { bokus: [book('9789100000002', { authors: ['Camilla Läckberg'] })] },
      watchTime,
    );

    expect(await unlisted()).toEqual([]);
  });

  it('keeps the first mark on a later miss, and lists the offer again when it is back', async () => {
    const isbns = ['9789100000001', '9789100000002'];
    const listener = await seeded({ bokus: isbns.map((isbn) => book(isbn)) });

    await run(listener, { bokus: [book(isbns[0])] }, watchTime);
    await run(listener, { bokus: [book(isbns[0])] }, laterTime);
    expect(await unlisted()).toEqual([{ isbn: isbns[1], source: 'bokus', unlisted_at: watchTime }]);

    await run(listener, { bokus: [book(isbns[0]), book(isbns[1], { price: 49 })] }, laterTime);
    expect(await offers()).toMatchObject([
      { isbn: isbns[0], unlisted_at: null },
      { isbn: isbns[1], price: 49, unlisted_at: null },
    ]);
  });

  it('queues a drop at one store when the other no longer lists the book within range', async () => {
    const isbns = ['9789100000001', '9789100000002'];
    const listener = await seeded({
      bokus: [book(isbns[0], { price: 199 })],
      adlibris: isbns.map((isbn) => adlibris(isbn)),
    });

    await run(
      listener,
      { bokus: [book(isbns[0], { price: 199 })], adlibris: [adlibris(isbns[1])] },
      watchTime,
    );
    expect(await queued()).toEqual([]);

    await run(listener, { bokus: [book(isbns[0])], adlibris: [adlibris(isbns[1])] }, laterTime);
    expect(await queued()).toEqual([{ isbn: isbns[0], notify_reason: 'price_drop' }]);
  });

  it('does not queue a book that comes back to a store at its old price within range', async () => {
    const isbns = ['9789100000001', '9789100000002'];
    const aboveRange = adlibris(isbns[0], { price: 15 });
    const listener = await seeded({
      bokus: isbns.map((isbn) => book(isbn)),
      adlibris: [aboveRange],
    });

    await run(listener, { bokus: [book(isbns[1])], adlibris: [aboveRange] }, watchTime);
    await run(
      listener,
      { bokus: isbns.map((isbn) => book(isbn)), adlibris: [aboveRange] },
      laterTime,
    );

    expect(await queued()).toEqual([]);
  });
});

describe('runListener: failures', () => {
  it('rolls back a source whose writes fail, and still sets last_run_at', async () => {
    const listener = await createListener(db, { ...listenerInput, sources: ['bokus'] });

    // A source the offers table rejects stands in for any write failure mid-source.
    const { summary } = await run(listener, {
      bokus: [book('9789100000001'), book('9789100000002', { source: 'nope' as SourceId })],
    });

    expect(summary.sources).toMatchObject([{ source: 'bokus', status: 'failed', results: 2 }]);
    expect(await allBooks()).toEqual([]);
    expect(await reload(listener)).toMatchObject({ seedState: 'pending', lastRunAt: seedTime });
  });
});
