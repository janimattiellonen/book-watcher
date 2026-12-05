# Spec: Offers a store no longer lists

Status: **Accepted** (2026-12-05)
Date: 2026-12-05
Builds on: [`2026-12-05-notifications.md`](2026-12-05-notifications.md). It changes that
spec's price-drop rule and resolves its known limitation; everything else still applies.

## Objective

When a store stops listing a book, its last price stays on record. If that price was
within range, it hides a real price drop at the other store, and I miss the sale. A
price should only count while the store still lists the book.

None of the 732 offers in the development database is affected yet: on 2026-12-05 every
one had been seen within the last two days, across 796 successful watch runs since
2026-11-01.

## Behaviour

### When an offer is no longer listed

- A search is **complete** when it succeeded (run status `ok`) and loaded every page,
  without stopping at `MAX_PAGES_PER_SEARCH`.
- After a complete search at a store, an offer there is marked no longer listed when
  all of these hold:
  - the book is one the listener found (`listener_books`);
  - the book still matches the listener's author, language and format, so editing a
    listener's author marks nothing;
  - the search didn't return the book. A result the run skips as not the listener's
    book doesn't count as returned.
- An offer keeps the time it was first marked for as long as it stays unlisted.
- A failed, suspicious or page-limited search marks nothing, so a store that is blocked
  or failing leaves its offers listed.
- When any search returns the book at that store again, the offer is listed again with
  its new price.

### Price drops (changes the notifications spec)

The notifications spec queues a known book as a price drop when "before this result, the
book had at least one known price and none of its known prices, on either store, was
within that range". The known prices are now:

- the result's own store's last price, whether that offer is listed or not, and
- the other store's price, only while its offer is listed.

So:

- A drop into range at one store counts when the other store has stopped listing the
  book at a price within range.
- A book that comes back to a store at its old price within range doesn't count: it was
  already that cheap there. Coming back cheaper, from a price above the range, counts as
  before.
- A book whose only earlier price is at the other store, which no longer lists it, has
  no known price. A price appearing at this store then doesn't count, as now.

### Website and digest

- An offer no longer listed still shows its store, link and last price, followed by
  **No longer listed**. This applies to the book cards in every view and to the digest.
- **Above your max** looks only at listed offers: a book is tagged when a listed offer
  has a known price and no listed price is within the range of any listener that found
  it. A book no store lists has no tag.
- A book's status and its place in the queue don't change when an offer stops being
  listed. A book no store lists stays where it is.

### Not changed

- `last_seen_at` still records the last time a search returned the offer.
- Seeds still queue nothing, and series code never reads offers.

### Known limitations

- A listener whose searches always stop at the page limit never marks its offers. The
  scheduler already logs this; raising `MAX_PAGES_PER_SEARCH` fixes it.
- A book whose listeners were all disabled or deleted is no longer searched, so its
  offers keep their last state.
- A store that returns fewer results than it has, without an error, marks the missing
  books. The next complete search lists them again.
- If one listener's search stops returning a book that another listener's search still
  returns at the same store, the offer flips between listed and not as the two run.
  Coming back at the same price is never a drop, so this sends no e-mail.

## Schema

One migration adds `book_offers.unlisted_at timestamptz`, null while the store lists the
book. Existing offers start listed. The down migration drops the column.

## Docs

- The notifications spec's "Known limitation" section points to this spec.
- The README's "Adding an author" section says that an offer a complete search no longer
  returns shows as "No longer listed" and stops hiding a drop at the other store.

## Success criteria

1. The migration's down/up round trip works on `book_watcher_test`.
2. DB tests show that a watch run:
   - marks a listener's book that a complete search didn't return as no longer listed
     at that store, and leaves its other store's offer alone;
   - marks nothing after a failed, suspicious or page-limited search;
   - doesn't mark a book that no longer matches the listener's author;
   - keeps the first mark's time on a later miss, and lists the offer again when a
     search returns it;
   - queues a book as `price_drop` when it drops into range at one store while the
     other store's offer within range is no longer listed;
   - doesn't queue a book that comes back to a store at its old price within range.
3. Unit tests show that Above your max ignores offers no longer listed, and that the
   digest labels them.
4. On the dev server, a card shows "No longer listed" for one offer marked for the
   check; the mark is cleared afterwards.
5. `npm run check` and `npm run test:db` pass.
