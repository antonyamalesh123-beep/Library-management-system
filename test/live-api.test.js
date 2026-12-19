'use strict';
// Live integration test against real external catalogue APIs (Google Books + Open Library).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');

function tmpDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sl-live-')), 'library.db');
}

async function req(base, method, url, body, cookie) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  const setCookie = res.headers.get('set-cookie');
  return { status: res.status, data, cookie: setCookie ? setCookie.split(';')[0] : cookie };
}

describe('Live Global Book Finder API tests', () => {
  let app, base, libCookie, stuCookie;

  before(async () => {
    app = createApp({ dbPath: tmpDb() });
    await new Promise((r) => app.server.listen(0, r));
    base = `http://127.0.0.1:${app.server.address().port}`;
    libCookie = (await req(base, 'POST', '/api/auth/login', { username: 'KAVIN M', password: 'Kavin1812@' })).cookie;
    await req(base, 'POST', '/api/auth/register', { fullName: 'Test Student', studentId: 'TEST01', department: 'Tamil', password: 'password12' });
    stuCookie = (await req(base, 'POST', '/api/auth/login', { username: 'TEST01', password: 'password12' })).cookie;
  });

  after(async () => {
    await new Promise((r) => app.server.close(r));
    app.db.close();
  });

  const requiredSearches = [
    ['Atomic Habits', /atomic habits/i],
    ['Wings of Fire', /wings of fire/i],
    ['Thirukkural', /thirukkural|tirukkural|kural/i],
    ['Ponniyin Selvan', /ponniyin selvan/i],
    ['Pride and Prejudice', /pride and prejudice/i],
  ];

  for (const [query, expectedTitle] of requiredSearches) {
    it(`searches genuine external catalogues for "${query}" and shows Not Available until registered`, async () => {
      const r = await req(base, 'GET', `/api/discover/search?q=${encodeURIComponent(query)}`, null, stuCookie);
      assert.equal(r.status, 200, `Unexpected HTTP ${r.status}: ${r.data.error}`);
      assert.ok(r.data.items.length > 0, `Expected genuine results for "${query}"`);
      assert.ok(r.data.items.some((b) => expectedTitle.test(b.title)), `Expected a result matching ${expectedTitle}`);
      for (const item of r.data.items) {
        assert.ok(['google_books', 'open_library'].includes(item.source));
        assert.ok(item.sourceId);
        assert.ok(item.infoLink);
        assert.equal(item.availability.status, 'not_available', `"${item.title}" must NOT falsely appear as available`);
        assert.equal(item.availability.label, 'Not Available in Our Library');
      }
    });
  }

  it('supports historical pre-1900 filtering, Tamil language filtering, details loading, and inventory registration', async () => {
    const hist = await req(base, 'GET', '/api/discover/search?q=Pride%20and%20Prejudice&yearTo=1899', null, stuCookie);
    assert.equal(hist.status, 200);
    assert.ok(hist.data.items.length > 0);
    assert.ok(hist.data.items.every((b) => (b.firstPublishYear && b.firstPublishYear <= 1899) || (b.publicationYear && b.publicationYear <= 1899)));

    const tamil = await req(base, 'GET', '/api/discover/search?q=Ponniyin%20Selvan&lang=ta', null, stuCookie);
    assert.equal(tamil.status, 200);
    assert.ok(tamil.data.items.length > 0);

    const picked = tamil.data.items[0];
    const det = await req(base, 'GET', `/api/discover/book/${picked.source}/${encodeURIComponent(picked.sourceId)}`, null, stuCookie);
    assert.equal(det.status, 200);
    assert.ok(det.data.record.title);
    assert.ok(det.data.record.infoLink);

    // Librarian imports this genuine book into physical inventory; unimported books remain unavailable
    const imp = await req(base, 'POST', '/api/inventory/import', {
      source: picked.source, sourceId: picked.sourceId, copies: 2,
      accessionNumber: 'ACC-2026-1001', shelfLocation: 'Tamil Wing', rackNumber: 'T-02',
      department: 'Tamil', acquisitionDate: '2026-02-01',
    }, libCookie);
    assert.equal(imp.status, 200);
    assert.deepEqual(imp.data.accessionNumbers, ['ACC-2026-1001', 'ACC-2026-1002']);

    const checkOwned = await req(base, 'GET', `/api/discover/availability/${picked.source}/${encodeURIComponent(picked.sourceId)}`, null, stuCookie);
    assert.equal(checkOwned.data.availability.status, 'available');
    assert.equal(checkOwned.data.availability.label, 'Available in Our Library');

    const otherSearch = await req(base, 'GET', '/api/discover/search?q=Atomic%20Habits', null, stuCookie);
    assert.equal(otherSearch.data.items[0].availability.status, 'not_available');
  });
});
