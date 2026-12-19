'use strict';
// Shared helpers: ISBN maths, language names, text normalisation, HTTP errors.

class HttpError extends Error {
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

/** Returns every equivalent ISBN form (10 and 13) for matching across catalogues. */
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
  if (!c) return null;
  if (!/^[\d\-\sXx]+$/.test(String(q).trim())) return null;
  return (c.length === 10 && isValidIsbn10(c)) || (c.length === 13 && isValidIsbn13(c)) ? c : null;
}

function parseYear(v) {
  if (v === null || v === undefined) return null;
  const m = String(v).match(/(^|[^\d])(\d{3,4})([^\d]|$)/);
  if (!m) return null;
  const y = Number(m[2]);
  return y > 0 && y <= new Date().getFullYear() + 2 ? y : null;
}

/** Lower-case, accent-free, punctuation-free form used for fuzzy title matching. */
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
  const text = String(s)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text || null;
}

// ISO 639-1 (Google Books) <-> MARC 21 (Open Library) language codes with display names.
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

function languageName(code) {
  if (!code) return null;
  const c = String(code).toLowerCase().replace('/languages/', '');
  const hit = LANG_BY_ISO.get(c) || LANG_BY_MARC.get(c) || LANG_BY_ISO.get(c.split('-')[0]);
  return hit ? hit.name : c;
}
function toMarc(iso) {
  return iso ? (LANG_BY_ISO.get(iso) || {}).marc || null : null;
}
function toIso(code) {
  if (!code) return null;
  const c = String(code).toLowerCase().replace('/languages/', '');
  if (LANG_BY_ISO.has(c)) return c;
  return (LANG_BY_MARC.get(c) || {}).iso || c;
}

const os = require('os');
const nowIso = () => new Date().toISOString();
const addDays = (date, days) => new Date(new Date(date).getTime() + days * 86400000).toISOString();

/** Returns active non-internal IPv4 interfaces on this machine, Wi-Fi / LAN first. */
function getLanIPv4Addresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const iface of list || []) {
      const fam = iface.family === 'IPv4' || iface.family === 4;
      if (!fam || iface.internal || !iface.address || iface.address.startsWith('169.254.')) continue;
      out.push({ name, address: iface.address, cidr: iface.cidr || null });
    }
  }
  const rank = (n) => (/wi-?fi|wlan/i.test(n) ? 0 : /ethernet|en\d/i.test(n) ? 1 : 2);
  return out.sort((a, b) => rank(a.name) - rank(b.name));
}

function isPrivateOrLanHostname(hostname) {
  if (!hostname) return false;
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h.endsWith('.local')) return true;
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  return getLanIPv4Addresses().some((i) => i.address === h);
}

module.exports = {
  HttpError, cleanIsbn, isbnVariants, looksLikeIsbn, isbn10to13, isbn13to10, isValidIsbn10, isValidIsbn13,
  parseYear, normalizeText, normalizeTitle, stripHtml, LANGUAGES, languageName, toMarc, toIso, nowIso, addDays,
  getLanIPv4Addresses, isPrivateOrLanHostname,
};
