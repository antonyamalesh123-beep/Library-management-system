'use strict';
// Physical library inventory: genuine bibliographic records (editions) + physical copies,
// and the availability check that compares an external catalogue record with our holdings.
const { transaction } = require('../db');
const { HttpError, isbnVariants, normalizeTitle, normalizeText, nowIso } = require('../util');

const CIRCULATING = "('available','issued','on_hold')";

function parseJson(s, d) {
  try { return s ? JSON.parse(s) : d; } catch { return d; }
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

function editionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    workId: row.work_id,
    source: row.source,
    sourceLabel: row.source === 'google_books' ? 'Google Books' : 'Open Library',
    sourceId: row.source_id,
    title: row.title,
    subtitle: row.subtitle,
    authors: parseJson(row.authors, []),
    publisher: row.publisher,
    publishedDate: row.published_date,
    publicationYear: row.publication_year,
    firstPublishYear: row.first_publish_year,
    isbn10: row.isbn_10,
    isbn13: row.isbn_13,
    language: row.language,
    edition: row.edition,
    pageCount: row.page_count,
    description: row.description,
    categories: parseJson(row.categories, []),
    coverUrl: row.cover_url,
    infoLink: row.info_link,
    olWorkKey: row.ol_work_key,
    olEditionKey: row.ol_edition_key,
    googleVolumeId: row.google_volume_id,
    importedAt: row.imported_at,
    copies: row.total_copies !== undefined ? {
      total: row.total_copies || 0,
      available: row.available_copies || 0,
      issued: row.issued_copies || 0,
      onHold: row.on_hold_copies || 0,
    } : undefined,
  };
}

const COPY_COUNTS = `
  (SELECT COUNT(*) FROM copies c WHERE c.edition_id = e.id AND c.status IN ${CIRCULATING}) AS total_copies,
  (SELECT COUNT(*) FROM copies c WHERE c.edition_id = e.id AND c.status = 'available') AS available_copies,
  (SELECT COUNT(*) FROM copies c WHERE c.edition_id = e.id AND c.status = 'issued') AS issued_copies,
  (SELECT COUNT(*) FROM copies c WHERE c.edition_id = e.id AND c.status = 'on_hold') AS on_hold_copies`;

function createCatalogue(db) {
  const q = {
    byIdentifier: db.prepare('SELECT edition_id FROM edition_identifiers WHERE id_type = ? AND id_value = ?'),
    edition: db.prepare(`SELECT e.*, ${COPY_COUNTS} FROM editions e WHERE e.id = ?`),
    byNormTitle: db.prepare(`SELECT e.*, ${COPY_COUNTS} FROM editions e WHERE e.normalized_title = ?`),
    byWork: db.prepare(`SELECT e.*, ${COPY_COUNTS} FROM editions e JOIN works w ON w.id = e.work_id WHERE w.ol_work_key = ?`),
  };

  function findEditionByIdentifiers(rec) {
    for (const [type, value] of identifiersFor(rec)) {
      const hit = q.byIdentifier.get(type, value);
      if (hit) return hit.edition_id;
    }
    return null;
  }

  function sameAuthor(a, b) {
    const surnames = (list) => new Set((list || []).map((n) => normalizeText(n).split(' ').pop()).filter(Boolean));
    const A = surnames(a);
    const B = surnames(b);
    if (!A.size || !B.size) return true; // cannot disprove – still only a "needs verification" match
    return [...A].some((s) => B.has(s));
  }

  /**
   * Compares a genuine external record with the physical inventory.
   *   available          – an identical edition is registered and at least one copy is on the shelf
   *   all_issued         – identical edition registered but every copy is issued / on hold
   *   needs_verification – no identifier match, but a similar title/work exists in our inventory
   *   not_available      – the library does not hold this book
   */
  function availabilityFor(rec) {
    const editionId = findEditionByIdentifiers(rec);
    if (editionId) {
      const e = editionRow(q.edition.get(editionId));
      if (e.copies.available > 0) {
        return { status: 'available', label: 'Available in Our Library', editionId, copies: e.copies };
      }
      if (e.copies.total > 0) {
        return { status: 'all_issued', label: 'All Copies Currently Issued', detail: 'The library owns this edition but no copy is on the shelf right now. You can reserve it.', editionId, copies: e.copies };
      }
      return { status: 'not_available', label: 'Not Available in Our Library', detail: 'This edition was catalogued but has no circulating copies (lost, damaged or withdrawn).', editionId, copies: e.copies };
    }
    const candidates = new Map();
    if (rec.olWorkKey) for (const r of q.byWork.all(rec.olWorkKey)) candidates.set(r.id, r);
    const norm = normalizeTitle(rec.title);
    if (norm) for (const r of q.byNormTitle.all(norm)) if (sameAuthor(parseJson(r.authors, []), rec.authors)) candidates.set(r.id, r);
    const similar = [...candidates.values()].map(editionRow).filter((e) => e.copies.total > 0);
    if (similar.length) {
      return {
        status: 'needs_verification',
        label: 'Availability needs verification',
        detail: 'We hold a book with a matching title/work, possibly a different edition. Please confirm with the librarian.',
        candidates: similar.map((e) => ({ id: e.id, title: e.title, authors: e.authors, publisher: e.publisher, publicationYear: e.publicationYear, isbn13: e.isbn13, copies: e.copies })),
      };
    }
    return { status: 'not_available', label: 'Not Available in Our Library' };
  }

  function getEdition(id) {
    const e = editionRow(q.edition.get(id));
    if (!e) throw new HttpError(404, 'Book not found in the library inventory.');
    e.identifiers = db.prepare('SELECT id_type AS type, id_value AS value FROM edition_identifiers WHERE edition_id = ? ORDER BY id_type').all(id).map((r) => ({ ...r }));
    const raw = db.prepare('SELECT raw_metadata FROM editions WHERE id = ?').get(id);
    const meta = parseJson(raw && raw.raw_metadata, {});
    e.otherIdentifiers = meta.otherIdentifiers || [];
    e.extra = meta.extra || {};
    e.languageName = meta.languageName || e.language;
    e.workLink = meta.workLink || null;
    e.alsoFoundIn = meta.alsoFoundIn || [];
    e.otherEditions = db.prepare(`SELECT e.*, ${COPY_COUNTS} FROM editions e WHERE e.work_id = ? AND e.id <> ?`).all(e.workId, id).map(editionRow);
    return e;
  }

  function listEditions({ search = '', page = 1, pageSize = 20, onlyAvailable = false } = {}) {
    const where = [];
    const params = [];
    if (search) {
      where.push('(e.normalized_title LIKE ? OR lower(e.title) LIKE ? OR lower(e.authors) LIKE ? OR e.isbn_13 = ? OR e.isbn_10 = ? OR EXISTS (SELECT 1 FROM copies c WHERE c.edition_id = e.id AND c.accession_number = ?))');
      const like = `%${normalizeText(search)}%`;
      const raw = `%${search.toLowerCase()}%`;
      const isbn = search.replace(/[^0-9X]/gi, '').toUpperCase();
      params.push(like, raw, raw, isbn, isbn, search.trim());
    }
    if (onlyAvailable) where.push("EXISTS (SELECT 1 FROM copies c WHERE c.edition_id = e.id AND c.status = 'available')");
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = db.prepare(`SELECT COUNT(*) AS n FROM editions e ${w}`).get(...params).n;
    const rows = db.prepare(`SELECT e.*, ${COPY_COUNTS} FROM editions e ${w} ORDER BY e.title COLLATE NOCASE LIMIT ? OFFSET ?`).all(...params, pageSize, (page - 1) * pageSize);
    return { total, page, pageSize, items: rows.map(editionRow) };
  }

  function listCopies(editionId) {
    return db.prepare(`
      SELECT c.*, l.id AS loan_id, l.due_at, u.full_name AS borrower, u.student_id AS borrower_student_id,
             r.id AS hold_reservation_id, hu.full_name AS hold_for
      FROM copies c
      LEFT JOIN loans l ON l.copy_id = c.id AND l.returned_at IS NULL
      LEFT JOIN users u ON u.id = l.user_id
      LEFT JOIN reservations r ON r.copy_id = c.id AND r.status = 'ready'
      LEFT JOIN users hu ON hu.id = r.user_id
      WHERE c.edition_id = ? ORDER BY c.accession_number`).all(editionId).map((r) => ({ ...r }));
  }

  function findOrCreateWork(rec) {
    const normKey = `${normalizeTitle(rec.title)}|${normalizeText((rec.authors || [])[0] || '').split(' ').pop() || ''}`;
    let work = rec.olWorkKey ? db.prepare('SELECT * FROM works WHERE ol_work_key = ?').get(rec.olWorkKey) : null;
    if (!work) work = db.prepare('SELECT * FROM works WHERE normalized_key = ? ORDER BY id LIMIT 1').get(normKey);
    if (work) {
      if (rec.olWorkKey && !work.ol_work_key) db.prepare('UPDATE works SET ol_work_key = ? WHERE id = ?').run(rec.olWorkKey, work.id);
      if (rec.firstPublishYear && !work.first_publish_year) db.prepare('UPDATE works SET first_publish_year = ? WHERE id = ?').run(rec.firstPublishYear, work.id);
      return work.id;
    }
    return Number(db.prepare('INSERT INTO works (title, authors, first_publish_year, ol_work_key, normalized_key) VALUES (?, ?, ?, ?, ?)')
      .run(rec.title, JSON.stringify(rec.authors || []), rec.firstPublishYear || null, rec.olWorkKey || null, normKey).lastInsertRowid);
  }

  /** Stores the genuine bibliographic record once (deduplicated by ISBN / catalogue ids). */
  function upsertEdition(rec, userId) {
    if (!rec || !rec.source || !rec.sourceId || !rec.title || !rec.infoLink) {
      throw new HttpError(422, 'Only genuine records from an external catalogue can be added to the inventory.');
    }
    const existing = findEditionByIdentifiers(rec);
    if (existing) {
      // Register any identifiers we did not know yet (e.g. the same book found via the other catalogue).
      const ins = db.prepare('INSERT OR IGNORE INTO edition_identifiers (edition_id, id_type, id_value) VALUES (?, ?, ?)');
      for (const [t, v] of identifiersFor(rec)) ins.run(existing, t, v);
      return { editionId: existing, created: false };
    }
    const workId = findOrCreateWork(rec);
    const raw = { otherIdentifiers: rec.otherIdentifiers || [], extra: rec.extra || {}, languageName: rec.languageName, languages: rec.languages, workLink: rec.workLink, alsoFoundIn: rec.alsoFoundIn || [], editionCount: rec.editionCount };
    const editionId = Number(db.prepare(`INSERT INTO editions
      (work_id, source, source_id, title, subtitle, authors, publisher, published_date, publication_year, first_publish_year,
       isbn_10, isbn_13, language, edition, page_count, description, categories, cover_url, info_link, ol_work_key, ol_edition_key,
       google_volume_id, normalized_title, raw_metadata, imported_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      workId, rec.source, rec.sourceId, rec.title, rec.subtitle || null, JSON.stringify(rec.authors || []), rec.publisher || null,
      rec.publishedDate || null, rec.publicationYear || null, rec.firstPublishYear || null, rec.isbn10 || null, rec.isbn13 || null,
      rec.language || null, rec.edition || null, rec.pageCount || null, rec.description || null, JSON.stringify(rec.categories || []),
      rec.coverUrl || null, rec.infoLink, rec.olWorkKey || null, rec.olEditionKey || null, rec.googleVolumeId || null,
      normalizeTitle(rec.title), JSON.stringify(raw), userId || null,
    ).lastInsertRowid);
    const ins = db.prepare('INSERT OR IGNORE INTO edition_identifiers (edition_id, id_type, id_value) VALUES (?, ?, ?)');
    for (const [t, v] of identifiersFor(rec)) ins.run(editionId, t, v);
    return { editionId, created: true };
  }

  function validateCopyInput(input) {
    const s = (v) => String(v == null ? '' : v).trim();
    const copies = Number(input.copies);
    if (!Number.isInteger(copies) || copies < 1 || copies > 200) throw new HttpError(422, 'Number of physical copies must be a whole number between 1 and 200.');
    const fields = { shelfLocation: s(input.shelfLocation), rackNumber: s(input.rackNumber), department: s(input.department), acquisitionDate: s(input.acquisitionDate) };
    const labels = { shelfLocation: 'Shelf location', rackNumber: 'Rack number', department: 'Department', acquisitionDate: 'Acquisition date' };
    for (const [k, v] of Object.entries(fields)) if (!v) throw new HttpError(422, `${labels[k]} is required.`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fields.acquisitionDate) || Number.isNaN(Date.parse(fields.acquisitionDate))) throw new HttpError(422, 'Acquisition date must be a valid date (YYYY-MM-DD).');
    if (fields.acquisitionDate > new Date().toISOString().slice(0, 10)) throw new HttpError(422, 'Acquisition date cannot be in the future.');

    let accessions = Array.isArray(input.accessionNumbers) ? input.accessionNumbers.map(s).filter(Boolean) : [];
    const start = s(input.accessionNumber);
    if (!accessions.length) {
      if (!start) throw new HttpError(422, 'Accession number is required.');
      accessions = generateAccessionNumbers(start, copies);
    }
    if (accessions.length !== copies) throw new HttpError(422, `Provide exactly ${copies} accession number(s) – one per physical copy.`);
    const lower = accessions.map((a) => a.toLowerCase());
    if (new Set(lower).size !== lower.length) throw new HttpError(422, 'Accession numbers must be unique.');
    for (const a of accessions) {
      if (a.length > 40 || !/^[A-Za-z0-9\-/._]+$/.test(a)) throw new HttpError(422, `Invalid accession number "${a}" (letters, digits, - / . _ only).`);
      if (db.prepare('SELECT 1 FROM copies WHERE accession_number = ?').get(a)) throw new HttpError(409, `Accession number ${a} is already registered.`);
    }
    return { ...fields, accessions };
  }

  function addCopies(editionId, input, userId) {
    const v = validateCopyInput(input);
    const ins = db.prepare('INSERT INTO copies (edition_id, accession_number, shelf_location, rack_number, department, acquisition_date, added_by) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const ids = v.accessions.map((acc) => Number(ins.run(editionId, acc, v.shelfLocation, v.rackNumber, v.department, v.acquisitionDate, userId).lastInsertRowid));
    return { copyIds: ids, accessionNumbers: v.accessions };
  }

  /** Librarian registers physical copies of a genuine discovered book. */
  function importDiscovered(rec, input, userId, onCopiesAdded) {
    validateCopyInput(input); // fail fast before touching the database
    return transaction(db, () => {
      const { editionId, created } = upsertEdition(rec, userId);
      const added = addCopies(editionId, input, userId);
      const fulfilledRequests = markRequestsFulfilled(rec, editionId);
      if (onCopiesAdded) onCopiesAdded(editionId);
      return { editionId, createdEdition: created, ...added, fulfilledRequests };
    });
  }

  function addCopiesToEdition(editionId, input, userId, onCopiesAdded) {
    if (!q.edition.get(editionId)) throw new HttpError(404, 'Book not found in the library inventory.');
    return transaction(db, () => {
      const added = addCopies(editionId, input, userId);
      if (onCopiesAdded) onCopiesAdded(editionId);
      return { editionId, ...added };
    });
  }

  function markRequestsFulfilled(rec, editionId) {
    const isbns = isbnVariants(rec.isbn10, rec.isbn13);
    const conds = ['(source = ? AND source_id = ?)'];
    const params = [rec.source, rec.sourceId];
    for (const a of rec.alsoFoundIn || []) { conds.push('(source = ? AND source_id = ?)'); params.push(a.source, a.sourceId); }
    if (isbns.length) { conds.push(`isbn IN (${isbns.map(() => '?').join(',')})`); params.push(...isbns); }
    const r = db.prepare(`UPDATE book_requests SET status = 'fulfilled', librarian_note = COALESCE(librarian_note || ' ', '') || ?, updated_at = ?
      WHERE status IN ('pending','approved','ordered') AND (${conds.join(' OR ')})`)
      .run(`Added to library inventory (book #${editionId}).`, nowIso(), ...params);
    return Number(r.changes);
  }

  function updateCopy(copyId, input) {
    const copy = db.prepare('SELECT * FROM copies WHERE id = ?').get(copyId);
    if (!copy) throw new HttpError(404, 'Copy not found.');
    const allowed = ['available', 'lost', 'damaged', 'withdrawn'];
    const next = {
      shelf_location: input.shelfLocation ?? copy.shelf_location,
      rack_number: input.rackNumber ?? copy.rack_number,
      department: input.department ?? copy.department,
      notes: input.notes ?? copy.notes,
      status: input.status ?? copy.status,
    };
    for (const k of ['shelf_location', 'rack_number', 'department']) if (!String(next[k]).trim()) throw new HttpError(422, 'Shelf location, rack number and department cannot be empty.');
    if (next.status !== copy.status) {
      if (!allowed.includes(next.status)) throw new HttpError(422, 'Status can only be set to available, lost, damaged or withdrawn.');
      if (copy.status === 'issued') throw new HttpError(409, 'This copy is currently issued. Return it before changing its status.');
      if (copy.status === 'on_hold') throw new HttpError(409, 'This copy is on hold for a reservation. Cancel the reservation first.');
    }
    db.prepare('UPDATE copies SET shelf_location = ?, rack_number = ?, department = ?, notes = ?, status = ? WHERE id = ?')
      .run(String(next.shelf_location).trim(), String(next.rack_number).trim(), String(next.department).trim(), next.notes || null, next.status, copyId);
    return { ...db.prepare('SELECT * FROM copies WHERE id = ?').get(copyId) };
  }

  function deleteCopy(copyId) {
    const copy = db.prepare('SELECT * FROM copies WHERE id = ?').get(copyId);
    if (!copy) throw new HttpError(404, 'Copy not found.');
    if (db.prepare('SELECT 1 FROM loans WHERE copy_id = ? LIMIT 1').get(copyId) || db.prepare('SELECT 1 FROM reservations WHERE copy_id = ? LIMIT 1').get(copyId)) {
      throw new HttpError(409, 'This copy has circulation history. Mark it as withdrawn instead of deleting it.');
    }
    db.prepare('DELETE FROM copies WHERE id = ?').run(copyId);
    return { deleted: true };
  }

  return { availabilityFor, getEdition, listEditions, listCopies, importDiscovered, addCopiesToEdition, updateCopy, deleteCopy, editionRow, findEditionByIdentifiers };
}

/** "ACC-2026-0007" × 3 → ACC-2026-0007, ACC-2026-0008, ACC-2026-0009 */
function generateAccessionNumbers(start, count) {
  if (count === 1) return [start];
  const m = start.match(/^(.*?)(\d+)([^\d]*)$/);
  if (!m) throw new HttpError(422, 'To register several copies, the starting accession number must end with a number (e.g. ACC-0001).');
  const [, prefix, digits, suffix] = m;
  const out = [];
  for (let i = 0; i < count; i++) out.push(`${prefix}${String(Number(digits) + i).padStart(digits.length, '0')}${suffix}`);
  return out;
}

module.exports = { createCatalogue, generateAccessionNumbers };
