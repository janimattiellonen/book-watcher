import { describe, expect, it } from 'vitest';

import type { Offer } from '../db/books';
import { buildDigest } from './digest';

const bokus = (price: number, url: string): Offer => ({
  source: 'bokus',
  url,
  price,
  currency: 'SEK',
  priceEur: Math.round(price * 0.087 * 100) / 100,
  listed: true,
});
const adlibris = (price: number, url: string): Offer => ({
  source: 'adlibris',
  url,
  price,
  currency: 'EUR',
  priceEur: price,
  listed: true,
});

const listeners = [{ maxPriceEur: 14 }];

const books = [
  {
    title: 'Ö-titel',
    authors: ['Viveca Sten'],
    offers: [bokus(59, 'https://www.bokus.com/bok/1/')],
    notifyReason: 'new' as const,
    listeners,
  },
  {
    title: 'Kvinnorna på Ensamheten',
    authors: ['Heikki Hietala'],
    offers: [adlibris(6.99, 'https://www.adlibris.com/fi/kirja/a')],
    notifyReason: 'new' as const,
    listeners,
  },
  {
    title: 'I stundens hetta',
    authors: ['Viveca Sten'],
    offers: [
      adlibris(7.49, 'https://www.adlibris.com/fi/kirja/b'),
      bokus(79, 'https://www.bokus.com/bok/2/'),
    ],
    notifyReason: 'new' as const,
    listeners,
  },
];

const drop = {
  title: 'Kalla handen',
  authors: ['Viveca Sten'],
  offers: [bokus(149, 'https://www.bokus.com/bok/3/')],
  notifyReason: 'price_drop' as const,
  listeners,
};

describe('buildDigest', () => {
  it('counts the new books and the price drops in the subject, leaving out a zero', () => {
    expect(buildDigest(books).subject).toBe('Book Watcher: 3 new books');
    expect(buildDigest(books.slice(0, 1)).subject).toBe('Book Watcher: 1 new book');
    expect(buildDigest([...books, drop]).subject).toBe('Book Watcher: 3 new books, 1 price drop');
    expect(buildDigest([drop, { ...drop, title: 'Andra' }]).subject).toBe(
      'Book Watcher: 2 price drops',
    );
  });

  it('lists books by author, with the price and link per source and a link to the site', () => {
    expect(buildDigest(books).text).toBe(
      [
        'New books',
        '',
        'Heikki Hietala',
        '  Kvinnorna på Ensamheten',
        '    Adlibris: 6.99 €  https://www.adlibris.com/fi/kirja/a',
        '',
        'Viveca Sten',
        '  I stundens hetta',
        '    Adlibris: 7.49 €  https://www.adlibris.com/fi/kirja/b',
        '    Bokus: 79.00 SEK (6.87 €)  https://www.bokus.com/bok/2/',
        '  Ö-titel',
        '    Bokus: 59.00 SEK (5.13 €)  https://www.bokus.com/bok/1/',
        '',
        'Review them at http://localhost:3192',
      ].join('\n'),
    );
  });

  it('labels an offer the store no longer lists', () => {
    const digest = buildDigest([
      {
        ...books[0],
        offers: [
          adlibris(6.99, 'https://www.adlibris.com/fi/kirja/a'),
          { ...bokus(59, 'https://www.bokus.com/bok/1/'), listed: false },
        ],
      },
    ]);

    expect(digest.text).toContain(
      '    Adlibris: 6.99 €  https://www.adlibris.com/fi/kirja/a\n' +
        '    Bokus: 59.00 SEK (5.13 €) · No longer listed  https://www.bokus.com/bok/1/',
    );
    expect(digest.html).toContain(
      '<a href="https://www.bokus.com/bok/1/">Bokus</a>: 59.00 SEK (5.13 €) · No longer listed',
    );
  });

  it('puts price drops in their own section, with the maximum price of the listeners', () => {
    const twoListeners = {
      ...drop,
      title: 'Andra',
      listeners: [{ maxPriceEur: 20 }, { maxPriceEur: 14 }, { maxPriceEur: null }],
    };
    expect(buildDigest([books[1], drop, twoListeners]).text).toBe(
      [
        'New books',
        '',
        'Heikki Hietala',
        '  Kvinnorna på Ensamheten',
        '    Adlibris: 6.99 €  https://www.adlibris.com/fi/kirja/a',
        '',
        'Price drops',
        '',
        'Viveca Sten',
        '  Andra (your max 14.00 € / 20.00 €)',
        '    Bokus: 149.00 SEK (12.96 €)  https://www.bokus.com/bok/3/',
        '  Kalla handen (your max 14.00 €)',
        '    Bokus: 149.00 SEK (12.96 €)  https://www.bokus.com/bok/3/',
        '',
        'Review them at http://localhost:3192',
      ].join('\n'),
    );

    const { html } = buildDigest([drop]);
    expect(html).not.toContain('New books');
    expect(html).toContain('<h2>Price drops</h2>');
    expect(html).toContain('<strong>Kalla handen</strong> (your max 14.00 €)<br>');
  });

  it('escapes store text in the HTML', () => {
    const { html } = buildDigest([
      {
        title: 'Love & <Death>',
        authors: ['A "Quoted" Author'],
        offers: [adlibris(5, 'https://example.com/?a=1&b=2')],
        notifyReason: 'new',
        listeners,
      },
    ]);
    expect(html).toContain('<strong>Love &amp; &lt;Death&gt;</strong>');
    expect(html).toContain('<h3>A &quot;Quoted&quot; Author</h3>');
    expect(html).toContain('<a href="https://example.com/?a=1&amp;b=2">Adlibris</a>: 5.00 €');
    expect(html).toContain('<a href="http://localhost:3192">');
  });
});
