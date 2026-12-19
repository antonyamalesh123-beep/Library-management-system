'use strict';
// Smart Library Management System – HTTP server (zero external dependencies).
const http = require('http');
const fs = require('fs');
const path = require('path');
const config = require('./src/config');
const { openDatabase } = require('./src/db');
const { verifyPassword, newToken } = require('./src/auth-crypto');
const { Cache } = require('./src/catalog/cache');
const { createDiscovery } = require('./src/catalog/discovery');
const { createCatalogue } = require('./src/library/catalogue');
const { createCirculation } = require('./src/library/circulation');
const { HttpError, looksLikeIsbn, nowIso, addDays, LANGUAGES, parseYear, getLanIPv4Addresses, isPrivateOrLanHostname } = require('./src/util');

function createApp({ dbPath = config.dbPath } = {}) {
  const db = openDatabase(dbPath);
  const cache = new Cache(db);
  const discovery = createDiscovery(cache);
  const catalogue = createCatalogue(db);
  const circulation = createCirculation(db, catalogue);

  // ---------------------------------------------------------------- routing
  const routes = [];
  const route = (method, pattern, opts, handler) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, handler, auth: opts.auth || null });
  };
  const get = (p, o, h) => route('GET', p, o, h);
  const post = (p, o, h) => route('POST', p, o, h);
  const patch = (p, o, h) => route('PATCH', p, o, h);
  const del = (p, o, h) => route('DELETE', p, o, h);
  const ANY = { auth: 'any' };
  const LIB = { auth: 'librarian' };
  const PUBLIC = {};
  const intParam = (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'Invalid id.'); return n; };

  // Per-client rate limiting for routes that call external catalogues.
  const buckets = new Map();
  function clientIp(req) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return fwd || req.socket.remoteAddress || 'unknown';
  }
  function rateLimit(req, user) {
    const key = user ? `u${user.id}` : clientIp(req);
    const now = Date.now();
    const b = buckets.get(key) || { start: now, count: 0 };
    if (now - b.start > 60000) { b.start = now; b.count = 0; }
    b.count++;
    buckets.set(key, b);
    if (b.count > config.clientRateLimitPerMin) throw new HttpError(429, 'Too many searches in a short time. Please wait a few seconds and try again.');
  }
  setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.start > 120000) buckets.delete(k); }, 60000).unref();

  const publicUser = (u) => u && ({ id: u.id, username: u.username, role: u.role, fullName: u.full_name, studentId: u.student_id, department: u.department, email: u.email });

  function annotate(results, user) {
    results.items = results.items.map((rec) => ({ ...rec, availability: catalogue.availabilityFor(rec) }));
    results.viewerRole = user ? user.role : 'public';
    return results;
  }

  // ---------------------------------------------------------------- auth
  post('/api/auth/login', PUBLIC, ({ req, body, res }) => {
    const u = db.prepare('SELECT * FROM users WHERE username = ? OR student_id = ?').get(String(body.username || '').trim(), String(body.username || '').trim());
    if (!u || !verifyPassword(body.password || '', u.password_hash)) throw new HttpError(401, 'Incorrect username or password.');
    if (!u.active) throw new HttpError(403, 'This account has been deactivated. Please contact the librarian.');
    const token = newToken();
    db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, u.id, addDays(nowIso(), config.sessionDays));
    const isHttps = req.headers['x-forwarded-proto'] === 'https';
    res.setHeader('Set-Cookie', `sl_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${config.sessionDays * 86400}${isHttps ? '; Secure' : ''}`);
    return { user: publicUser(u) };
  });
  post('/api/auth/register', PUBLIC, ({ body }) => ({ user: circulation.createStudent(body) }));
  post('/api/auth/logout', PUBLIC, ({ req, token, res }) => {
    if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    const isHttps = req.headers['x-forwarded-proto'] === 'https';
    res.setHeader('Set-Cookie', `sl_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${isHttps ? '; Secure' : ''}`);
    return { ok: true };
  });
  get('/api/auth/me', ANY, ({ user }) => ({ user: publicUser(user) }));
  post('/api/auth/password', ANY, ({ user, body }) => {
    if (!verifyPassword(body.currentPassword || '', user.password_hash)) throw new HttpError(401, 'Current password is incorrect.');
    if (String(body.newPassword || '').length < 6) throw new HttpError(422, 'New password must be at least 6 characters.');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(require('./src/auth-crypto').hashPassword(body.newPassword), user.id);
    return { ok: true };
  });

  // ---------------------------------------------------------------- global book discovery
  get('/api/meta', PUBLIC, () => ({ languages: LANGUAGES.map(([iso, , name]) => ({ code: iso, name })), currentYear: new Date().getFullYear() }));

  get('/api/discover/search', PUBLIC, async ({ query, user, req }) => {
    const q = String(query.q || '').trim();
    rateLimit(req, user);
    const isbn = looksLikeIsbn(q);
    const yearFrom = parseYear(query.yearFrom);
    const yearTo = parseYear(query.yearTo);
    if (yearFrom && yearTo && yearFrom > yearTo) throw new HttpError(400, 'The "from" year must be before the "to" year.');
    const lang = query.lang && LANGUAGES.some(([iso]) => iso === query.lang) ? query.lang : null;
    const results = isbn
      ? await discovery.searchIsbn(isbn)
      : await discovery.search({ query: q, page: query.page, lang, yearFrom, yearTo, source: query.source });
    return annotate(structuredClone(results), user);
  });

  get('/api/discover/suggest', PUBLIC, async ({ query }) => {
    const q = String(query.q || '').trim();
    if (q.length < 3) return { suggestions: [], local: [] };
    const local = catalogue.listEditions({ search: q, pageSize: 4 }).items.map((e) => ({ id: e.id, title: e.title, author: e.authors[0] || null, year: e.publicationYear }));
    return { suggestions: await discovery.suggest(q), local };
  });

  get('/api/discover/book/:source/:sourceId', PUBLIC, async ({ params, user }) => {
    const d = structuredClone(await discovery.details(params.source, decodeURIComponent(params.sourceId)));
    d.record.availability = catalogue.availabilityFor(d.record);
    d.otherEditions = d.otherEditions.map((e) => ({ ...e, availability: catalogue.availabilityFor(e) }));
    d.requests = circulation.requestsForRecord(user, d.record);
    if (d.record.availability.editionId && user && user.role === 'student') d.myReservation = circulation.myReservationFor(user.id, d.record.availability.editionId) || null;
    return d;
  });

  // Public / students: live check whether the physical library owns a discovered book.
  get('/api/discover/availability/:source/:sourceId', PUBLIC, async ({ params }) => {
    const rec = await discovery.recordForImport(params.source, decodeURIComponent(params.sourceId));
    return { availability: catalogue.availabilityFor(rec), checkedAt: nowIso() };
  });

  get('/api/discover/status', LIB, () => discovery.status());

  // ---------------------------------------------------------------- inventory (physical copies)
  post('/api/inventory/import', LIB, async ({ body, user }) => {
    const rec = await discovery.recordForImport(String(body.source || ''), String(body.sourceId || ''));
    const result = catalogue.importDiscovered(rec, body, user.id, (editionId) => circulation.allocateHolds(editionId));
    return { ...result, edition: catalogue.getEdition(result.editionId) };
  });
  get('/api/editions', PUBLIC, ({ query }) => catalogue.listEditions({ search: String(query.q || '').trim(), page: Math.max(1, Number(query.page) || 1), onlyAvailable: query.available === '1' }));
  get('/api/editions/:id', PUBLIC, ({ params, user }) => {
    circulation.expireHolds();
    const id = intParam(params.id);
    const e = catalogue.getEdition(id);
    e.availability = catalogue.availabilityFor(e);
    if (user && user.role === 'librarian') e.copyList = catalogue.listCopies(id);
    else e.copyList = catalogue.listCopies(id).map((c) => ({ accession_number: c.accession_number, shelf_location: c.shelf_location, rack_number: c.rack_number, department: c.department, status: c.status, due_at: c.due_at }));
    if (user && user.role === 'student') e.myReservation = circulation.myReservationFor(user.id, id) || null;
    e.waiting = db.prepare("SELECT COUNT(*) AS n FROM reservations WHERE edition_id = ? AND status = 'waiting'").get(id).n;
    return e;
  });
  post('/api/editions/:id/copies', LIB, ({ params, body, user }) => catalogue.addCopiesToEdition(intParam(params.id), body, user.id, (id) => circulation.allocateHolds(id)));
  patch('/api/copies/:id', LIB, ({ params, body }) => {
    const copy = catalogue.updateCopy(intParam(params.id), body);
    if (copy.status === 'available') circulation.allocateHolds(copy.edition_id);
    return copy;
  });
  del('/api/copies/:id', LIB, ({ params }) => catalogue.deleteCopy(intParam(params.id)));

  // ---------------------------------------------------------------- circulation
  post('/api/loans/issue', LIB, ({ body, user }) => circulation.issue(body, user));
  post('/api/loans/return', LIB, ({ body, user }) => circulation.returnCopy(body, user));
  post('/api/loans/:id/renew', ANY, ({ params, user }) => circulation.renew(user, intParam(params.id)));
  get('/api/loans', ANY, ({ query, user }) => circulation.listLoans({ userId: user.role === 'librarian' ? (query.userId ? Number(query.userId) : null) : user.id, status: query.status || 'active' }));

  post('/api/reservations', ANY, ({ body, user }) => circulation.reserve(user, intParam(body.editionId)));
  get('/api/reservations', ANY, ({ query, user }) => circulation.listReservations({ userId: user.role === 'librarian' ? null : user.id, status: query.status || 'active' }));
  del('/api/reservations/:id', ANY, ({ params, user }) => circulation.cancelReservation(user, intParam(params.id)));

  post('/api/requests', PUBLIC, async ({ body, user }) => {
    const rec = await discovery.recordForImport(String(body.source || ''), String(body.sourceId || ''));
    return circulation.createRequest(user, rec, body.note, { requesterName: body.requesterName, requesterContact: body.requesterContact });
  });
  get('/api/requests', ANY, ({ query, user }) => circulation.listRequests({ userId: user.role === 'librarian' ? null : user.id, status: query.status || 'open' }));
  patch('/api/requests/:id', LIB, ({ params, body }) => circulation.updateRequest(intParam(params.id), body));
  del('/api/requests/:id', ANY, ({ params, user }) => circulation.cancelRequest(user, intParam(params.id)));

  get('/api/students', LIB, ({ query }) => circulation.listStudents(String(query.q || '').trim()));
  post('/api/students', LIB, ({ body }) => circulation.createStudent(body));
  get('/api/students/:id', LIB, ({ params }) => circulation.getStudent(intParam(params.id)));
  patch('/api/students/:id', LIB, ({ params, body }) => circulation.updateStudent(intParam(params.id), body));

  get('/api/stats', PUBLIC, ({ user }) => circulation.stats(user));

  get('/api/network-info', LIB, ({ req }) => {
    const port = server.address()?.port || config.port;
    const ifaces = getLanIPv4Addresses().map((i) => ({ ...i, url: `http://${i.address}:${port}/` }));
    return { host: config.host, port, requestHost: req.headers.host || null, urls: ifaces };
  });

  // ---------------------------------------------------------------- plumbing
  const PUBLIC_DIR = path.join(__dirname, 'public');
  const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };

  function isAllowedOrigin(origin, req) {
    if (!origin) return true;
    try {
      const parsed = new URL(origin);
      const fwdHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
      if (parsed.host === req.headers.host || (fwdHost && parsed.host === fwdHost)) return true;
      if (config.allowedOrigins.includes(origin)) return true;
      return isPrivateOrLanHostname(parsed.hostname);
    } catch {
      return false;
    }
  }

  function applyCors(req, res) {
    const origin = req.headers.origin;
    if (!origin) return true;
    if (!isAllowedOrigin(origin, req)) return false;
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    return true;
  }

  function send(res, status, body) {
    const json = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(json);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => { size += c.length; if (size > 1e6) { reject(new HttpError(413, 'Request body too large.')); req.destroy(); } else chunks.push(c); });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'Invalid JSON body.')); }
      });
      req.on('error', reject);
    });
  }

  function sessionUser(req) {
    const m = /(?:^|;\s*)sl_session=([a-f0-9]{64})/.exec(req.headers.cookie || '');
    if (!m) return { token: null, user: null };
    const row = db.prepare('SELECT u.*, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?').get(m[1]);
    if (!row || row.expires_at < nowIso() || !row.active) return { token: m[1], user: null };
    return { token: m[1], user: { ...row } };
  }

  function serveStatic(req, res, pathname) {
    let file = path.normalize(path.join(PUBLIC_DIR, decodeURIComponent(pathname)));
    if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC_DIR, 'index.html');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname === '/config.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(`window.__API_BASE__ = ${JSON.stringify(config.apiBaseUrl)};`);
    }
    if (!url.pathname.startsWith('/api/')) return serveStatic(req, res, url.pathname);
    const corsOk = applyCors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(corsOk ? 204 : 403);
      return res.end();
    }
    try {
      if (!corsOk) throw new HttpError(403, 'Cross-site request blocked.');
      const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
      if (!r) throw new HttpError(404, 'API route not found.');
      const m = r.re.exec(url.pathname);
      const params = Object.fromEntries(r.keys.map((k, i) => [k, m[i + 1]]));
      const { token, user } = sessionUser(req);
      if (r.auth && !user) throw new HttpError(401, 'Please sign in to continue.');
      if (r.auth === 'librarian' && user.role !== 'librarian') throw new HttpError(403, 'Only librarians can perform this action.');
      const body = ['POST', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      const result = await r.handler({ req, res, params, query: Object.fromEntries(url.searchParams), body, user, token });
      send(res, 200, result);
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500 && !(e instanceof HttpError)) console.error('[error]', e);
      send(res, status, { error: status >= 500 && !(e instanceof HttpError) ? 'Internal server error.' : e.message, details: e.details });
    }
  });

  setInterval(() => {
    try { cache.purgeExpired(); circulation.expireHolds(); db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(nowIso()); } catch (e) { console.error(e); }
  }, 10 * 60 * 1000).unref();

  return { server, db, discovery, catalogue, circulation };
}

if (require.main === module) {
  const { server } = createApp();
  server.listen(config.port, config.host, () => {
    const lan = getLanIPv4Addresses();
    console.log(`Smart Library listening on http://${config.host}:${config.port}`);
    console.log(`  Local:   http://localhost:${config.port}/`);
    if (lan.length) {
      for (const i of lan) console.log(`  Mobile (${i.name}): http://${i.address}:${config.port}/`);
    } else {
      console.log('  Mobile:  No active Wi-Fi/LAN IPv4 interface detected.');
    }
    console.log(`Google Books API key: ${config.googleBooksApiKey ? 'configured' : 'not set (using keyless access, Open Library supplements automatically)'}`);
  });
}

module.exports = { createApp };
