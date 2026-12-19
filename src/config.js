'use strict';
// Central configuration. Values come from environment variables or an optional .env file.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function loadDotEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([A-Za-z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    const value = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}
loadDotEnv();

const num = (v, d) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);

module.exports = {
  ROOT,
  host: process.env.HOST || '0.0.0.0',
  port: num(process.env.PORT, 3000),
  apiBaseUrl: (process.env.API_BASE_URL || '').replace(/\/+$/, ''),
  allowedOrigins: (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  dbPath: process.env.DB_PATH || path.join(ROOT, 'data', 'library.db'),

  // External catalogues
  googleBooksApiKey: process.env.GOOGLE_BOOKS_API_KEY || '', // optional – Google Books works without a key but with a small shared quota
  openLibraryContact: process.env.OPENLIBRARY_CONTACT || 'admin@example.org', // sent in the User-Agent as Open Library requests
  externalTimeoutMs: num(process.env.EXTERNAL_TIMEOUT_MS, 12000),
  searchCacheTtlMs: num(process.env.SEARCH_CACHE_TTL_MIN, 360) * 60 * 1000,
  detailsCacheTtlMs: num(process.env.DETAILS_CACHE_TTL_MIN, 1440) * 60 * 1000,
  recordCacheTtlMs: 14 * 24 * 60 * 60 * 1000,
  perSourcePageSize: num(process.env.PER_SOURCE_PAGE_SIZE, 12),
  clientRateLimitPerMin: num(process.env.CLIENT_SEARCH_RATE_LIMIT_PER_MIN, 40),

  // Circulation rules
  loanDays: num(process.env.LOAN_DAYS, 14),
  finePerDay: num(process.env.FINE_PER_DAY, 2),
  maxActiveLoans: num(process.env.MAX_ACTIVE_LOANS, 5),
  holdDays: num(process.env.RESERVATION_HOLD_DAYS, 3),

  // First-run librarian account (change the password after first login)
  librarianUsername: process.env.LIBRARIAN_USERNAME || 'KAVIN M',
  librarianPassword: process.env.LIBRARIAN_PASSWORD || 'Kavin1812@',
  sessionDays: 7,
};
