'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const { openDatabase, FICTIONAL_DEMO_TITLES } = require('../src/db');
const { isbn10to13, isbn13to10, cleanIsbn, looksLikeIsbn } = require('../src/util');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sl-test-')), 'library.db');
}

async function req(base, method, url, body, cookie) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  const setCookie = res.headers.get('set-cookie');
  return { status: res.status, data, cookie: setCookie ? setCookie.split(';')[0] : cookie };
}

describe('ISBN utilities', () => {
  it('converts between ISBN-10 and ISBN-13 accurately', () => {
    assert.equal(isbn10to13('0735211299'), '9780735211292');
    assert.equal(isbn13to10('9780735211292'), '0735211299');
    assert.equal(cleanIsbn('978-0-7352-1129-2'), '9780735211292');
    assert.equal(looksLikeIsbn('978-0-7352-1129-2'), '9780735211292');
    assert.equal(looksLikeIsbn('Atomic Habits'), null);
  });
});

describe('Fictional demo book removal', () => {
  it('starts an empty catalogue with zero fictional books and purges legacy demo rows', () => {
    const file = tmpDb();
    // Simulate a legacy database containing the developer-invented fictional books
    const legacy = new DatabaseSync(file);
    legacy.exec('CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT, author TEXT);');
    for (const t of FICTIONAL_DEMO_TITLES) legacy.prepare('INSERT INTO books (title, author) VALUES (?, ?)').run(t, 'Demo');
    legacy.close();

    const db = openDatabase(file);
    const remaining = db.prepare('SELECT title FROM books').all();
    assert.equal(remaining.length, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM editions').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM copies').get().n, 0);
    db.close();
  });
});

describe('Smart Library full workflow (mocked external APIs)', () => {
  let app, base, libCookie, stuCookie, stu2Cookie, origFetch;

  beforeEach(async () => {
    origFetch = global.fetch;
    global.fetch = async (url, opts) => {
      const u = String(url);
      if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return origFetch(url, opts);
      if (u.startsWith('https://www.googleapis.com/books/v1/volumes?')) {
        return new Response(JSON.stringify({
          totalItems: 1,
          items: [{
            id: 'GB_ATOMIC_1',
            volumeInfo: {
              title: 'Atomic Habits',
              authors: ['James Clear'],
              publisher: 'Penguin',
              publishedDate: '2018-10-16',
              description: 'Tiny Changes, Remarkable Results.',
              industryIdentifiers: [
                { type: 'ISBN_10', identifier: '0735211299' },
                { type: 'ISBN_13', identifier: '9780735211292' },
              ],
              language: 'en',
              infoLink: 'https://books.google.com/books?id=GB_ATOMIC_1',
            },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.startsWith('https://www.googleapis.com/books/v1/volumes/GB_ATOMIC_1')) {
        return new Response(JSON.stringify({
          id: 'GB_ATOMIC_1',
          volumeInfo: {
            title: 'Atomic Habits',
            authors: ['James Clear'],
            publisher: 'Penguin',
            publishedDate: '2018-10-16',
            description: 'Tiny Changes, Remarkable Results.',
            industryIdentifiers: [
              { type: 'ISBN_10', identifier: '0735211299' },
              { type: 'ISBN_13', identifier: '9780735211292' },
            ],
            language: 'en',
            infoLink: 'https://books.google.com/books?id=GB_ATOMIC_1',
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.startsWith('https://openlibrary.org/search.json')) {
        return new Response(JSON.stringify({
          numFound: 2,
          docs: [
            {
              key: '/works/OL17930368W',
              title: 'Atomic Habits',
              author_name: ['James Clear'],
              first_publish_year: 2018,
              language: ['eng'],
              edition_count: 15,
              editions: {
                docs: [{
                  key: '/books/OL27918581M',
                  title: 'Atomic Habits',
                  publisher: ['Avery'],
                  publish_date: ['2018'],
                  isbn: ['9780735211292'], // matches Google Books ISBN-13
                  language: ['eng'],
                }],
              },
            },
            {
              key: '/works/OL17930368W',
              title: 'Atomic Habits',
              author_name: ['James Clear'],
              first_publish_year: 2018,
              language: ['eng'],
              edition_count: 15,
              editions: {
                docs: [{
                  key: '/books/OL99999999M',
                  title: 'Atomic Habits (UK Paperback)',
                  publisher: ['Random House Business'],
                  publish_date: ['2019'],
                  isbn: ['9781847941831'], // distinct edition of the same work
                  language: ['eng'],
                }],
              },
            },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.startsWith('https://openlibrary.org/books/OL27918581M.json')) {
        return new Response(JSON.stringify({
          key: '/books/OL27918581M',
          title: 'Atomic Habits',
          publishers: ['Avery'],
          publish_date: '2018',
          isbn_13: ['9780735211292'],
          works: [{ key: '/works/OL17930368W' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.startsWith('https://openlibrary.org/books/OL99999999M.json')) {
        return new Response(JSON.stringify({
          key: '/books/OL99999999M',
          title: 'Atomic Habits (UK Paperback)',
          publishers: ['Random House Business'],
          publish_date: '2019',
          isbn_13: ['9781847941831'],
          works: [{ key: '/works/OL17930368W' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.startsWith('https://openlibrary.org/works/OL17930368W.json')) {
        return new Response(JSON.stringify({
          key: '/works/OL17930368W',
          title: 'Atomic Habits',
          first_publish_date: '2018',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    };

    app = createApp({ dbPath: tmpDb() });
    await new Promise((r) => app.server.listen(0, r));
    base = `http://127.0.0.1:${app.server.address().port}`;

    const libLogin = await req(base, 'POST', '/api/auth/login', { username: 'KAVIN M', password: 'Kavin1812@' });
    assert.equal(libLogin.status, 200);
    libCookie = libLogin.cookie;
    await req(base, 'POST', '/api/auth/register', { fullName: 'Asha', studentId: '22CS01', department: 'CS', password: 'secret12' });
    stuCookie = (await req(base, 'POST', '/api/auth/login', { username: '22CS01', password: 'secret12' })).cookie;
    await req(base, 'POST', '/api/auth/register', { fullName: 'Bala', studentId: '22CS02', department: 'CS', password: 'secret12' });
    stu2Cookie = (await req(base, 'POST', '/api/auth/login', { username: '22CS02', password: 'secret12' })).cookie;
  });

  afterEach(async () => {
    global.fetch = origFetch;
    await new Promise((r) => app.server.close(r));
    app.db.close();
  });

  it('merges primary + secondary catalogues, distinguishes external vs inventory, and handles full circulation', async () => {
    // 1. Student searches – Google Books is primary, Open Library supplements and merges duplicate ISBN
    const s1 = await req(base, 'GET', '/api/discover/search?q=Atomic%20Habits', null, stuCookie);
    assert.equal(s1.status, 200);
    assert.equal(s1.data.sources.google_books.role, 'primary');
    assert.equal(s1.data.sources.open_library.state, 'ok');
    assert.equal(s1.data.items.length, 2);
    assert.equal(s1.data.items[0].source, 'google_books');
    assert.equal(s1.data.items[0].alsoFoundIn[0].source, 'open_library');
    assert.equal(s1.data.items[0].availability.status, 'not_available');
    assert.equal(s1.data.items[0].availability.label, 'Not Available in Our Library');

    // 2. Student cannot register physical copies (403)
    const forbidden = await req(base, 'POST', '/api/inventory/import', {
      source: 'google_books', sourceId: 'GB_ATOMIC_1', copies: 1,
      accessionNumber: 'ACC-1', shelfLocation: 'A1', rackNumber: 'R1', department: 'General', acquisitionDate: '2026-01-10',
    }, stuCookie);
    assert.equal(forbidden.status, 403);

    // 3. Student requests unavailable book
    const bookReq = await req(base, 'POST', '/api/requests', { source: 'google_books', sourceId: 'GB_ATOMIC_1', note: 'Need for study' }, stuCookie);
    assert.equal(bookReq.status, 200);
    assert.equal(bookReq.data.status, 'pending');

    // 4. Librarian registers 1 physical copy from Google Books -> fulfills open request automatically
    const imp1 = await req(base, 'POST', '/api/inventory/import', {
      source: 'google_books', sourceId: 'GB_ATOMIC_1', copies: 1,
      accessionNumber: 'ACC-2026-0001', shelfLocation: 'Floor 1', rackNumber: 'R-04', department: 'General', acquisitionDate: '2026-01-10',
    }, libCookie);
    assert.equal(imp1.status, 200);
    assert.equal(imp1.data.fulfilledRequests, 1);
    const edId = imp1.data.editionId;

    // 5. Importing the matching Open Library edition adds copies to the SAME edition (no duplicate!)
    const impDup = await req(base, 'POST', '/api/inventory/import', {
      source: 'open_library', sourceId: 'OL27918581M', copies: 1,
      accessionNumber: 'ACC-2026-0002', shelfLocation: 'Floor 1', rackNumber: 'R-04', department: 'General', acquisitionDate: '2026-01-11',
    }, libCookie);
    assert.equal(impDup.status, 200);
    assert.equal(impDup.data.editionId, edId);
    assert.equal(impDup.data.createdEdition, false);

    // 6. Search now shows "Available in Our Library" for item 0, and "Availability needs verification" for the other edition
    const s2 = await req(base, 'GET', '/api/discover/search?q=Atomic%20Habits', null, stuCookie);
    assert.equal(s2.data.items[0].availability.status, 'available');
    assert.equal(s2.data.items[0].availability.label, 'Available in Our Library');
    assert.equal(s2.data.items[1].availability.status, 'needs_verification');
    assert.equal(s2.data.items[1].availability.label, 'Availability needs verification');

    // 7. Librarian imports the second edition -> distinct edition under the same work
    const imp2 = await req(base, 'POST', '/api/inventory/import', {
      source: 'open_library', sourceId: 'OL99999999M', copies: 1,
      accessionNumber: 'ACC-2026-0003', shelfLocation: 'Floor 1', rackNumber: 'R-05', department: 'General', acquisitionDate: '2026-01-12',
    }, libCookie);
    assert.equal(imp2.status, 200);
    assert.notEqual(imp2.data.editionId, edId);
    assert.equal(imp2.data.edition.workId, imp1.data.edition.workId);

    // 8. Circulation: issue both copies of edId, then test "All Copies Currently Issued" + reservation queue
    const i1 = await req(base, 'POST', '/api/loans/issue', { accessionNumber: 'ACC-2026-0001', studentId: '22CS01' }, libCookie);
    assert.equal(i1.status, 200);
    const i2 = await req(base, 'POST', '/api/loans/issue', { accessionNumber: 'ACC-2026-0002', studentId: '22CS02' }, libCookie);
    assert.equal(i2.status, 200);

    const avIssued = await req(base, 'GET', '/api/discover/availability/google_books/GB_ATOMIC_1', null, stuCookie);
    assert.equal(avIssued.data.availability.status, 'all_issued');

    // Third student reserves
    await req(base, 'POST', '/api/auth/register', { fullName: 'Chitra', studentId: '22CS03', department: 'IT', password: 'secret12' });
    const stu3Cookie = (await req(base, 'POST', '/api/auth/login', { username: '22CS03', password: 'secret12' })).cookie;
    const res1 = await req(base, 'POST', '/api/reservations', { editionId: edId }, stu3Cookie);
    assert.equal(res1.status, 200);
    assert.equal(res1.data.status, 'waiting');

    // Return copy -> hold automatically placed for Chitra
    const ret1 = await req(base, 'POST', '/api/loans/return', { accessionNumber: 'ACC-2026-0001' }, libCookie);
    assert.equal(ret1.status, 200);
    assert.equal(ret1.data.heldFor.student_id, '22CS03');

    // Wrong student cannot issue the held copy
    const wrongIssue = await req(base, 'POST', '/api/loans/issue', { accessionNumber: 'ACC-2026-0001', studentId: '22CS01' }, libCookie);
    assert.equal(wrongIssue.status, 409);

    // Chitra issues the held copy -> reservation fulfilled
    const rightIssue = await req(base, 'POST', '/api/loans/issue', { accessionNumber: 'ACC-2026-0001', studentId: '22CS03' }, libCookie);
    assert.equal(rightIssue.status, 200);
    const stu3Res = await req(base, 'GET', '/api/reservations?status=fulfilled', null, stu3Cookie);
    assert.equal(stu3Res.data.length, 1);

    // 9. Copy management & student deactivation
    const edDetails = await req(base, 'GET', `/api/editions/${imp2.data.editionId}`, null, libCookie);
    const copyId = edDetails.data.copyList[0].id;
    const updCopy = await req(base, 'PATCH', `/api/copies/${copyId}`, { shelfLocation: 'Floor 2', rackNumber: 'R-09', department: 'General', status: 'damaged' }, libCookie);
    assert.equal(updCopy.status, 200);
    assert.equal(updCopy.data.status, 'damaged');
    const delCopy = await req(base, 'DELETE', `/api/copies/${copyId}`, null, libCookie);
    assert.equal(delCopy.status, 200);

    const students = await req(base, 'GET', '/api/students?q=Asha', null, libCookie);
    assert.equal(students.status, 200);
    assert.equal(students.data.length, 1);
  });

  it('supports unauthenticated Public Use while keeping librarian endpoints protected', async () => {
    // Public search & details work with no cookie
    const pubSearch = await req(base, 'GET', '/api/discover/search?q=Atomic%20Habits');
    assert.equal(pubSearch.status, 200);
    assert.equal(pubSearch.data.viewerRole, 'public');
    assert.ok(pubSearch.data.items.length > 0);

    const pubDet = await req(base, 'GET', '/api/discover/book/google_books/GB_ATOMIC_1');
    assert.equal(pubDet.status, 200);
    assert.equal(pubDet.data.record.title, 'Atomic Habits');

    // Public book request works without login (requires requesterName)
    const badReq = await req(base, 'POST', '/api/requests', { source: 'google_books', sourceId: 'GB_ATOMIC_1', note: 'Please buy' });
    assert.equal(badReq.status, 422);
    const pubReq = await req(base, 'POST', '/api/requests', {
      source: 'google_books', sourceId: 'GB_ATOMIC_1', requesterName: 'Meena Public', requesterContact: 'meena@example.org', note: 'Please acquire',
    });
    assert.equal(pubReq.status, 200);
    assert.equal(pubReq.data.full_name, 'Meena Public');

    // Librarian can see the public request
    const libReqs = await req(base, 'GET', '/api/requests?status=open', null, libCookie);
    assert.equal(libReqs.status, 200);
    assert.ok(libReqs.data.some((r) => r.full_name === 'Meena Public'));

    // Public user cannot access librarian / private endpoints
    assert.equal((await req(base, 'POST', '/api/inventory/import', { source: 'google_books', sourceId: 'GB_ATOMIC_1', copies: 1 })).status, 401);
    assert.equal((await req(base, 'GET', '/api/students')).status, 401);
    assert.equal((await req(base, 'GET', '/api/requests')).status, 401);
    assert.equal((await req(base, 'GET', '/api/editions')).status, 200);
  });

  it('supports LAN CORS preflight, dynamic /config.js, and blocks untrusted external origins', async () => {
    const cfg = await fetch(`${base}/config.js`);
    assert.equal(cfg.status, 200);
    assert.match(await cfg.text(), /window\.__API_BASE__\s*=/);

    const lanOrigin = 'http://192.168.1.50:3000';
    const pre = await fetch(`${base}/api/discover/search?q=Atomic%20Habits`, {
      method: 'OPTIONS',
      headers: { Origin: lanOrigin, 'Access-Control-Request-Method': 'GET' },
    });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), lanOrigin);
    assert.equal(pre.headers.get('access-control-allow-credentials'), 'true');

    const badOrigin = await fetch(`${base}/api/requests`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example.com', 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'google_books', sourceId: 'GB_ATOMIC_1', requesterName: 'Test' }),
    });
    assert.equal(badOrigin.status, 403);

    const net = await req(base, 'GET', '/api/network-info', null, libCookie);
    assert.equal(net.status, 200);
    assert.equal(net.data.host, '0.0.0.0');
    assert.ok(Array.isArray(net.data.urls));

    // Public HTTPS tunnel / reverse proxy headers (X-Forwarded-Host + X-Forwarded-Proto)
    const proxyOrigin = 'https://smart-library.trycloudflare.com';
    const proxiedLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: proxyOrigin,
        'x-forwarded-host': 'smart-library.trycloudflare.com',
        'x-forwarded-proto': 'https',
      },
      body: JSON.stringify({ username: 'KAVIN M', password: 'Kavin1812@' }),
    });
    assert.equal(proxiedLogin.status, 200);
    assert.equal(proxiedLogin.headers.get('access-control-allow-origin'), proxyOrigin);
    assert.match(proxiedLogin.headers.get('set-cookie') || '', /;\s*Secure/i);
  });

  it('falls back cleanly when Google Books returns 429 and returns 429/502 if both catalogues fail', async () => {
    const prevFetch = global.fetch;
    global.fetch = async (url, opts) => {
      const u = String(url);
      if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return prevFetch(url, opts);
      if (u.startsWith('https://www.googleapis.com/')) return new Response('rate limit', { status: 429 });
      if (u.startsWith('https://openlibrary.org/search.json')) {
        return new Response(JSON.stringify({
          numFound: 1,
          docs: [{
            key: '/works/OL15677384W',
            title: 'Ponniyin Selvan',
            author_name: ['Kalki Krishnamurthy'],
            first_publish_year: 1954,
            language: ['tam'],
            editions: { docs: [{ key: '/books/OL24608918M', title: 'Ponniyin Selvan', language: ['tam'], publish_date: ['2008'] }] },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    };

    const res1 = await req(base, 'GET', '/api/discover/search?q=Ponniyin%20Selvan', null, stuCookie);
    assert.equal(res1.status, 200);
    assert.equal(res1.data.sources.google_books.state, 'error');
    assert.equal(res1.data.sources.open_library.role, 'fallback');
    assert.equal(res1.data.items[0].title, 'Ponniyin Selvan');

    // Now force Open Library to fail too
    global.fetch = async (url, opts) => {
      const u = String(url);
      if (u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost')) return prevFetch(url, opts);
      return new Response('down', { status: 503 });
    };
    const res2 = await req(base, 'GET', '/api/discover/search?q=UnknownBookXYZ', null, stuCookie);
    assert.equal(res2.status, 502);
    assert.ok(res2.data.error);
  });
});
