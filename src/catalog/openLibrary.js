'use strict';
// Open Library APIs (secondary catalogue) – https://openlibrary.org/dev/docs/api/search
const config = require('../config');
const { Provider } = require('./provider');
const { parseYear, stripHtml, languageName, cleanIsbn, toMarc } = require('../util');

const ORIGIN = 'https://openlibrary.org';
const SEARCH = `${ORIGIN}/search.json`;
const FIELDS = [
  'key', 'title', 'subtitle', 'author_name', 'first_publish_year', 'language', 'cover_i', 'edition_count', 'subject',
  'editions', 'editions.key', 'editions.title', 'editions.subtitle', 'editions.isbn', 'editions.publisher',
  'editions.publish_date', 'editions.language', 'editions.cover_i',
].join(',');

const provider = new Provider('Open Library', {
  minIntervalMs: 350, // Open Library asks clients to be gentle; ≈3 requests/second max
  maxConcurrent: 3,
  maxQueue: 40,
  timeoutMs: Math.max(config.externalTimeoutMs, Number(process.env.OPENLIBRARY_TIMEOUT_MS) || 20000),
  headers: { 'User-Agent': `SmartLibraryManagementSystem/1.0 (${config.openLibraryContact})` },
});

const coverUrl = (id, size = 'L') => (id && Number(id) > 0 ? `https://covers.openlibrary.org/b/id/${id}-${size}.jpg` : null);
const stripKey = (k) => (k ? String(k).replace(/^\/(works|books|authors|languages)\//, '') : null);
const textValue = (v) => (v == null ? null : typeof v === 'string' ? v : v.value || null);
const first = (arr) => (Array.isArray(arr) && arr.length ? arr[0] : null);

function splitIsbns(list) {
  const clean = (list || []).map(cleanIsbn).filter(Boolean);
  return { isbn13: clean.find((i) => i.length === 13) || null, isbn10: clean.find((i) => i.length === 10) || null };
}

/** Converts a search.json document (work + best matching edition) into the BookRecord shape. */
function normalizeSearchDoc(d) {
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
    publisher: ed ? first(ed.publisher) : null, // edition-level only; never guessed from other editions
    publishedDate,
    publicationYear: parseYear(publishedDate),
    firstPublishYear: d.first_publish_year || null,
    isbn10,
    isbn13,
    otherIdentifiers: [],
    language: langCode,
    languageName: languageName(langCode),
    languages: (d.language || []).map(languageName),
    edition: null, // edition statements are only in the full edition record (loaded on the details page)
    pageCount: null,
    description: null, // descriptions are only in the work/edition records (loaded on the details page)
    categories: (d.subject || []).slice(0, 10),
    coverUrl: coverUrl((ed && ed.cover_i) || d.cover_i, 'L'),
    thumbnailUrl: coverUrl((ed && ed.cover_i) || d.cover_i, 'M'),
    infoLink: `${ORIGIN}/${editionKey ? 'books/' + editionKey : 'works/' + workKey}`,
    workLink: workKey ? `${ORIGIN}/works/${workKey}` : null,
    googleVolumeId: null,
    olWorkKey: workKey,
    olEditionKey: editionKey,
    editionCount: d.edition_count || null,
    extra: { apiRecord: `${ORIGIN}/${editionKey ? 'books/' + editionKey : 'works/' + workKey}.json` },
  };
}

/** Converts a full edition JSON record (+ optional work context) into the BookRecord shape. */
function normalizeEdition(ed, work = {}) {
  const editionKey = stripKey(ed.key);
  const workKey = stripKey(first(ed.works)?.key) || work.workKey || null;
  const isbn13 = cleanIsbn(first(ed.isbn_13));
  const isbn10 = cleanIsbn(first(ed.isbn_10));
  const langCode = stripKey(first(ed.languages)?.key);
  const ids = [];
  for (const [type, values] of Object.entries(ed.identifiers || {})) for (const v of values || []) ids.push({ type, value: v });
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
    description: stripHtml(textValue(ed.description)) || work.description || null,
    categories: (ed.subjects && ed.subjects.length ? ed.subjects : work.subjects || []).slice(0, 12),
    coverUrl: coverUrl(first(ed.covers), 'L') || work.coverUrl || null,
    thumbnailUrl: coverUrl(first(ed.covers), 'M') || work.thumbnailUrl || null,
    infoLink: `${ORIGIN}/books/${editionKey}`,
    workLink: workKey ? `${ORIGIN}/works/${workKey}` : null,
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
      notes: stripHtml(textValue(ed.notes)),
      apiRecord: `${ORIGIN}/books/${editionKey}.json`,
    },
  };
}

async function search({ query, page = 1, pageSize = 12, lang = null, yearFrom = null, yearTo = null }) {
  const params = new URLSearchParams({ title: query, page: String(page), limit: String(pageSize), fields: FIELDS });
  const marc = toMarc(lang);
  if (marc) params.set('language', marc);
  if (yearFrom || yearTo) params.set('q', `first_publish_year:[${yearFrom || '*'} TO ${yearTo || '*'}]`);
  const data = await provider.getJson(`${SEARCH}?${params}`);
  const items = (data.docs || []).map(normalizeSearchDoc).filter((r) => r.title);
  return { total: Number(data.numFound ?? data.num_found) || 0, items, url: `${SEARCH}?${params}` };
}

async function searchByIsbn(isbn) {
  const params = new URLSearchParams({ isbn, limit: '10', fields: FIELDS });
  const data = await provider.getJson(`${SEARCH}?${params}`);
  return (data.docs || []).map(normalizeSearchDoc).filter((r) => r.title);
}

async function suggest(query) {
  const params = new URLSearchParams({ title: query, limit: '6', fields: 'title,author_name,first_publish_year' });
  const data = await provider.getJson(`${SEARCH}?${params}`);
  return (data.docs || []).map((d) => ({ title: d.title, author: first(d.author_name), year: d.first_publish_year || null })).filter((s) => s.title);
}

async function authorNames(authorRefs) {
  const keys = (authorRefs || []).map((a) => stripKey((a.author || a).key)).filter(Boolean).slice(0, 4);
  const names = await Promise.all(keys.map((k) => provider.getJson(`${ORIGIN}/authors/${k}.json`, { allow404: true }).then((a) => a && a.name).catch(() => null)));
  return names.filter(Boolean);
}

/**
 * Loads the full record for an Open Library edition (OL…M) or work (OL…W), including the
 * work description and a list of other editions of the same work.
 */
async function getDetails(sourceId, knownAuthors = []) {
  const isEdition = /M$/i.test(sourceId);
  let edition = null;
  let workKey = isEdition ? null : sourceId;
  if (isEdition) {
    edition = await provider.getJson(`${ORIGIN}/books/${encodeURIComponent(sourceId)}.json`, { allow404: true });
    if (!edition) return null;
    workKey = stripKey(first(edition.works)?.key);
  }
  const workJson = workKey ? await provider.getJson(`${ORIGIN}/works/${encodeURIComponent(workKey)}.json`, { allow404: true }).catch(() => null) : null;
  if (!edition && !workJson) return null;

  let authors = knownAuthors;
  if (!authors.length) authors = await authorNames((edition && edition.authors) || (workJson && workJson.authors));

  const editionsJson = workKey
    ? await provider.getJson(`${ORIGIN}/works/${encodeURIComponent(workKey)}/editions.json?limit=12`, { allow404: true }).catch(() => null)
    : null;

  const work = {
    workKey,
    title: workJson && workJson.title,
    authors,
    firstPublishYear: parseYear(workJson && workJson.first_publish_date),
    description: stripHtml(textValue(workJson && workJson.description)),
    subjects: (workJson && workJson.subjects) || [],
    coverUrl: coverUrl(first(workJson && workJson.covers), 'L'),
    thumbnailUrl: coverUrl(first(workJson && workJson.covers), 'M'),
    editionCount: editionsJson ? editionsJson.size : null,
  };

  const otherEditions = ((editionsJson && editionsJson.entries) || [])
    .map((e) => normalizeEdition(e, work))
    .filter((e) => e.title && e.sourceId !== sourceId);

  let record;
  if (edition) {
    record = normalizeEdition(edition, work);
  } else {
    // Work-level record: edition-specific fields stay unavailable rather than borrowed from another edition.
    record = {
      key: `open_library:${workKey}`, source: 'open_library', sourceLabel: 'Open Library', sourceId: workKey,
      title: work.title, subtitle: (workJson && workJson.subtitle) || null, authors, publisher: null, publishedDate: null,
      publicationYear: null, firstPublishYear: work.firstPublishYear, isbn10: null, isbn13: null, otherIdentifiers: [],
      language: null, languageName: null, languages: [], edition: null, pageCount: null, description: work.description,
      categories: work.subjects.slice(0, 12), coverUrl: work.coverUrl, thumbnailUrl: work.thumbnailUrl,
      infoLink: `${ORIGIN}/works/${workKey}`, workLink: `${ORIGIN}/works/${workKey}`, googleVolumeId: null,
      olWorkKey: workKey, olEditionKey: null, editionCount: work.editionCount, extra: { apiRecord: `${ORIGIN}/works/${workKey}.json` },
    };
  }
  return { record, otherEditions };
}

module.exports = { search, searchByIsbn, suggest, getDetails, normalizeSearchDoc, normalizeEdition, provider };
