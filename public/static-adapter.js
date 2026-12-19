'use strict';
/**
 * Browser-side static adapter for GitHub Pages hosting.
 * Runs Global Book Finder directly against Google Books & Open Library CORS APIs
 * and reads physical library holdings from ./data/inventory.json.
 * Backend-only actions (auth, circulation, writes) return an explicit 501 notice.
 */
(function (global) {
  const LANGUAGES = [
    ['en', 'eng', 'English'], ['ta', 'tam', 'Tamil'], ['hi', 'hin', 'Hindi'], ['ml', 'mal', 'Malayalam'],
    ['te', 'tel', 'Telugu'], ['kn', 'kan', 'Kannada'], ['bn', 'ben', 'Bengali'], ['mr', 'mar', 'Marathi'],
    ['gu', 'guj', 'Gujarati'], ['pa', 'pan', 'Punjabi'], ['ur', 'urd', 'Urdu'], ['sa', 'san', 'Sanskrit'],
    ['or', 'ori', 'Odia'], ['as', 'asm', 'Assamese'], ['ne', 'nep', 'Nepali'], ['si', 'sin', 'Sinhala'],
    ['fr', 'fre', 'French'], ['de', 'ger', 'German'], ['es', 'spa', 'Spanish'], ['it', 'ita', 'Italian'],
    ['pt', 'por', 'Portuguese'], ['ru', 'rus', 'Russian'], ['ja', 'jpn', 'Japanese'], ['zh', 'chi', 'Chinese'],
    ['ko', 'kor', 'Korean'], ['ar', 'ara', 'Arabic'], ['fa', 'per', 'Persian'], ['la', 'lat', 'Latin'],
    ['el', 'gre', 'Greek'], ['he', 'heb', 'Hebrew'], ['nl', 'dut', 'Dutch'], ['sv', 'swe', 'Swedish'],
    ['pl', 'pol', 'Polish'], ['tr', 'tur', 'Turkish'], ['id', 'ind', 'Indonesian'], ['ms', 'may', 'Malay'],
    ['th', 'tha', 'Thai'], ['vi', 'vie', 'Vietnamese'],
  ];
  const LANG_BY_ISO = new Map(LANGUAGES.map(([iso, marc, name]) => [iso, { iso, marc, name }]));
  const LANG_BY_MARC = new Map(LANGUAGES.map(([iso, marc, name]) => [marc, { iso, marc, name }]));
  LANG_BY_MARC.set('grc', { iso: 'el', marc: 'grc', name: 'Ancient Greek' });

  class StaticHttpError extends Error {
    constructor(status, message, details) {
      super(message);
      this.status = status;
      this.details = details;
    }
  }

  function cleanIsbn(v) {
    if (!v) return null;
    const s = String(v).toUpperCase().replace(/[^0-9X]/g, '');
    return s.length === 10 || s.length === 13 ? s : null;
  }
  function isValidIsbn10(s) {
    if (!/^\d{9}[\dX]$/.test(s)) return false;
    let sum = 0;
    for (let i = 0; i < 10; i++) sum += (s[i] === 'X' ? 10 : Number(s[i])) * (10 - i);
    return sum % 11 === 0;
  }
  function isValidIsbn13(s) {
    if (!/^\d{13}$/.test(s)) return false;
    let sum = 0;
    for (let i = 0; i < 13; i++) sum += Number(s[i]) * (i % 2 ? 3 : 1);
    return sum % 10 === 0;
  }
  function isbn10to13(s) {
    if (!s || s.length !== 10) return null;
    const core = '978' + s.slice(0, 9);
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += Number(core[i]) * (i % 2 ? 3 : 1);
    return core + ((10 - (sum % 10)) % 10);
  }
  function isbn13to10(s) {
    if (!s || s.length !== 13 || !s.startsWith('978')) return null;
    const core = s.slice(3, 12);
    let sum = 0;
    for (let i = 0; i < 9; i++) sum += Number(core[i]) * (10 - i);
    const check = (11 - (sum % 11)) % 11;
    return core + (check === 10 ? 'X' : String(check));
  }
  function isbnVariants(...values) {
    const out = new Set();
    for (const v of values.flat()) {
      const c = cleanIsbn(v);
      if (!c) continue;
      out.add(c);
      const other = c.length === 10 ? isbn10to13(c) : isbn13to10(c);
      if (other) out.add(other);
    }
    return [...out];
  }
  function looksLikeIsbn(q) {
    const c = cleanIsbn(q);
    if (!c || !/^[\d\-\sXx]+$/.test(String(q).trim())) return null;
    return (c.length === 10 && isValidIsbn10(c)) || (c.length === 13 && isValidIsbn13(c)) ? c : null;
  }
  function parseYear(v) {
    if (v === null || v === undefined) return null;
    const m = String(v).match(/(^|[^\d])(\d{3,4})([^\d]|$)/);
    if (!m) return null;
    const y = Number(m[2]);
    return y > 0 && y <= new Date().getFullYear() + 2 ? y : null;
  }
  function normalizeText(s) {
    return String(s || '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/&/g, ' and ')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  function normalizeTitle(s) {
    return normalizeText(String(s || '').split(/[:;(\[]/)[0]).replace(/^(the|a|an) /, '');
  }
  function stripHtml(s) {
    if (!s) return null;
    const doc = new DOMParser().parseFromString(String(s), 'text/html');
    const text = (doc.body.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
    return text || null;
  }
  function languageName(code) {
    if (!code) return null;
    const c = String(code).toLowerCase().replace('/languages/', '');
    const hit = LANG_BY_ISO.get(c) || LANG_BY_MARC.get(c) || LANG_BY_ISO.get(c.split('-')[0]);
    return hit ? hit.name : c;
  }
  function toMarc(iso) {
    return iso ? (LANG_BY_ISO.get(iso) || {}).marc || null : null;
  }

  // ------------------------------------------------------------------ inventory snapshot
  let inventoryPromise = null;
  async function loadInventory() {
    if (!inventoryPromise) {
      inventoryPromise = fetch('./data/inventory.json', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : { editions: [] }))
        .catch(() => ({ editions: [] }));
    }
    return inventoryPromise;
  }

  function identifiersFor(rec) {
    const ids = [];
    for (const v of isbnVariants(rec.isbn10, rec.isbn13)) ids.push(['isbn', v]);
    if (rec.googleVolumeId) ids.push(['google_volume', rec.googleVolumeId]);
    if (rec.olEditionKey) ids.push(['ol_edition', rec.olEditionKey]);
    if (rec.source && rec.sourceId) ids.push([`source:${rec.source}`, rec.sourceId]);
    for (const a of rec.alsoFoundIn || []) ids.push([`source:${a.source}`, a.sourceId]);
    return ids;
  }

  function sameAuthor(a, b) {
    const surnames = (list) => new Set((list || []).map((n) => normalizeText(n).split(' ').pop()).filter(Boolean));
    const A = surnames(a);
    const B = surnames(b);
    if (!A.size || !B.size) return true;
    return [...A].some((s) => B.has(s));
  }

  function availabilityFor(editions, rec) {
    for (const [t, v] of identifiersFor(rec)) {
      const hit = editions.find((e) => (e.identifiers || []).some((id) => id.type === t && id.value === v));
      if (hit) {
        if (hit.copies.available > 0) return { status: 'available', label: 'Available in Our Library', editionId: hit.id, copies: hit.copies };
        if (hit.copies.total > 0) return { status: 'all_issued', label: 'All Copies Currently Issued', detail: 'The library owns this edition but no copy is on the shelf right now.', editionId: hit.id, copies: hit.copies };
        return { status: 'not_available', label: 'Not Available in Our Library', detail: 'No circulating copies currently available.', editionId: hit.id, copies: hit.copies };
      }
    }
    const norm = normalizeTitle(rec.title);
    const similar = editions.filter((e) => {
      if (!e.copies || e.copies.total <= 0) return false;
      if (rec.olWorkKey && e.olWorkKey === rec.olWorkKey) return true;
      return norm && e.normalizedTitle === norm && sameAuthor(e.authors, rec.authors);
    });
    if (similar.length) {
      return {
        status: 'needs_verification',
        label: 'Availability needs verification',
        detail: 'We hold a book with a matching title/work, possibly a different edition.',
        candidates: similar.map((e) => ({ id: e.id, title: e.title, authors: e.authors, publisher: e.publisher, publicationYear: e.publicationYear, isbn13: e.isbn13, copies: e.copies })),
      };
    }
    return { status: 'not_available', label: 'Not Available in Our Library' };
  }

  // ------------------------------------------------------------------ external API clients
  const cache = new Map();
  const recordCache = new Map();

  async function fetchJson(url, name, timeoutMs = 15000, allow404 = false) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw Object.assign(new Error('You appear to be offline. Please reconnect and retry.'), { kind: 'network' });
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(url, { signal: ctrl.signal });
    } catch (e) {
      clearTimeout(timer);
      const kind = e.name === 'AbortError' ? 'timeout' : 'network';
      throw Object.assign(new Error(kind === 'timeout' ? `${name} timed out.` : `Could not reach ${name}.`), { kind });
    }
    clearTimeout(timer);
    if (allow404 && res.status === 404) return null;
    if (res.status === 429) throw Object.assign(new Error(`${name} is temporarily rate-limited.`), { kind: 'rate_limited' });
    if (!res.ok) throw Object.assign(new Error(`${name} returned HTTP ${res.status}.`), { kind: 'http' });
    return res.json();
  }

  // Google Books
  const GB_BASE = 'https://www.googleapis.com/books/v1/volumes';
  const secureImg = (u) => (u ? u.replace(/^http:\/\//, 'https://').replace('&edge=curl', '') : null);

  function normalizeGoogleVolume(v) {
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
      firstPublishYear: null,
      isbn10: find('ISBN_10'),
      isbn13: find('ISBN_13'),
      otherIdentifiers: ids.filter((i) => !/^ISBN_1[03]$/.test(i.type)).map((i) => ({ type: i.type, value: i.identifier })),
      language: vi.language || null,
      languageName: languageName(vi.language),
      languages: vi.language ? [languageName(vi.language)] : [],
      edition: null,
      pageCount: vi.pageCount || null,
      description: stripHtml(vi.description),
      categories: Array.isArray(vi.categories) ? vi.categories : [],
      coverUrl: secureImg(img.extraLarge || img.large || img.medium || img.thumbnail || img.smallThumbnail),
      thumbnailUrl: secureImg(img.thumbnail || img.smallThumbnail),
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
        apiRecord: `${GB_BASE}/${encodeURIComponent(v.id)}`,
      },
    };
  }

  async function gbSearch({ query, page = 1, pageSize = 12, lang = null }) {
    const params = new URLSearchParams({
      q: query,
      startIndex: String((page - 1) * pageSize),
      maxResults: String(Math.min(40, pageSize)),
      printType: 'books',
    });
    if (lang) params.set('langRestrict', lang);
    const data = await fetchJson(`${GB_BASE}?${params}`, 'Google Books', 12000);
    return { total: Number(data.totalItems) || 0, items: (data.items || []).map(normalizeGoogleVolume).filter((r) => r.title) };
  }

  // Open Library
  const OL_ORIGIN = 'https://openlibrary.org';
  const OL_FIELDS = 'key,title,subtitle,author_name,first_publish_year,language,cover_i,edition_count,subject,editions,editions.key,editions.title,editions.subtitle,editions.isbn,editions.publisher,editions.publish_date,editions.language,editions.cover_i';
  const olCover = (id, sz = 'L') => (id && Number(id) > 0 ? `https://covers.openlibrary.org/b/id/${id}-${sz}.jpg` : null);
  const stripKey = (k) => (k ? String(k).replace(/^\/(works|books|authors|languages)\//, '') : null);
  const textVal = (v) => (v == null ? null : typeof v === 'string' ? v : v.value || null);
  const first = (a) => (Array.isArray(a) && a.length ? a[0] : null);
  function splitIsbns(list) {
    const clean = (list || []).map(cleanIsbn).filter(Boolean);
    return { isbn13: clean.find((i) => i.length === 13) || null, isbn10: clean.find((i) => i.length === 10) || null };
  }

  function normalizeOlDoc(d) {
    const ed = d.editions && d.editions.docs && d.editions.docs[0];
    const workKey = stripKey(d.key);
    const editionKey = ed ? stripKey(ed.key) : null;
    const { isbn13, isbn10 } = splitIsbns(ed && ed.isbn);
    const langCode = (ed && first(ed.language)) || (d.language && d.language.length === 1 ? d.language[0] : null);
    const publishedDate = ed ? first(ed.publish_date) : null;
    return {
      key: `open_library:${editionKey || workKey}`,
      source: 'open_library',
      sourceLabel: 'Open Library',
      sourceId: editionKey || workKey,
      title: (ed && ed.title) || d.title || null,
      subtitle: (ed && ed.subtitle) || d.subtitle || null,
      authors: d.author_name || [],
      publisher: ed ? first(ed.publisher) : null,
      publishedDate,
      publicationYear: parseYear(publishedDate),
      firstPublishYear: d.first_publish_year || null,
      isbn10,
      isbn13,
      otherIdentifiers: [],
      language: langCode,
      languageName: languageName(langCode),
      languages: (d.language || []).map(languageName),
      edition: null,
      pageCount: null,
      description: null,
      categories: (d.subject || []).slice(0, 10),
      coverUrl: olCover((ed && ed.cover_i) || d.cover_i, 'L'),
      thumbnailUrl: olCover((ed && ed.cover_i) || d.cover_i, 'M'),
      infoLink: `${OL_ORIGIN}/${editionKey ? 'books/' + editionKey : 'works/' + workKey}`,
      workLink: workKey ? `${OL_ORIGIN}/works/${workKey}` : null,
      googleVolumeId: null,
      olWorkKey: workKey,
      olEditionKey: editionKey,
      editionCount: d.edition_count || null,
      extra: { apiRecord: `${OL_ORIGIN}/${editionKey ? 'books/' + editionKey : 'works/' + workKey}.json` },
    };
  }

  function normalizeOlEdition(ed, work = {}) {
    const editionKey = stripKey(ed.key);
    const workKey = stripKey(first(ed.works)?.key) || work.workKey || null;
    const isbn13 = cleanIsbn(first(ed.isbn_13));
    const isbn10 = cleanIsbn(first(ed.isbn_10));
    const langCode = stripKey(first(ed.languages)?.key);
    const ids = [];
    for (const [t, vals] of Object.entries(ed.identifiers || {})) for (const v of vals || []) ids.push({ type: t, value: v });
    for (const l of ed.lccn || []) ids.push({ type: 'lccn', value: l });
    for (const o of ed.oclc_numbers || []) ids.push({ type: 'oclc', value: o });
    return {
      key: `open_library:${editionKey}`,
      source: 'open_library',
      sourceLabel: 'Open Library',
      sourceId: editionKey,
      title: [ed.title_prefix, ed.title].filter(Boolean).join(' ') || work.title || null,
      subtitle: ed.subtitle || null,
      authors: work.authors && work.authors.length ? work.authors : [],
      publisher: first(ed.publishers),
      publishedDate: ed.publish_date || null,
      publicationYear: parseYear(ed.publish_date),
      firstPublishYear: work.firstPublishYear || null,
      isbn10,
      isbn13,
      otherIdentifiers: ids,
      language: langCode,
      languageName: languageName(langCode),
      languages: (ed.languages || []).map((l) => languageName(stripKey(l.key))),
      edition: ed.edition_name || null,
      pageCount: ed.number_of_pages || null,
      description: stripHtml(textVal(ed.description)) || work.description || null,
      categories: (ed.subjects && ed.subjects.length ? ed.subjects : work.subjects || []).slice(0, 12),
      coverUrl: olCover(first(ed.covers), 'L') || work.coverUrl || null,
      thumbnailUrl: olCover(first(ed.covers), 'M') || work.thumbnailUrl || null,
      infoLink: `${OL_ORIGIN}/books/${editionKey}`,
      workLink: workKey ? `${OL_ORIGIN}/works/${workKey}` : null,
      googleVolumeId: null,
      olWorkKey: workKey,
      olEditionKey: editionKey,
      editionCount: work.editionCount || null,
      extra: {
        publishers: ed.publishers || [],
        publishPlaces: ed.publish_places || [],
        physicalFormat: ed.physical_format || null,
        series: ed.series || [],
        byStatement: ed.by_statement || null,
        deweyDecimal: ed.dewey_decimal_class || [],
        lcClassification: ed.lc_classifications || [],
        notes: stripHtml(textVal(ed.notes)),
        apiRecord: `${OL_ORIGIN}/books/${editionKey}.json`,
      },
    };
  }

  async function olSearch({ query, page = 1, pageSize = 12, lang = null, yearFrom = null, yearTo = null }) {
    const params = new URLSearchParams({ title: query, page: String(page), limit: String(pageSize), fields: OL_FIELDS });
    const marc = toMarc(lang);
    if (marc) params.set('language', marc);
    if (yearFrom || yearTo) params.set('q', `first_publish_year:[${yearFrom || '*'} TO ${yearTo || '*'}]`);
    const data = await fetchJson(`${OL_ORIGIN}/search.json?${params}`, 'Open Library', 20000);
    return { total: Number(data.numFound ?? data.num_found) || 0, items: (data.docs || []).map(normalizeOlDoc).filter((r) => r.title) };
  }

  async function olDetails(sourceId, knownAuthors = []) {
    const isEdition = /M$/i.test(sourceId);
    let edition = null;
    let workKey = isEdition ? null : sourceId;
    if (isEdition) {
      edition = await fetchJson(`${OL_ORIGIN}/books/${encodeURIComponent(sourceId)}.json`, 'Open Library', 20000, true);
      if (!edition) return null;
      workKey = stripKey(first(edition.works)?.key);
    }
    const workJson = workKey ? await fetchJson(`${OL_ORIGIN}/works/${encodeURIComponent(workKey)}.json`, 'Open Library', 20000, true).catch(() => null) : null;
    if (!edition && !workJson) return null;

    let authors = knownAuthors;
    if (!authors.length) {
      const refs = (edition && edition.authors) || (workJson && workJson.authors) || [];
      const keys = refs.map((a) => stripKey((a.author || a).key)).filter(Boolean).slice(0, 4);
      const names = await Promise.all(keys.map((k) => fetchJson(`${OL_ORIGIN}/authors/${k}.json`, 'Open Library', 12000, true).then((a) => a && a.name).catch(() => null)));
      authors = names.filter(Boolean);
    }

    const editionsJson = workKey
      ? await fetchJson(`${OL_ORIGIN}/works/${encodeURIComponent(workKey)}/editions.json?limit=12`, 'Open Library', 15000, true).catch(() => null)
      : null;

    const work = {
      workKey,
      title: workJson && workJson.title,
      authors,
      firstPublishYear: parseYear(workJson && workJson.first_publish_date),
      description: stripHtml(textVal(workJson && workJson.description)),
      subjects: (workJson && workJson.subjects) || [],
      coverUrl: olCover(first(workJson && workJson.covers), 'L'),
      thumbnailUrl: olCover(first(workJson && workJson.covers), 'M'),
      editionCount: editionsJson ? editionsJson.size : null,
    };

    const otherEditions = ((editionsJson && editionsJson.entries) || [])
      .map((e) => normalizeOlEdition(e, work))
      .filter((e) => e.title && e.sourceId !== sourceId);

    const record = edition
      ? normalizeOlEdition(edition, work)
      : {
          key: `open_library:${workKey}`, source: 'open_library', sourceLabel: 'Open Library', sourceId: workKey,
          title: work.title, subtitle: (workJson && workJson.subtitle) || null, authors, publisher: null, publishedDate: null,
          publicationYear: null, firstPublishYear: work.firstPublishYear, isbn10: null, isbn13: null, otherIdentifiers: [],
          language: null, languageName: null, languages: [], edition: null, pageCount: null, description: work.description,
          categories: work.subjects.slice(0, 12), coverUrl: work.coverUrl, thumbnailUrl: work.thumbnailUrl,
          infoLink: `${OL_ORIGIN}/works/${workKey}`, workLink: `${OL_ORIGIN}/works/${workKey}`, googleVolumeId: null,
          olWorkKey: workKey, olEditionKey: null, editionCount: work.editionCount, extra: { apiRecord: `${OL_ORIGIN}/works/${workKey}.json` },
        };
    return { record, otherEditions };
  }

  function inYearRange(rec, from, to) {
    if (!from && !to) return true;
    const years = [rec.firstPublishYear, rec.publicationYear].filter(Boolean);
    if (!years.length) return false;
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
        for (const f of ['firstPublishYear', 'olWorkKey', 'olEditionKey', 'editionCount']) {
          if (dup[f] == null && rec[f] != null) dup[f] = rec[f];
        }
        return;
      }
      variants.forEach((v) => byIsbn.set(v, rec));
      out.push(rec);
    };
    primary.forEach(add);
    secondary.forEach(add);
    return out;
  }

  function rememberRecords(records) {
    for (const r of records) recordCache.set(`record:${r.source}:${r.sourceId}`, r);
  }

  function sourceError(e) {
    return { state: 'error', kind: e.kind || 'internal', message: e.message || 'Unexpected error' };
  }

  async function searchCatalog(query) {
    const q = String(query.q || '').trim().replace(/\s+/g, ' ');
    if (q.length < 2) throw new StaticHttpError(400, 'Please enter at least 2 characters of a book name.');
    if (q.length > 200) throw new StaticHttpError(400, 'Search text is too long.');
    const yearFrom = parseYear(query.yearFrom);
    const yearTo = parseYear(query.yearTo);
    if (yearFrom && yearTo && yearFrom > yearTo) throw new StaticHttpError(400, 'The "from" year must be before the "to" year.');

    const isbn = looksLikeIsbn(q);
    const page = Math.max(1, Math.min(50, Number(query.page) || 1));
    const source = ['google_books', 'open_library'].includes(query.source) ? query.source : 'all';
    const lang = query.lang && LANGUAGES.some(([iso]) => iso === query.lang) ? query.lang : null;
    const pageSize = source === 'all' ? 12 : 24;
    const cacheKey = isbn ? `isbn:${isbn}` : `search:${JSON.stringify([normalizeText(q), page, source, lang, yearFrom, yearTo, pageSize])}`;

    let result;
    let cached = false;
    if (cache.has(cacheKey)) {
      result = structuredClone(cache.get(cacheKey));
      cached = true;
    } else if (isbn) {
      const [g, o] = await Promise.allSettled([
        fetchJson(`${GB_BASE}?${new URLSearchParams({ q: `isbn:${isbn}`, maxResults: '10' })}`, 'Google Books', 12000)
          .then((d) => (d.items || []).map(normalizeGoogleVolume).filter((r) => r.title)),
        fetchJson(`${OL_ORIGIN}/search.json?${new URLSearchParams({ isbn, limit: '10', fields: OL_FIELDS })}`, 'Open Library', 20000)
          .then((d) => (d.docs || []).map(normalizeOlDoc).filter((r) => r.title)),
      ]);
      const sources = {
        google_books: g.status === 'fulfilled' ? { state: 'ok', count: g.value.length } : sourceError(g.reason),
        open_library: o.status === 'fulfilled' ? { state: 'ok', count: o.value.length } : sourceError(o.reason),
      };
      if (g.status === 'rejected' && o.status === 'rejected') {
        throw new StaticHttpError(502, 'The external book catalogues could not be reached. Please check your internet connection and retry.', { sources });
      }
      const items = mergeResults(g.status === 'fulfilled' ? g.value : [], o.status === 'fulfilled' ? o.value : []);
      rememberRecords(items);
      result = { query: isbn, isbn, page: 1, items, hasMore: false, totalEstimate: items.length, sources, fetchedAt: new Date().toISOString() };
      cache.set(cacheKey, structuredClone(result));
    } else {
      const sources = {
        google_books: { state: 'skipped', count: 0, total: 0 },
        open_library: { state: 'skipped', count: 0, total: 0 },
      };
      const yearFiltered = Boolean(yearFrom || yearTo);
      const gbSize = yearFiltered ? Math.min(40, pageSize * 2) : pageSize;
      let gItems = [];
      let oItems = [];
      let gTotal = 0;
      let oTotal = 0;

      if (source !== 'open_library') {
        try {
          const gRes = await gbSearch({ query: q, page, pageSize: gbSize, lang });
          gItems = gRes.items.filter((r) => inYearRange(r, yearFrom, yearTo));
          gTotal = gRes.total;
          sources.google_books = { state: 'ok', role: 'primary', count: gItems.length, total: gTotal };
        } catch (err) {
          sources.google_books = { ...sourceError(err), role: 'primary', count: 0, total: 0 };
        }
      }
      if (source !== 'google_books') {
        const role = source === 'open_library' ? 'primary' : sources.google_books.state === 'error' ? 'fallback' : gItems.length < pageSize ? 'supplement_insufficient' : 'supplement';
        try {
          const oRes = await olSearch({ query: q, page, pageSize, lang, yearFrom, yearTo });
          oItems = oRes.items;
          oTotal = oRes.total;
          sources.open_library = { state: 'ok', role, count: oItems.length, total: oTotal };
        } catch (err) {
          sources.open_library = { ...sourceError(err), role, count: 0, total: 0 };
        }
      }
      const states = Object.values(sources).filter((s) => s.state !== 'skipped');
      if (states.length && states.every((s) => s.state === 'error')) {
        const rateLimited = states.every((s) => s.kind === 'rate_limited');
        throw new StaticHttpError(rateLimited ? 429 : 502, 'The external book catalogues could not be reached. Please retry in a moment.', { sources });
      }
      const items = mergeResults(gItems, oItems);
      rememberRecords(items);
      const hasMore = (sources.google_books.state === 'ok' && gTotal > page * (yearFiltered ? Math.min(40, pageSize * 2) : pageSize) && page * pageSize < 1000)
        || (sources.open_library.state === 'ok' && oTotal > page * pageSize);
      result = { query: q, page, source, lang, yearFrom, yearTo, items, hasMore, totalEstimate: Math.max(gTotal, oTotal), sources, fetchedAt: new Date().toISOString() };
      if (!states.some((s) => s.state === 'error')) cache.set(cacheKey, structuredClone(result));
    }

    const inv = await loadInventory();
    const editions = inv.editions || [];
    result.items = result.items.map((rec) => ({ ...rec, availability: availabilityFor(editions, rec) }));
    result.viewerRole = 'public';
    result.cached = cached;
    return result;
  }

  function filterInventoryEditions(editions, { search = '', page = 1, pageSize = 20, onlyAvailable = false } = {}) {
    let list = editions;
    const s = String(search || '').trim();
    if (s) {
      const like = normalizeText(s);
      const raw = s.toLowerCase();
      const isbn = s.replace(/[^0-9X]/gi, '').toUpperCase();
      list = list.filter((e) =>
        (e.normalizedTitle && e.normalizedTitle.includes(like))
        || (e.title && e.title.toLowerCase().includes(raw))
        || (e.authors || []).some((a) => a.toLowerCase().includes(raw))
        || (isbn && (e.isbn13 === isbn || e.isbn10 === isbn))
        || (e.copyList || []).some((c) => c.accession_number === s)
      );
    }
    if (onlyAvailable) list = list.filter((e) => e.copies && e.copies.available > 0);
    const total = list.length;
    const items = list.slice((page - 1) * pageSize, page * pageSize);
    return { total, page, pageSize, items };
  }

  async function request(method, url) {
    const parsed = new URL(url, 'https://static.local');
    const p = parsed.pathname;
    const query = Object.fromEntries(parsed.searchParams.entries());

    if (method === 'GET' && p === '/api/meta') {
      return { languages: LANGUAGES.map(([iso, , name]) => ({ code: iso, name })), currentYear: new Date().getFullYear() };
    }

    if (method === 'GET' && p === '/api/editions') {
      const inv = await loadInventory();
      return filterInventoryEditions(inv.editions || [], {
        search: query.q || '',
        page: Math.max(1, Number(query.page) || 1),
        onlyAvailable: query.available === '1',
      });
    }

    const edMatch = /^\/api\/editions\/(\d+)$/.exec(p);
    if (method === 'GET' && edMatch) {
      const id = Number(edMatch[1]);
      const inv = await loadInventory();
      const editions = inv.editions || [];
      const e = editions.find((x) => x.id === id);
      if (!e) throw new StaticHttpError(404, 'Book not found in the library inventory.');
      const copy = structuredClone(e);
      copy.availability = availabilityFor(editions, copy);
      copy.waiting = 0;
      return copy;
    }

    if (method === 'GET' && p === '/api/discover/search') {
      return searchCatalog(query);
    }

    if (method === 'GET' && p === '/api/discover/suggest') {
      const q = String(query.q || '').trim();
      if (q.length < 3) return { suggestions: [], local: [] };
      const inv = await loadInventory();
      const local = filterInventoryEditions(inv.editions || [], { search: q, pageSize: 4 }).items.map((e) => ({
        id: e.id,
        title: e.title,
        author: (e.authors || [])[0] || null,
        year: e.publicationYear,
      }));
      let suggestions = [];
      try {
        const d = await fetchJson(`${OL_ORIGIN}/search.json?${new URLSearchParams({ title: q, limit: '6', fields: 'title,author_name,first_publish_year' })}`, 'Open Library', 10000);
        suggestions = (d.docs || []).map((x) => ({ title: x.title, author: first(x.author_name), year: x.first_publish_year || null })).filter((s) => s.title);
      } catch { /* optional */ }
      return { suggestions, local };
    }

    const bookMatch = /^\/api\/discover\/book\/([a-z_]+)\/([^/]+)$/.exec(p);
    if (method === 'GET' && bookMatch) {
      const source = bookMatch[1];
      const sourceId = decodeURIComponent(bookMatch[2]);
      if (!['google_books', 'open_library'].includes(source)) throw new StaticHttpError(400, 'Unknown catalogue source.');
      const cachedSearch = recordCache.get(`record:${source}:${sourceId}`);
      let detail;
      try {
        if (source === 'google_books') {
          const data = await fetchJson(`${GB_BASE}/${encodeURIComponent(sourceId)}`, 'Google Books', 12000, true);
          if (!data) throw new StaticHttpError(404, 'This record was not found in Google Books.');
          detail = { record: normalizeGoogleVolume(data), otherEditions: [], live: true };
        } else {
          const ol = await olDetails(sourceId, (cachedSearch && cachedSearch.authors) || []);
          if (!ol) throw new StaticHttpError(404, 'This record was not found in Open Library.');
          detail = { ...ol, live: true };
        }
        if (cachedSearch && cachedSearch.alsoFoundIn) detail.record.alsoFoundIn = cachedSearch.alsoFoundIn;
        rememberRecords([detail.record, ...(detail.otherEditions || [])]);
      } catch (err) {
        if (err instanceof StaticHttpError && err.status === 404) throw err;
        if (cachedSearch) {
          detail = {
            record: structuredClone(cachedSearch),
            otherEditions: [],
            live: false,
            cached: true,
            notice: `Live catalogue record could not be loaded (${err.message}). Showing the metadata returned in your search.`,
          };
        } else {
          throw new StaticHttpError(err.kind === 'rate_limited' ? 429 : 502, err.message);
        }
      }
      const inv = await loadInventory();
      const editions = inv.editions || [];
      detail.record.availability = availabilityFor(editions, detail.record);
      detail.otherEditions = (detail.otherEditions || []).map((e) => ({ ...e, availability: availabilityFor(editions, e) }));
      detail.requests = null;
      detail.myReservation = null;
      return detail;
    }

    const availMatch = /^\/api\/discover\/availability\/([a-z_]+)\/([^/]+)$/.exec(p);
    if (method === 'GET' && availMatch) {
      const source = availMatch[1];
      const sourceId = decodeURIComponent(availMatch[2]);
      let rec = recordCache.get(`record:${source}:${sourceId}`);
      if (!rec) {
        const d = await request('GET', `/api/discover/book/${source}/${encodeURIComponent(sourceId)}`);
        rec = d.record;
      }
      const inv = await loadInventory();
      return { availability: availabilityFor(inv.editions || [], rec), checkedAt: new Date().toISOString() };
    }

    throw new StaticHttpError(
      501,
      'This action requires a live Smart Library backend server (GitHub Pages hosts static files only).'
    );
  }

  global.__StaticLibraryApi = { request };
})(window);
