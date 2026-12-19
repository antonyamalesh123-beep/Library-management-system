'use strict';
// Global Book Finder: queries Google Books (primary) and Open Library (supplementary),
// merges and de-duplicates the genuine results, and caches everything.
const config = require('../config');
const google = require('./googleBooks');
const openLibrary = require('./openLibrary');
const { ExternalApiError } = require('./provider');
const { isbnVariants, normalizeText, HttpError } = require('../util');

const PARTIAL_TTL = 2 * 60 * 1000; // re-try a failed source after 2 minutes

function sourceError(e) {
  if (e instanceof ExternalApiError) return { state: 'error', kind: e.kind, message: e.message };
  return { state: 'error', kind: 'internal', message: e.message || 'Unexpected error' };
}

function inYearRange(rec, from, to) {
  if (!from && !to) return true;
  const years = [rec.firstPublishYear, rec.publicationYear].filter(Boolean);
  if (!years.length) return false; // cannot be verified – excluded when a year filter is active
  return years.some((y) => (!from || y >= from) && (!to || y <= to));
}

function mergeResults(primary, secondary) {
  const out = [];
  const byIsbn = new Map();
  const add = (rec) => {
    const variants = isbnVariants(rec.isbn10, rec.isbn13);
    const dup = variants.map((v) => byIsbn.get(v)).find(Boolean);
    if (dup) {
      dup.alsoFoundIn = dup.alsoFoundIn || [];
      dup.alsoFoundIn.push({ source: rec.source, sourceLabel: rec.sourceLabel, sourceId: rec.sourceId, infoLink: rec.infoLink });
      // Fill gaps from the other catalogue without overwriting what the primary source provided.
      for (const f of ['firstPublishYear', 'olWorkKey', 'olEditionKey', 'editionCount']) if (dup[f] == null && rec[f] != null) dup[f] = rec[f];
      return;
    }
    variants.forEach((v) => byIsbn.set(v, rec));
    out.push(rec);
  };
  primary.forEach(add);
  secondary.forEach(add);
  return out;
}

function createDiscovery(cache) {
  const rememberRecords = (records) => {
    for (const r of records) cache.set(`record:${r.source}:${r.sourceId}`, r, config.recordCacheTtlMs);
  };

  /**
   * @param {{query:string,page?:number,lang?:string,yearFrom?:number,yearTo?:number,source?:'all'|'google_books'|'open_library'}} p
   */
  async function search(p) {
    const query = String(p.query || '').trim().replace(/\s+/g, ' ');
    if (query.length < 2) throw new HttpError(400, 'Please enter at least 2 characters of a book name.');
    if (query.length > 200) throw new HttpError(400, 'Search text is too long.');
    const page = Math.max(1, Math.min(50, Number(p.page) || 1));
    const source = ['google_books', 'open_library'].includes(p.source) ? p.source : 'all';
    const lang = p.lang || null;
    const yearFrom = p.yearFrom || null;
    const yearTo = p.yearTo || null;
    const pageSize = source === 'all' ? config.perSourcePageSize : config.perSourcePageSize * 2;
    const cacheKey = 'search:' + JSON.stringify([normalizeText(query), page, source, lang, yearFrom, yearTo, pageSize]);

    const { value, cached } = await cache.wrap(cacheKey, async () => {
      const sources = {
        google_books: { state: 'skipped', count: 0, total: 0 },
        open_library: { state: 'skipped', count: 0, total: 0 },
      };
      // Google Books is the primary catalogue: search it first, then call Open Library
      // to supplement results or take over when Google Books returns too few results or errors.
      const yearFiltered = Boolean(yearFrom || yearTo);
      const gbSize = yearFiltered ? Math.min(40, pageSize * 2) : pageSize;
      let gItems = [];
      let oItems = [];
      let gTotal = 0;
      let oTotal = 0;

      if (source !== 'open_library') {
        try {
          const gRes = await google.search({ query, page, pageSize: gbSize, lang });
          gItems = gRes.items.filter((r) => inYearRange(r, yearFrom, yearTo));
          gTotal = gRes.total;
          sources.google_books = { state: 'ok', role: 'primary', count: gItems.length, total: gTotal, request: gRes.url };
        } catch (err) {
          sources.google_books = { ...sourceError(err), role: 'primary', count: 0, total: 0 };
        }
      }

      if (source !== 'google_books') {
        const role = source === 'open_library' ? 'primary'
          : sources.google_books.state === 'error' ? 'fallback'
            : gItems.length < pageSize ? 'supplement_insufficient' : 'supplement';
        try {
          const oRes = await openLibrary.search({ query, page, pageSize, lang, yearFrom, yearTo });
          oItems = oRes.items;
          oTotal = oRes.total;
          sources.open_library = { state: 'ok', role, count: oItems.length, total: oTotal, request: oRes.url };
        } catch (err) {
          sources.open_library = { ...sourceError(err), role, count: 0, total: 0 };
        }
      }

      const states = Object.values(sources).filter((s) => s.state !== 'skipped');
      if (states.length && states.every((s) => s.state === 'error')) {
        const rateLimited = states.every((s) => s.kind === 'rate_limited');
        throw new HttpError(rateLimited ? 429 : 502, 'The external book catalogues could not be reached. Please retry in a moment.', { sources });
      }

      const items = mergeResults(gItems, oItems);
      rememberRecords(items);
      const hasMore = (sources.google_books.state === 'ok' && gTotal > page * (yearFiltered ? Math.min(40, pageSize * 2) : pageSize) && page * pageSize < 1000)
        || (sources.open_library.state === 'ok' && oTotal > page * pageSize);
      const value = {
        query, page, source, lang, yearFrom, yearTo, items, hasMore,
        totalEstimate: Math.max(gTotal, oTotal),
        sources,
        fetchedAt: new Date().toISOString(),
      };
      const partial = states.some((s) => s.state === 'error');
      return { value, ttlMs: partial ? PARTIAL_TTL : config.searchCacheTtlMs };
    });
    return { ...value, cached };
  }

  async function searchIsbn(isbn) {
    const { value, cached } = await cache.wrap(`isbn:${isbn}`, async () => {
      const [g, o] = await Promise.allSettled([google.searchByIsbn(isbn), openLibrary.searchByIsbn(isbn)]);
      const sources = {
        google_books: g.status === 'fulfilled' ? { state: 'ok', count: g.value.length } : sourceError(g.reason),
        open_library: o.status === 'fulfilled' ? { state: 'ok', count: o.value.length } : sourceError(o.reason),
      };
      if (g.status === 'rejected' && o.status === 'rejected') throw new HttpError(502, 'The external book catalogues could not be reached. Please retry in a moment.', { sources });
      const items = mergeResults(g.status === 'fulfilled' ? g.value : [], o.status === 'fulfilled' ? o.value : []);
      rememberRecords(items);
      const partial = g.status === 'rejected' || o.status === 'rejected';
      return { value: { query: isbn, isbn, page: 1, items, hasMore: false, totalEstimate: items.length, sources, fetchedAt: new Date().toISOString() }, ttlMs: partial ? PARTIAL_TTL : config.searchCacheTtlMs };
    });
    return { ...value, cached };
  }

  async function suggest(q) {
    const query = String(q || '').trim();
    if (query.length < 3) return [];
    const useGoogle = config.googleBooksApiKey && !google.provider.coolingDown();
    try {
      const { value } = await cache.wrap(`suggest:${useGoogle ? 'g' : 'o'}:${normalizeText(query)}`, async () => ({
        value: await (useGoogle ? google.suggest(query) : openLibrary.suggest(query)),
        ttlMs: 24 * 60 * 60 * 1000,
      }));
      return value;
    } catch {
      return []; // suggestions are best-effort
    }
  }

  /** Full record for the details page. Falls back to the cached search record if the live API fails. */
  async function details(source, sourceId) {
    if (!['google_books', 'open_library'].includes(source)) throw new HttpError(400, 'Unknown catalogue source.');
    if (!/^[A-Za-z0-9_-]{3,40}$/.test(sourceId)) throw new HttpError(400, 'Invalid catalogue identifier.');
    const searchRecord = cache.get(`record:${source}:${sourceId}`);
    try {
      const { value, cached } = await cache.wrap(`details:${source}:${sourceId}`, async () => {
        let result;
        if (source === 'google_books') {
          const record = await google.getVolume(sourceId);
          if (!record) throw new HttpError(404, 'This record was not found in Google Books.');
          result = { record, otherEditions: [] };
        } else {
          result = await openLibrary.getDetails(sourceId, (searchRecord && searchRecord.authors) || []);
          if (!result) throw new HttpError(404, 'This record was not found in Open Library.');
        }
        if (searchRecord && searchRecord.alsoFoundIn) result.record.alsoFoundIn = searchRecord.alsoFoundIn;
        rememberRecords([result.record, ...result.otherEditions]);
        return { value: { ...result, live: true }, ttlMs: config.detailsCacheTtlMs };
      });
      return { ...value, cached };
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) throw e;
      if (searchRecord) {
        return {
          record: searchRecord, otherEditions: [], live: false, cached: true,
          notice: `Live catalogue record could not be loaded (${e.message}). Showing the metadata returned by ${searchRecord.sourceLabel} in your search.`,
        };
      }
      if (e instanceof ExternalApiError) throw new HttpError(e.kind === 'rate_limited' ? 429 : 502, e.message);
      throw e;
    }
  }

  /** Metadata used when a librarian imports a book – always comes from the catalogue, never from the browser. */
  async function recordForImport(source, sourceId) {
    try {
      return (await details(source, sourceId)).record;
    } catch (e) {
      const rec = cache.get(`record:${source}:${sourceId}`);
      if (rec) return rec;
      throw e;
    }
  }

  function status() {
    return {
      google_books: { ...google.provider.status(), apiKeyConfigured: Boolean(config.googleBooksApiKey) },
      open_library: openLibrary.provider.status(),
      cache: cache.stats,
    };
  }

  return { search, searchIsbn, suggest, details, recordForImport, status };
}

module.exports = { createDiscovery, mergeResults, inYearRange };
