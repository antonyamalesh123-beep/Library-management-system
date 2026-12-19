'use strict';
// SQLite database (built into Node.js 22.5+ as node:sqlite – no native add-ons required).
//
// Data model
//   works               – an abstract work (e.g. "Pride and Prejudice"), groups editions
//   editions            – genuine bibliographic records imported from an external catalogue
//                         (Google Books / Open Library). Source attribution is mandatory.
//   edition_identifiers – ISBN-10/13, Google volume id, Open Library keys → duplicate detection
//   copies              – PHYSICAL copies registered by a librarian (accession no., shelf, rack…)
//   loans / reservations / book_requests – circulation
//   api_cache           – persistent cache of external catalogue responses
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');
const { hashPassword } = require('./auth-crypto');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('librarian','student')),
  full_name     TEXT NOT NULL,
  email         TEXT,
  student_id    TEXT UNIQUE COLLATE NOCASE,
  department    TEXT,
  phone         TEXT,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS works (
  id                 INTEGER PRIMARY KEY,
  title              TEXT NOT NULL,
  authors            TEXT,
  first_publish_year INTEGER,
  ol_work_key        TEXT UNIQUE,
  normalized_key     TEXT NOT NULL,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_works_norm ON works(normalized_key);

CREATE TABLE IF NOT EXISTS editions (
  id                 INTEGER PRIMARY KEY,
  work_id            INTEGER NOT NULL REFERENCES works(id),
  source             TEXT NOT NULL CHECK (source IN ('google_books','open_library')),
  source_id          TEXT NOT NULL CHECK (length(source_id) > 0),
  title              TEXT NOT NULL,
  subtitle           TEXT,
  authors            TEXT,
  publisher          TEXT,
  published_date     TEXT,
  publication_year   INTEGER,
  first_publish_year INTEGER,
  isbn_10            TEXT,
  isbn_13            TEXT,
  language           TEXT,
  edition            TEXT,
  page_count         INTEGER,
  description        TEXT,
  categories         TEXT,
  cover_url          TEXT,
  info_link          TEXT NOT NULL,
  ol_work_key        TEXT,
  ol_edition_key     TEXT,
  google_volume_id   TEXT,
  normalized_title   TEXT NOT NULL,
  raw_metadata       TEXT,
  imported_by        INTEGER REFERENCES users(id),
  imported_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (source, source_id)
);
CREATE INDEX IF NOT EXISTS idx_editions_norm ON editions(normalized_title);
CREATE INDEX IF NOT EXISTS idx_editions_work ON editions(work_id);

CREATE TABLE IF NOT EXISTS edition_identifiers (
  edition_id INTEGER NOT NULL REFERENCES editions(id) ON DELETE CASCADE,
  id_type    TEXT NOT NULL,
  id_value   TEXT NOT NULL,
  PRIMARY KEY (id_type, id_value)
);
CREATE INDEX IF NOT EXISTS idx_identifiers_edition ON edition_identifiers(edition_id);

CREATE TABLE IF NOT EXISTS copies (
  id               INTEGER PRIMARY KEY,
  edition_id       INTEGER NOT NULL REFERENCES editions(id),
  accession_number TEXT NOT NULL UNIQUE COLLATE NOCASE,
  shelf_location   TEXT NOT NULL,
  rack_number      TEXT NOT NULL,
  department       TEXT NOT NULL,
  acquisition_date TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'available'
                   CHECK (status IN ('available','issued','on_hold','lost','damaged','withdrawn')),
  notes            TEXT,
  added_by         INTEGER REFERENCES users(id),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_copies_edition ON copies(edition_id);

CREATE TABLE IF NOT EXISTS loans (
  id          INTEGER PRIMARY KEY,
  copy_id     INTEGER NOT NULL REFERENCES copies(id),
  user_id     INTEGER NOT NULL REFERENCES users(id),
  issued_at   TEXT NOT NULL,
  due_at      TEXT NOT NULL,
  returned_at TEXT,
  renewals    INTEGER NOT NULL DEFAULT 0,
  fine        REAL NOT NULL DEFAULT 0,
  issued_by   INTEGER REFERENCES users(id),
  returned_to INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_loans_user ON loans(user_id);
CREATE INDEX IF NOT EXISTS idx_loans_copy ON loans(copy_id);

CREATE TABLE IF NOT EXISTS reservations (
  id         INTEGER PRIMARY KEY,
  edition_id INTEGER NOT NULL REFERENCES editions(id),
  user_id    INTEGER NOT NULL REFERENCES users(id),
  status     TEXT NOT NULL DEFAULT 'waiting'
             CHECK (status IN ('waiting','ready','fulfilled','cancelled','expired')),
  copy_id    INTEGER REFERENCES copies(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ready_at   TEXT,
  expires_at TEXT,
  closed_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_res_edition ON reservations(edition_id, status);

CREATE TABLE IF NOT EXISTS book_requests (
  id                INTEGER PRIMARY KEY,
  user_id           INTEGER REFERENCES users(id),
  requester_name    TEXT,
  requester_contact TEXT,
  source            TEXT NOT NULL CHECK (source IN ('google_books','open_library')),
  source_id         TEXT NOT NULL,
  title             TEXT NOT NULL,
  authors           TEXT,
  isbn              TEXT,
  publisher         TEXT,
  publication_year  INTEGER,
  cover_url         TEXT,
  info_link         TEXT,
  note              TEXT,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','approved','ordered','rejected','fulfilled')),
  librarian_note    TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS api_cache (
  cache_key  TEXT PRIMARY KEY,
  payload    TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
`;

// Developer-invented demonstration records from the previous version of the system.
// They are NOT genuine books and must never exist in this database.
const FICTIONAL_DEMO_TITLES = ['KAVIN KATHAIGAL', 'THE SIMPLE LIFE', 'PAPA PAADUM PAATTU', 'DUBAI TOURIST'];

/**
 * Removes the old fictional demonstration books from any legacy table and from the
 * catalogue tables when they are not backed by an external catalogue record.
 */
function purgeFictionalRecords(db) {
  const placeholders = FICTIONAL_DEMO_TITLES.map(() => '?').join(',');
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  let removed = 0;
  for (const table of tables) {
    if (['works', 'editions', 'book_requests', 'api_cache'].includes(table)) continue;
    const cols = db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name);
    const col = ['title', 'book_title', 'name'].find((c) => cols.includes(c));
    if (!col || table === 'users') continue;
    removed += Number(db.prepare(`DELETE FROM "${table}" WHERE upper(trim("${col}")) IN (${placeholders})`).run(...FICTIONAL_DEMO_TITLES).changes);
  }
  // Catalogue rows must carry an external source id; any matching row without one is a fabricated record.
  const fake = db.prepare(`SELECT id FROM editions WHERE upper(trim(title)) IN (${placeholders}) AND (source_id IS NULL OR source_id = '' OR info_link IS NULL OR info_link = '')`).all(...FICTIONAL_DEMO_TITLES);
  for (const { id } of fake) {
    db.prepare('DELETE FROM copies WHERE edition_id = ? AND id NOT IN (SELECT copy_id FROM loans)').run(id);
    db.prepare('DELETE FROM editions WHERE id = ?').run(id);
    removed++;
  }
  removed += Number(db.prepare(`DELETE FROM works WHERE upper(trim(title)) IN (${placeholders}) AND id NOT IN (SELECT work_id FROM editions)`).run(...FICTIONAL_DEMO_TITLES).changes);
  if (removed) console.log(`[db] Removed ${removed} fictional demonstration record(s).`);
  return removed;
}

function migrateBookRequests(db) {
  const cols = db.prepare('PRAGMA table_info(book_requests)').all();
  const userIdCol = cols.find((c) => c.name === 'user_id');
  const hasRequester = cols.some((c) => c.name === 'requester_name');
  if (hasRequester && userIdCol && userIdCol.notnull === 0) return;
  db.exec(`
    ALTER TABLE book_requests RENAME TO book_requests_old;
    CREATE TABLE book_requests (
      id                INTEGER PRIMARY KEY,
      user_id           INTEGER REFERENCES users(id),
      requester_name    TEXT,
      requester_contact TEXT,
      source            TEXT NOT NULL CHECK (source IN ('google_books','open_library')),
      source_id         TEXT NOT NULL,
      title             TEXT NOT NULL,
      authors           TEXT,
      isbn              TEXT,
      publisher         TEXT,
      publication_year  INTEGER,
      cover_url         TEXT,
      info_link         TEXT,
      note              TEXT,
      status            TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending','approved','ordered','rejected','fulfilled')),
      librarian_note    TEXT,
      created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    INSERT INTO book_requests (id, user_id, source, source_id, title, authors, isbn, publisher, publication_year, cover_url, info_link, note, status, librarian_note, created_at, updated_at)
      SELECT id, user_id, source, source_id, title, authors, isbn, publisher, publication_year, cover_url, info_link, note, status, librarian_note, created_at, updated_at FROM book_requests_old;
    DROP TABLE book_requests_old;
  `);
}

function seedLibrarian(db) {
  const legacySeed = config.librarianUsername.toLowerCase() !== 'librarian'
    ? db.prepare("SELECT id FROM users WHERE username = 'librarian' AND role = 'librarian'").get()
    : null;
  if (legacySeed && !db.prepare('SELECT 1 FROM users WHERE username = ?').get(config.librarianUsername)) {
    db.prepare('UPDATE users SET username = ?, full_name = ?, password_hash = ? WHERE id = ?')
      .run(config.librarianUsername, config.librarianUsername, hashPassword(config.librarianPassword), legacySeed.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(legacySeed.id);
    console.log(`[db] Updated librarian account to "${config.librarianUsername}".`);
    return;
  }
  const exists = db.prepare("SELECT 1 FROM users WHERE role = 'librarian' LIMIT 1").get();
  if (exists) return;
  db.prepare("INSERT INTO users (username, password_hash, role, full_name) VALUES (?, ?, 'librarian', ?)")
    .run(config.librarianUsername, hashPassword(config.librarianPassword), config.librarianUsername);
  console.log(`[db] Created librarian account "${config.librarianUsername}".`);
}

function openDatabase(file = config.dbPath) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrateBookRequests(db);
  purgeFictionalRecords(db);
  seedLibrarian(db);
  return db;
}

/** Runs fn inside a transaction; nested calls are flattened. */
function transaction(db, fn) {
  if (db.__inTx) return fn();
  db.exec('BEGIN IMMEDIATE');
  db.__inTx = true;
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    db.__inTx = false;
  }
}

module.exports = { openDatabase, transaction, purgeFictionalRecords, FICTIONAL_DEMO_TITLES };
