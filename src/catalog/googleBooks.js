'use strict';
// Google Books API (primary catalogue) – https://developers.google.com/books/docs/v1/using
const config = require('../config');
const { Provider } = require('./provider');
const { parseYear, stripHtml, languageName, cleanIsbn } = require('../util');

const BASE = 'https://www.googleapis.com/books/v1/volumes';

const provider = new Provider('Google Books', {
  minIntervalMs: 120, // ≈8 requests/second ceiling from this server
  maxConcurrent: 4,
  maxQueue: 60,
  timeoutMs: config.externalTimeoutMs,
});

function withKey(params) {
  if (config.googleBooksApiKey) params.set('key', config.googleBooksApiKey);
  return params;
}

function secureImage(url) {
  if (!url) return null;
  return url.replace(/^http:\/\//, 'https://').replace('&edge=curl', '');
}

/** Converts a Google Books volume into the common BookRecord shape. Missing fields stay null. */
function normalizeVolume(v) {
  const vi = v.volumeInfo || {};
  const ids = vi.industryIdentifiers || [];
  const find = (t) => cleanIsbn((ids.find((i) => i.type === t) || {}).identifier);
  const img = vi.imageLinks || {};
  return {
    key: `google_books:${v.id}`,
    source: 'google_books',
    sourceLabel: 'Google Books',
    sourceId: v.id,
    title: vi.title || null,
    subtitle: vi.subtitle || null,
    authors: Array.isArray(vi.authors) ? vi.authors : [],
    publisher: vi.publisher || null,
    publishedDate: vi.publishedDate || null,
    publicationYear: parseYear(vi.publishedDate),
    firstPublishYear: null, // Google Books only reports the date of this particular edition
    isbn10: find('ISBN_10'),
    isbn13: find('ISBN_13'),
    otherIdentifiers: ids.filter((i) => !/^ISBN_1[03]$/.test(i.type)).map((i) => ({ type: i.type, value: i.identifier })),
    language: vi.language || null,
    languageName: languageName(vi.language),
    languages: vi.language ? [languageName(vi.language)] : [],
    edition: null, // Google Books does not expose an edition statement
    pageCount: vi.pageCount || null,
    description: stripHtml(vi.description),
    categories: Array.isArray(vi.categories) ? vi.categories : [],
    coverUrl: secureImage(img.extraLarge || img.large || img.medium || img.thumbnail || img.smallThumbnail),
    thumbnailUrl: secureImage(img.thumbnail || img.smallThumbnail),
    infoLink: vi.canonicalVolumeLink || vi.infoLink || `https://books.google.com/books?id=${encodeURIComponent(v.id)}`,
    workLink: null,
    googleVolumeId: v.id,
    olWorkKey: null,
    olEditionKey: null,
    editionCount: null,
    extra: {
      printType: vi.printType || null,
      maturityRating: vi.maturityRating || null,
      previewLink: vi.previewLink ? vi.previewLink.replace(/^http:/, 'https:') : null,
      apiRecord: `${BASE}/${encodeURIComponent(v.id)}`,
    },
  };
}

async function search({ query, page = 1, pageSize = 12, lang = null }) {
  const params = withKey(new URLSearchParams({
    q: query,
    startIndex: String((page - 1) * pageSize),
    maxResults: String(Math.min(40, pageSize)),
    printType: 'books',
  }));
  if (lang) params.set('langRestrict', lang);
  const data = await provider.getJson(`${BASE}?${params}`);
  const items = (data.items || []).map(normalizeVolume).filter((r) => r.title);
  return { total: Number(data.totalItems) || 0, items, url: `${BASE}?${params}`.replace(/key=[^&]+/, 'key=***') };
}

async function searchByIsbn(isbn) {
  const params = withKey(new URLSearchParams({ q: `isbn:${isbn}`, maxResults: '10' }));
  const data = await provider.getJson(`${BASE}?${params}`);
  return (data.items || []).map(normalizeVolume).filter((r) => r.title);
}

async function suggest(query) {
  const params = withKey(new URLSearchParams({ q: `intitle:${query}`, maxResults: '6', printType: 'books', fields: 'items(volumeInfo(title,authors,publishedDate))' }));
  const data = await provider.getJson(`${BASE}?${params}`);
  return (data.items || []).map((i) => ({
    title: i.volumeInfo?.title,
    author: (i.volumeInfo?.authors || [])[0] || null,
    year: parseYear(i.volumeInfo?.publishedDate),
  })).filter((s) => s.title);
}

async function getVolume(id) {
  const data = await provider.getJson(`${BASE}/${encodeURIComponent(id)}?${withKey(new URLSearchParams())}`, { allow404: true });
  return data ? normalizeVolume(data) : null;
}

module.exports = { search, searchByIsbn, suggest, getVolume, normalizeVolume, provider };
