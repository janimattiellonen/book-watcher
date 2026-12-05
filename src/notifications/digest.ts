import type { BookListener, BookListItem, NotifyReason, Offer } from '../db/books.js';
import { SOURCE_LABELS } from '../sources/types.js';
import type { Email } from './mailer.js';

export const SITE_URL = 'http://localhost:3192';

type DigestBook = Pick<BookListItem, 'title' | 'authors' | 'offers' | 'notifyReason'> & {
  listeners: Pick<BookListener, 'maxPriceEur'>[];
};

/** The digest's sections, in order, and how the subject counts their books. */
const SECTIONS: readonly { reason: NotifyReason; title: string; one: string; many: string }[] = [
  { reason: 'new', title: 'New books', one: 'new book', many: 'new books' },
  { reason: 'price_drop', title: 'Price drops', one: 'price drop', many: 'price drops' },
];

/** The offer's price, with the euro conversion for a SEK price. */
function formatPrice(offer: Offer): string {
  if (offer.price === null) return 'price unknown';
  const original = `${offer.price.toFixed(2)} ${offer.currency === 'EUR' ? '€' : (offer.currency ?? '')}`;
  return offer.currency === 'EUR' || offer.priceEur === null
    ? original.trim()
    : `${original} (${offer.priceEur.toFixed(2)} €)`;
}

/** The offer's price, and a note if the store no longer lists it. Also used by the book cards. */
export function formatOffer(offer: Offer): string {
  return offer.listed ? formatPrice(offer) : `${formatPrice(offer)} · No longer listed`;
}

/** Books grouped by their author list, authors and titles in alphabetical order. */
function groupByAuthor(books: readonly DigestBook[]): [string, DigestBook[]][] {
  const groups = new Map<string, DigestBook[]>();
  for (const book of books) {
    const author = book.authors.join(', ');
    groups.set(author, [...(groups.get(author) ?? []), book]);
  }
  const compare = (a: string, b: string) => a.localeCompare(b, 'fi');
  return [...groups.entries()]
    .sort(([a], [b]) => compare(a, b))
    .map(([author, group]) => [author, group.sort((a, b) => compare(a.title, b.title))]);
}

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  );

/** A price drop's maximum price, of each listener that found it: " (your max 10.00 €)". */
function maxNote(book: DigestBook): string {
  if (book.notifyReason !== 'price_drop') return '';
  const maxima = [
    ...new Set(
      book.listeners.map((listener) => listener.maxPriceEur).filter((max) => max !== null),
    ),
  ].sort((a, b) => a - b);
  return maxima.length === 0
    ? ''
    : ` (your max ${maxima.map((max) => `${max.toFixed(2)} €`).join(' / ')})`;
}

/**
 * The daily digest of queued books: subject, plain text and HTML. New books and price
 * drops have their own sections, each grouped by author.
 */
export function buildDigest(books: readonly DigestBook[]): Email {
  // Only queued books reach the digest, and every queued book has a reason.
  const sections = SECTIONS.map(({ reason, title, one, many }) => {
    const inSection = books.filter((book) => (book.notifyReason ?? 'new') === reason);
    const count = `${inSection.length} ${inSection.length === 1 ? one : many}`;
    return { title, count, groups: groupByAuthor(inSection) };
  }).filter((section) => section.groups.length > 0);
  const subject = `Book Watcher: ${sections.map((section) => section.count).join(', ')}`;

  const text = [
    ...sections.flatMap(({ title, groups }) => [
      title,
      '',
      ...groups.flatMap(([author, group]) => [
        author,
        ...group.flatMap((book) => [
          `  ${book.title}${maxNote(book)}`,
          ...book.offers.map(
            (offer) => `    ${SOURCE_LABELS[offer.source]}: ${formatOffer(offer)}  ${offer.url}`,
          ),
        ]),
        '',
      ]),
    ]),
    `Review them at ${SITE_URL}`,
  ].join('\n');

  const html = [
    `<h1>${escapeHtml(subject)}</h1>`,
    ...sections.flatMap(({ title, groups }) => [
      `<h2>${title}</h2>`,
      ...groups.flatMap(([author, group]) => [
        `<h3>${escapeHtml(author)}</h3>`,
        '<ul>',
        ...group.map(
          (book) =>
            `<li><strong>${escapeHtml(book.title)}</strong>${escapeHtml(maxNote(book))}<br>` +
            book.offers
              .map(
                (offer) =>
                  `<a href="${escapeHtml(offer.url)}">${SOURCE_LABELS[offer.source]}</a>: ${escapeHtml(formatOffer(offer))}`,
              )
              .join('<br>') +
            '</li>',
        ),
        '</ul>',
      ]),
    ]),
    `<p><a href="${SITE_URL}">Review them in Book Watcher</a></p>`,
  ].join('\n');

  return { subject, text, html };
}
