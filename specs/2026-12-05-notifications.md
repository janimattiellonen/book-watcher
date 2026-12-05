# Spec: New-book and price-drop e-mails

Status: **Accepted** (2026-12-05)
Date: 2026-12-05
Builds on: [`2026-10-29-book-watcher.md`](2026-10-29-book-watcher.md),
[`2026-10-31-book-series.md`](2026-10-31-book-series.md) and
[`2026-11-02-published-year.md`](2026-11-02-published-year.md). It changes US-3, US-4,
US-5 and the 2026-10-29 decisions on price drops; everything else still applies.

## Objective

I want an e-mail whenever an author I follow has a new e-book, whatever it costs. The
price range only matters for deals: when a book I haven't read or rejected comes within
it, I want an e-mail about that too.

## Behaviour

### New books (changes US-3)

- On a watch run, a book never seen before that matches the listener's author, language
  and format is queued for the digest whatever its price, also when the price is
  unknown.
- A seed still queues nothing.

### Price drops (changes US-3 and the 2026-10-29 decisions)

- A watch run queues a known book as a price drop when all of these hold:
  - the book is `new` or `accepted` (Suggestions or Reading list), never `read` or
    `rejected`;
  - the result's price is within the range of the listener whose run found it;
  - before this result, the book had at least one known price and none of its known
    prices, on either store, was within that range.
- This happens every time the book comes back within range, so each sale is e-mailed.
  Rising out of the range sends nothing.
- If one store already sells the book within range, a drop at the other store sends
  nothing.
- Earlier prices are converted at the current `SEK_TO_EUR`, so changing the rate alone
  never counts as a drop.
- A book with no known price before doesn't count as a drop when a price appears.
- A listener with neither a minimum nor a maximum has no drops: every price is within
  its range.
- Getting cheaper within the range sends nothing.

### The queue

- A book is queued at most once at a time and keeps the reason it was first queued, so
  a new book that also drops in price before the digest is listed as new.
- Status changes affect the queue as before: changing a book to any status other than
  `new` takes it out of the queue.
- Switching to these rules queues nothing by itself. Books known today are only queued
  when their price later comes within range.

### Digest (changes US-5's content; its timing and rules don't change)

- The digest sends every queued book, `new` or `accepted`.
- It has a **New books** section and a **Price drops** section, each grouped by author
  as now. An empty section is left out.
- A price-drop entry shows the prices and links per store, as now, and the maximum
  price of the listener that found the book (of each, if several did).
- The subject counts both, leaving out a zero: "Book Watcher: 2 new books, 1 price
  drop".

### Website (changes US-4)

- **Suggestions** lists every `new` book, including those never seen within range
  (21 books in the development database on 2026-12-05).
- Suggestions are ordered by when the book was first found, newest first, and the card
  says "Found <date>" with that date.
- On Suggestions and the Reading list, a book with a known price but none within the
  range of any listener that found it gets an **Above your max** tag.
- The "Not in price range" label for `new` books goes away; they are all suggestions.

### Not changed

- Seeds, the digest's timing and catch-up, and `EMAIL_NOTIFICATIONS_ENABLED`.
- Series code never queues a book.
- `books.eligible_at` is still set the first time a book is seen within range, but
  nothing reads it any more. Dropping it is left for a later cleanup.

### Known limitation (resolved)

A store that stopped listing a book kept its last offer and price, and a price there
within range hid a later drop at the other store.
[`2026-12-05-unlisted-offers.md`](2026-12-05-unlisted-offers.md) resolves this: the
other store's price only counts in the price-drop rule while that store still lists the
book.

## Schema

One migration adds `books.notify_reason text`, checked to be `'new'` or `'price_drop'`,
and checks that it is set exactly when `notify_pending` is true. Books queued at
migration time get `'new'` (none in the development database on 2026-12-05). The down
migration drops the column and its checks.

## Docs

The main spec's US-3, US-5 and Resolved Decisions, and the README's "Adding an author"
section, point to this spec.

## Success criteria

1. The migration's down/up round trip works on `book_watcher_test`.
2. DB tests show that a watch run:
   - queues a new book above the maximum, and one with no price, as `new`;
   - queues nothing during a seed;
   - queues a `new` and an `accepted` book as `price_drop` when its price comes within
     range, but not a `read` or `rejected` one;
   - doesn't queue a book that the other store already sells within range;
   - queues a book again when, after a digest, it rises out of range and drops back;
   - doesn't queue a book because `SEK_TO_EUR` changed;
   - keeps the reason `new` for a queued new book whose price drops.
3. Unit tests show the digest's sections, subject and maximum price.
4. Suggestions lists a book never seen within range, with the Above your max tag.
5. `npm run check` and `npm run test:db` pass.
