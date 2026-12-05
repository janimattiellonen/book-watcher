import { type Book, type BookListItem, BOOK_STATUSES, type BookStatus } from '../../src/db/books';
import { inPriceRange } from '../../src/watcher/matching';

export interface BookView {
  status: BookStatus;
  path: string;
  title: string;
  empty: string;
}

/** One page per book status (spec US-4). `books.tsx` serves all four. */
export const BOOK_VIEWS: readonly BookView[] = [
  {
    status: 'new',
    path: '/',
    title: 'Suggestions',
    empty: 'No suggestions. New books show up here when a listener finds them.',
  },
  {
    status: 'accepted',
    path: '/reading-list',
    title: 'Reading list',
    empty: 'Your reading list is empty.',
  },
  { status: 'read', path: '/read', title: 'Read', empty: 'No books marked as read.' },
  { status: 'rejected', path: '/rejected', title: 'Rejected', empty: 'No rejected books.' },
];

/**
 * The view for the `:view` route param; no param is the index, Suggestions. A param, not
 * the request URL, because data requests go to `/_root.data`-style URLs.
 */
export function viewForParam(param: string | undefined): BookView | undefined {
  return BOOK_VIEWS.find((view) => view.path === `/${param ?? ''}`);
}

/** The button that moves a book into each status. */
export const STATUS_ACTIONS: Record<BookStatus, string> = {
  new: 'Back to suggestions',
  accepted: 'Add to reading list',
  read: 'Mark as read',
  rejected: 'Reject',
};

/** Where a book is, for pages that list books in any status. */
export function bookStatusLabel(book: Pick<Book, 'status'>): string {
  switch (book.status) {
    case 'new':
      return 'Suggestion';
    case 'accepted':
      return 'On reading list';
    case 'read':
      return 'Read';
    case 'rejected':
      return 'Rejected';
  }
}

/**
 * Whether a book on Suggestions or the reading list costs more than its listeners want:
 * a store that still lists it has a known price, and no listed price is within the range
 * of any listener that found it (notifications and unlisted offers specs).
 */
export function isAboveMax(book: Pick<BookListItem, 'status' | 'offers' | 'listeners'>): boolean {
  if (book.status !== 'new' && book.status !== 'accepted') return false;
  const prices = book.offers
    .filter((offer) => offer.listed)
    .map((offer) => offer.priceEur)
    .filter((price) => price !== null);
  return (
    prices.length > 0 &&
    book.listeners.length > 0 &&
    !prices.some((price) =>
      book.listeners.some((listener) =>
        inPriceRange(price, listener.minPriceEur, listener.maxPriceEur),
      ),
    )
  );
}

/** `?listener=<id>`; anything else means no filter. */
export const parseListenerFilter = (searchParams: URLSearchParams) =>
  parseIdFilter(searchParams, 'listener');

/** `?series=<id>`; anything else means no filter. */
export const parseSeriesFilter = (searchParams: URLSearchParams) =>
  parseIdFilter(searchParams, 'series');

/**
 * A row id from a URL: plain digits that a JS number holds exactly. A longer one is out of
 * range for Postgres's bigint, so querying it would be a 500 rather than a 404.
 */
export function parseRowId(value: string | null | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : undefined;
}

function parseIdFilter(searchParams: URLSearchParams, name: string): number | undefined {
  return parseRowId(searchParams.get(name));
}

export type StatusChange =
  | { ok: true; bookIds: number[]; status: BookStatus; redirectTo: string }
  | { ok: false; error: string };

const isBookStatus = (value: unknown): value is BookStatus =>
  BOOK_STATUSES.includes(value as BookStatus);

/**
 * A status change as posted by a book card (one `bookId`) or the bulk form (many). The
 * form says where to go back to; only same-site paths are followed. A bulk submit with
 * nothing ticked is no books, not an error: it changes nothing and goes back.
 */
export function parseStatusChange(formData: FormData): StatusChange {
  const status = formData.get('status');
  if (!isBookStatus(status)) return { ok: false, error: 'Unknown status' };

  const ids = formData.getAll('bookId');
  if (!ids.every((id) => typeof id === 'string' && /^\d+$/.test(id))) {
    return { ok: false, error: 'Bad book id' };
  }

  const back = formData.get('redirectTo');
  const redirectTo = localPath(back);
  return { ok: true, bookIds: ids.map(Number), status, redirectTo };
}

/** Resolve against a dummy origin the way a browser would; keep the path only if the origin holds. */
function localPath(value: FormDataEntryValue | null): string {
  if (typeof value !== 'string' || !value.startsWith('/')) return '/';
  try {
    const base = 'http://local.invalid';
    const url = new URL(value, base);
    return url.origin === base ? url.pathname + url.search : '/';
  } catch {
    return '/';
  }
}
