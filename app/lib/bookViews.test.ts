import { describe, expect, it } from 'vitest';

import type { BookListItem, Offer } from '../../src/db/books';
import {
  bookStatusLabel,
  isAboveMax,
  parseListenerFilter,
  parseSeriesFilter,
  parseStatusChange,
  viewForParam,
} from './bookViews';

function form(entries: [string, string][]): FormData {
  const formData = new FormData();
  for (const [name, value] of entries) formData.append(name, value);
  return formData;
}

describe('viewForParam', () => {
  it('maps each page to its status', () => {
    expect(viewForParam(undefined)?.status).toBe('new');
    expect(viewForParam('reading-list')?.status).toBe('accepted');
    expect(viewForParam('read')?.status).toBe('read');
    expect(viewForParam('rejected')?.status).toBe('rejected');
    expect(viewForParam('new')).toBeUndefined();
    expect(viewForParam('elsewhere')).toBeUndefined();
  });
});

describe('bookStatusLabel', () => {
  it('calls every new book a suggestion, whatever its price', () => {
    expect(bookStatusLabel({ status: 'new' })).toBe('Suggestion');
    expect(bookStatusLabel({ status: 'accepted' })).toBe('On reading list');
  });
});

describe('isAboveMax', () => {
  const offer = (priceEur: number | null, listed = true): Offer => ({
    source: 'adlibris',
    url: 'https://www.adlibris.com/fi/kirja/a',
    price: priceEur,
    currency: 'EUR',
    priceEur,
    listed,
  });
  const listener = (maxPriceEur: number | null, id = 1) => ({
    id,
    name: `Listener ${id}`,
    minPriceEur: null,
    maxPriceEur,
  });
  const book = (overrides: Partial<Pick<BookListItem, 'status' | 'offers' | 'listeners'>>) => ({
    status: 'new' as const,
    offers: [offer(15)],
    listeners: [listener(14)],
    ...overrides,
  });

  it('is true when no known price is within any listener’s range', () => {
    expect(isAboveMax(book({}))).toBe(true);
    expect(isAboveMax(book({ status: 'accepted', offers: [offer(15), offer(null)] }))).toBe(true);
  });

  it('is false when one store or one listener’s range fits', () => {
    expect(isAboveMax(book({ offers: [offer(15), offer(9)] }))).toBe(false);
    expect(isAboveMax(book({ listeners: [listener(14), listener(20, 2)] }))).toBe(false);
    expect(isAboveMax(book({ listeners: [listener(null)] }))).toBe(false);
  });

  it('is false without a known price or a listener', () => {
    expect(isAboveMax(book({ offers: [offer(null)] }))).toBe(false);
    expect(isAboveMax(book({ offers: [] }))).toBe(false);
    expect(isAboveMax(book({ listeners: [] }))).toBe(false);
  });

  it('looks only at offers the stores still list', () => {
    expect(isAboveMax(book({ offers: [offer(15), offer(9, false)] }))).toBe(true);
    expect(isAboveMax(book({ offers: [offer(15, false)] }))).toBe(false);
  });

  it('is false for read and rejected books', () => {
    expect(isAboveMax(book({ status: 'read' }))).toBe(false);
    expect(isAboveMax(book({ status: 'rejected' }))).toBe(false);
  });
});

describe('parseListenerFilter', () => {
  it('reads a listener id and ignores anything else', () => {
    expect(parseListenerFilter(new URLSearchParams('listener=12'))).toBe(12);
    expect(parseListenerFilter(new URLSearchParams('listener='))).toBeUndefined();
    expect(parseListenerFilter(new URLSearchParams('listener=1e3'))).toBeUndefined();
    expect(parseListenerFilter(new URLSearchParams(''))).toBeUndefined();
  });
});

describe('parseSeriesFilter', () => {
  it('reads a series id next to a listener id', () => {
    const params = new URLSearchParams('listener=12&series=3');
    expect(parseSeriesFilter(params)).toBe(3);
    expect(parseListenerFilter(params)).toBe(12);
    expect(parseSeriesFilter(new URLSearchParams('series=x'))).toBeUndefined();
  });

  it('ignores an id too large for a bigint, instead of sending it to the database', () => {
    expect(parseSeriesFilter(new URLSearchParams('series=100000000000000000000'))).toBeUndefined();
    expect(parseListenerFilter(new URLSearchParams('listener=9007199254740993'))).toBeUndefined();
    expect(parseSeriesFilter(new URLSearchParams('series=9007199254740991'))).toBe(
      9007199254740991,
    );
  });
});

describe('parseStatusChange', () => {
  it('reads one book from a card', () => {
    expect(
      parseStatusChange(
        form([
          ['bookId', '7'],
          ['status', 'accepted'],
          ['redirectTo', '/?listener=2'],
        ]),
      ),
    ).toEqual({ ok: true, bookIds: [7], status: 'accepted', redirectTo: '/?listener=2' });
  });

  it('reads many books from a bulk form', () => {
    const change = parseStatusChange(
      form([
        ['bookId', '1'],
        ['bookId', '2'],
        ['bookId', '3'],
        ['status', 'read'],
      ]),
    );
    expect(change).toMatchObject({ ok: true, bookIds: [1, 2, 3], status: 'read' });
  });

  it('reads no books as a change of nothing, back to the page', () => {
    expect(
      parseStatusChange(
        form([
          ['status', 'read'],
          ['redirectTo', '/listeners/2'],
        ]),
      ),
    ).toEqual({ ok: true, bookIds: [], status: 'read', redirectTo: '/listeners/2' });
  });

  it('refuses an unknown status and a bad id', () => {
    expect(parseStatusChange(form([['bookId', '1']])).ok).toBe(false);
    expect(
      parseStatusChange(
        form([
          ['bookId', '1'],
          ['status', 'deleted'],
        ]),
      ).ok,
    ).toBe(false);
    expect(
      parseStatusChange(
        form([
          ['bookId', '1; drop'],
          ['status', 'read'],
        ]),
      ).ok,
    ).toBe(false);
  });

  it('only goes back to a same-site path', () => {
    const redirectTo = (value: string) => {
      const change = parseStatusChange(
        form([
          ['bookId', '1'],
          ['status', 'read'],
          ['redirectTo', value],
        ]),
      );
      return change.ok ? change.redirectTo : null;
    };
    expect(redirectTo('/rejected')).toBe('/rejected');
    expect(redirectTo('https://example.com/')).toBe('/');
    expect(redirectTo('//example.com/')).toBe('/');
    expect(redirectTo('/\\evil.example')).toBe('/');
    expect(redirectTo('/\t/evil.example')).toBe('/');
    expect(redirectTo('/%5Cevil.example')).toBe('/%5Cevil.example');
    expect(redirectTo('/rejected?page=2')).toBe('/rejected?page=2');
  });
});
