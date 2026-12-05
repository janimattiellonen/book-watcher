import { Fragment, type ReactNode } from 'react';
import { Link } from 'react-router';

import type { BookListItem } from '../../src/db/books';
import { formatOffer } from '../../src/notifications/digest';
import { SOURCE_LABELS } from '../../src/sources/types';
import { isAboveMax } from '../lib/bookViews';
import { partLabel } from '../lib/seriesGroups';

const date = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium' });

/**
 * One book: cover, title, authors, its series, a price and link per store, and the
 * listeners that found it. A book sold by both stores is one card with two offers. A book
 * on Suggestions or the reading list priced above its listeners' range is tagged.
 * `children` holds the card's controls.
 */
export function BookCard({
  book,
  dateLabel,
  children,
}: {
  book: BookListItem;
  /** E.g. "Found 29 Oct 2026". */
  dateLabel: string | null;
  children?: ReactNode;
}) {
  return (
    <article className="flex gap-4 border-b border-gray-100 py-4 dark:border-gray-900">
      <div className="h-28 w-20 shrink-0 overflow-hidden rounded bg-gray-100 dark:bg-gray-800">
        {book.coverUrl ? (
          <img src={book.coverUrl} alt="" loading="lazy" className="h-full w-full object-cover" />
        ) : null}
      </div>
      <div className="min-w-0 flex-1">
        <h2 className="font-medium text-gray-900 dark:text-gray-100">{book.title}</h2>
        <p className="text-sm text-gray-600 dark:text-gray-400">{book.authors.join(', ')}</p>
        {book.series ? (
          <p className="text-sm text-gray-600 dark:text-gray-400">
            {book.series.part === null ? null : `${partLabel(book.series.part)} · `}
            <Link to={`/series/${book.series.id}`} className="hover:underline">
              {book.series.name}
            </Link>
          </p>
        ) : null}
        <ul className="mt-1 space-y-0.5 text-sm">
          {book.offers.map((offer) => (
            <li key={offer.source}>
              <a
                href={offer.url}
                target="_blank"
                rel="noreferrer"
                className="text-blue-600 hover:underline dark:text-blue-400"
              >
                {SOURCE_LABELS[offer.source]}
              </a>
              <span className="text-gray-900 dark:text-gray-100">: {formatOffer(offer)}</span>
            </li>
          ))}
        </ul>
        {isAboveMax(book) ? (
          <p className="mt-1">
            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">
              Above your max
            </span>
          </p>
        ) : null}
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
          {[
            book.listeners.length > 0
              ? book.listeners.map((listener, index) => (
                  <Fragment key={listener.id}>
                    {index > 0 ? ', ' : null}
                    <Link to={`/listeners/${listener.id}`} className="hover:underline">
                      {listener.name}
                    </Link>
                  </Fragment>
                ))
              : null,
            book.publishedYear ? `Published ${book.publishedYear}` : null,
            dateLabel,
          ]
            .filter(Boolean)
            .map((part, index) => (
              <Fragment key={index}>
                {index > 0 ? ' · ' : null}
                {part}
              </Fragment>
            ))}
        </p>
        {children ? <div className="mt-2">{children}</div> : null}
      </div>
    </article>
  );
}

export const formatDate = (value: Date) => date.format(value);
