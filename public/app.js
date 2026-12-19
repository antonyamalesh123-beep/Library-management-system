'use strict';
/* Smart Library Management System – single-page front end (vanilla JS, no build step). */

// ------------------------------------------------------------------ helpers
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const app = $('#app');
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const NA = '<span class="na">Information unavailable</span>';
const isEmpty = (v) => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);
const val = (v) => (isEmpty(v) ? NA : esc(Array.isArray(v) ? v.join(', ') : v));
const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : null);
const extLink = (u, label) => (safeUrl(u) ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(label)} ↗</a>` : NA);
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const authorsOf = (a) => (Array.isArray(a) ? a : (() => { try { return JSON.parse(a || '[]'); } catch { return []; } })());
const state = { user: null, meta: null };
const SOURCE_LABEL = { google_books: 'Google Books', open_library: 'Open Library' };

// Resolve API base dynamically (environment / meta override or current host — never hardcoded to localhost).
const API_BASE = (() => {
  if (typeof window.__API_BASE__ === 'string' && window.__API_BASE__.trim()) return window.__API_BASE__.trim().replace(/\/+$/, '');
  const meta = $('meta[name="api-base"]')?.content?.trim();
  if (meta) return meta.replace(/\/+$/, '');
  return window.location.origin;
})();
const STATIC_MODE = Boolean(
  window.__STATIC_PAGES__
  && !(typeof window.__API_BASE__ === 'string' && window.__API_BASE__.trim())
  && !$('meta[name="api-base"]')?.content?.trim()
);
const apiUrl = (u) => (/^https?:\/\//i.test(u) ? u : `${API_BASE}${u.startsWith('/') ? '' : '/'}${u}`);

async function api(method, url, body) {
  if (STATIC_MODE && window.__StaticLibraryApi) {
    return window.__StaticLibraryApi.request(method, url, body);
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw Object.assign(new Error('You appear to be offline. Please check your internet connection.'), { status: 0 });
  }
  let res;
  try {
    res = await fetch(apiUrl(url), { method, credentials: 'include', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  } catch {
    throw Object.assign(new Error('Cannot reach the library server. Please check your connection.'), { status: 0 });
  }
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  if (res.status === 401 && !url.startsWith('/api/auth/')) { state.user = null; go('#/login'); }
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (HTTP ${res.status})`), { status: res.status, details: data.details });
  return data;
}

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

function modal(html, onMount) {
  const m = $('#modal');
  m.innerHTML = `<div class="card" role="dialog" aria-modal="true">${html}</div>`;
  m.hidden = false;
  const close = () => { m.hidden = true; m.innerHTML = ''; };
  m.onclick = (e) => { if (e.target === m || e.target.closest('[data-close]')) close(); };
  if (onMount) onMount(m, close);
  const f = m.querySelector('input, textarea, select, button.primary');
  if (f) f.focus();
  return close;
}

function go(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

function busy(btn, on, label) {
  if (!btn) return;
  if (on) { btn.dataset.label = btn.innerHTML; btn.disabled = true; btn.innerHTML = `<span class="spinner" style="width:16px;height:16px;border-width:2px"></span> ${label || 'Working…'}`; }
  else { btn.disabled = false; if (btn.dataset.label) btn.innerHTML = btn.dataset.label; }
}

function formData(form) {
  return Object.fromEntries(new FormData(form).entries());
}

function coverHtml(url, title, cls = 'cover') {
  if (safeUrl(url)) return `<img class="${cls}" src="${esc(url)}" alt="Cover of ${esc(title)}" loading="lazy" referrerpolicy="no-referrer" data-title="${esc(title)}" onerror="coverFail(this)">`;
  return coverPlaceholder(title, cls);
}
function coverPlaceholder(title, cls = 'cover') {
  return `<div class="cover-ph ${cls === 'cover' ? '' : cls}"><strong>${esc(title || '')}</strong><span>No cover available</span></div>`;
}
window.coverFail = (img) => { img.outerHTML = coverPlaceholder(img.dataset.title, img.className); };

const AV_ICON = { available: '✔', not_available: '✖', all_issued: '⏳', needs_verification: '?' };
const availabilityBadge = (a) => (a ? `<span class="badge ${esc(a.status)}">${AV_ICON[a.status] || ''} ${esc(a.label)}</span>` : '');
const globalBadge = () => '<span class="badge global">🌐 Found in Global Catalogue</span>';
const statusPill = (s, label) => `<span class="status ${esc(s)}">${esc(label || String(s).replace('_', ' '))}</span>`;

function stateBox(title, body, cls = '') {
  return `<div class="state-box ${cls}"><h2>${title}</h2>${body}</div>`;
}
function errorBox(e, retry = true) {
  return stateBox('Something went wrong', `<p class="muted">${esc(e.message)}</p>${retry ? '<button class="btn primary" data-action="retry">↻ Retry</button>' : ''}`, 'error');
}
const loading = (text = 'Loading…') => `<div class="loader"><div class="spinner"></div><span>${esc(text)}</span></div>`;

// ------------------------------------------------------------------ router
const ROUTES = [
  [/^\/login$/, viewLogin, 'auth'],
  [/^\/register$/, viewRegister, 'auth'],
  [/^\/$/, viewHome, 'public'],
  [/^\/discover$/, viewDiscover, 'public'],
  [/^\/discover\/book\/([a-z_]+)\/([^/]+)$/, viewDiscoverBook, 'public'],
  [/^\/import\/([a-z_]+)\/([^/]+)$/, viewImport, 'librarian'],
  [/^\/catalogue$/, viewCatalogue, 'public'],
  [/^\/catalogue\/(\d+)$/, viewEdition, 'public'],
  [/^\/circulation$/, viewCirculation, 'librarian'],
  [/^\/reservations$/, viewReservations, 'member'],
  [/^\/requests$/, viewRequests, 'member'],
  [/^\/students$/, viewStudents, 'librarian'],
  [/^\/students\/(\d+)$/, viewStudent, 'librarian'],
  [/^\/account$/, viewAccount, 'member'],
];
let renderSeq = 0;
const stale = (seq) => seq !== renderSeq;

function parseHash() {
  const h = location.hash.slice(1) || '/';
  const i = h.indexOf('?');
  const path = i >= 0 ? h.slice(0, i) : h;
  return { path: path || '/', query: Object.fromEntries(new URLSearchParams(i >= 0 ? h.slice(i + 1) : '')) };
}

async function render() {
  const seq = ++renderSeq;
  const { path, query } = parseHash();
  let match = null;
  let found = null;
  for (const r of ROUTES) { match = r[0].exec(path); if (match) { found = r; break; } }
  if (!found) { renderChrome(path); app.innerHTML = stateBox('Page not found', '<a class="btn" href="#/">Go to home</a>'); return; }
  const [, view, access] = found;
  if (!state.user && (access === 'member' || access === 'librarian')) return go('#/login');
  if (state.user && access === 'auth') return go('#/');
  renderChrome(path, access === 'auth');
  if (access === 'librarian' && state.user?.role !== 'librarian') {
    app.innerHTML = stateBox('Librarians only', '<p class="muted">Please sign in with the librarian account to access this section.</p><a class="btn primary" href="#/login?mode=librarian">Librarian Login</a>');
    return;
  }
  window.scrollTo(0, 0);
  try {
    await view({ params: match.slice(1).map(decodeURIComponent), query, seq });
  } catch (e) {
    if (!stale(seq)) app.innerHTML = errorBox(e);
  }
}

function setMenuOpen(open) {
  const nav = $('#nav');
  const toggle = $('#navToggle');
  const backdrop = $('#navBackdrop');
  if (!nav) return;
  nav.classList.toggle('open', open);
  if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (backdrop) backdrop.hidden = !open;
}

function renderChrome(path, hideTop = false) {
  const top = $('#topbar');
  setMenuOpen(false);
  if (hideTop) { top.hidden = true; return; }
  top.hidden = false;
  if (!state.user) {
    const links = [
      ['#/discover', 'Global Book Finder', path === '/' || path.startsWith('/discover')],
      ['#/catalogue', 'Library Inventory', path.startsWith('/catalogue')],
    ];
    $('#nav').innerHTML = links.map(([h, l, a]) => `<a href="${h}" class="${a ? 'active' : ''}">${l}</a>`).join('');
    $('#userbox').innerHTML = `<span class="role-pill public">Public Use</span>
      <a class="btn sm" href="#/login?mode=student">Student Sign In</a>
      <a class="btn sm primary" href="#/login?mode=librarian">Librarian Login</a>`;
    return;
  }
  const lib = state.user.role === 'librarian';
  const links = [
    ['#/', 'Dashboard', path === '/'],
    ['#/discover', 'Global Book Finder', path.startsWith('/discover') || path.startsWith('/import')],
    ['#/catalogue', 'Library Inventory', path.startsWith('/catalogue')],
    ...(lib ? [['#/circulation', 'Issue / Return', path === '/circulation']] : []),
    ['#/reservations', 'Reservations', path === '/reservations'],
    ['#/requests', lib ? 'Book Requests' : 'My Requests', path === '/requests'],
    ...(lib ? [['#/students', 'Students', path.startsWith('/students')]] : []),
  ];
  $('#nav').innerHTML = links.map(([h, l, a]) => `<a href="${h}" class="${a ? 'active' : ''}">${l}</a>`).join('');
  $('#userbox').innerHTML = `<span>${esc(state.user.fullName)}</span><span class="role-pill ${esc(state.user.role)}">${esc(state.user.role)}</span>
    <a class="btn sm ghost" href="#/account" title="Account">⚙</a><button class="btn sm" id="logoutBtn">Sign out</button>`;
  $('#logoutBtn').onclick = async () => { await api('POST', '/api/auth/logout').catch(() => {}); state.user = null; go('#/'); };
}
$('#navToggle').onclick = () => setMenuOpen(!$('#nav').classList.contains('open'));
$('#navBackdrop').onclick = () => setMenuOpen(false);
$('#nav').addEventListener('click', (e) => { if (e.target.closest('a')) setMenuOpen(false); });
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') setMenuOpen(false); });

// ------------------------------------------------------------------ auth views
function authLayout(inner) {
  return `<div class="auth-wrap">
    <section class="auth-hero">
      <h1>Smart Library</h1>
      <p>Two-mode access for <strong>Librarians</strong> and <strong>Public Visitors / Students</strong> — powered by Google Books and Open Library.</p>
      <ul>
        <li><b>Public Use:</b> Search genuine books worldwide, check physical library availability &amp; request books</li>
        <li><b>Librarian:</b> Register physical copies, manage inventory, issue/return &amp; approve requests</li>
        <li>Ancient classics, historical publications and new releases</li>
      </ul>
    </section>
    <section class="auth-form">${inner}</section>
  </div>`;
}

function viewLogin({ query }) {
  const mode = query.mode === 'student' ? 'student' : 'librarian';
  if (STATIC_MODE) {
    app.innerHTML = authLayout(`<div class="card">
      <div class="mode-tabs">
        <a href="#/login?mode=librarian" class="${mode === 'librarian' ? 'active' : ''}">Librarian Login</a>
        <a href="#/login?mode=student" class="${mode === 'student' ? 'active' : ''}">Student Sign In</a>
      </div>
      <h2>${mode === 'librarian' ? 'Librarian sign in' : 'Student sign in'}</h2>
      <div class="notice info" style="margin:.75rem 0">
        <b>GitHub Pages Static Mode:</b> Account login, student registration, and physical book issue/return circulation require the Smart Library Node.js + SQLite backend server and cannot run on static GitHub Pages.
      </div>
      <p class="muted small">Public visitors can still use the live <b>Global Book Finder</b> (Google Books &amp; Open Library) and browse the physical <b>Library Inventory</b> below.</p>
      <div style="margin-top:1rem;display:grid;gap:.5rem">
        <a class="btn primary" href="#/discover" style="width:100%">🌐 Open Global Book Finder</a>
        <a class="btn" href="#/catalogue" style="width:100%">📚 Browse Library Inventory</a>
      </div>
    </div>`);
    return;
  }
  app.innerHTML = authLayout(`<form class="card" id="loginForm">
    <div class="mode-tabs">
      <a href="#/login?mode=librarian" class="${mode === 'librarian' ? 'active' : ''}">Librarian Login</a>
      <a href="#/login?mode=student" class="${mode === 'student' ? 'active' : ''}">Student Sign In</a>
    </div>
    <h2>${mode === 'librarian' ? 'Librarian sign in' : 'Student sign in'}</h2>
    <p class="muted small">${mode === 'librarian'
      ? 'Sign in with your librarian username and password to manage physical inventory and circulation.'
      : 'Students sign in with their student ID to reserve books and track loans.'}</p>
    <div class="field"><label for="u">${mode === 'librarian' ? 'Librarian username' : 'Student ID'}</label>
      <input id="u" name="username" autocomplete="username" placeholder="${mode === 'librarian' ? 'Enter librarian username' : 'Enter student ID'}" required></div>
    <div class="field"><label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required></div>
    <button class="btn primary" style="width:100%">Sign in</button>
    <div style="margin-top:1rem;padding-top:.85rem;border-top:1px solid var(--border);display:grid;gap:.5rem">
      <a class="btn" href="#/discover" style="width:100%">🌐 Continue in Public Use (No login required)</a>
      ${mode === 'student' ? '<p class="small muted" style="margin:0;text-align:center">New student? <a href="#/register">Create an account</a></p>' : ''}
    </div>
  </form>`);
  $('#loginForm').onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button');
    busy(btn, true, 'Signing in…');
    try {
      const { user } = await api('POST', '/api/auth/login', formData(e.target));
      state.user = user;
      go('#/');
    } catch (err) { toast(err.message, 'error'); busy(btn, false); }
  };
}

function viewRegister() {
  if (STATIC_MODE) {
    app.innerHTML = authLayout(`<div class="card">
      <h2>Student registration</h2>
      <div class="notice info" style="margin:.75rem 0">
        <b>GitHub Pages Static Mode:</b> Creating student accounts requires the Smart Library backend server + database.
      </div>
      <a class="btn primary" href="#/discover" style="width:100%">🌐 Continue in Public Use</a>
    </div>`);
    return;
  }
  app.innerHTML = authLayout(`<form class="card" id="regForm">
    <h2>Student registration</h2>
    <div class="field"><label>Full name</label><input name="fullName" required></div>
    <div class="grid-2">
      <div class="field"><label>Student ID</label><input name="studentId" required></div>
      <div class="field"><label>Department</label><input name="department" required></div>
    </div>
    <div class="grid-2">
      <div class="field"><label>Email</label><input name="email" type="email"></div>
      <div class="field"><label>Phone</label><input name="phone"></div>
    </div>
    <div class="field"><label>Password</label><input name="password" type="password" minlength="6" required></div>
    <button class="btn primary" style="width:100%">Create account</button>
    <p class="small muted" style="margin-top:1rem">Already registered? <a href="#/login?mode=student">Sign in</a> · <a href="#/discover">Public Use</a></p>
  </form>`);
  $('#regForm').onsubmit = async (e) => {
    e.preventDefault();
    const data = formData(e.target);
    const btn = e.target.querySelector('button');
    busy(btn, true);
    try {
      await api('POST', '/api/auth/register', data);
      const { user } = await api('POST', '/api/auth/login', { username: data.studentId, password: data.password });
      state.user = user;
      toast('Welcome to Smart Library!', 'ok');
      go('#/');
    } catch (err) { toast(err.message, 'error'); busy(btn, false); }
  };
}

function viewAccount() {
  app.innerHTML = `<div class="page-head"><div><h1>My account</h1><p>${esc(state.user.fullName)} · ${esc(state.user.role)}${state.user.studentId ? ' · ' + esc(state.user.studentId) : ''}</p></div></div>
  <form class="card" id="pwForm" style="max-width:460px"><h2>Change password</h2>
    <div class="field"><label>Current password</label><input type="password" name="currentPassword" required></div>
    <div class="field"><label>New password</label><input type="password" name="newPassword" minlength="6" required></div>
    <button class="btn primary">Update password</button></form>`;
  $('#pwForm').onsubmit = async (e) => {
    e.preventDefault();
    try { await api('POST', '/api/auth/password', formData(e.target)); toast('Password updated', 'ok'); e.target.reset(); } catch (err) { toast(err.message, 'error'); }
  };
}

async function viewHome(ctx) {
  if (state.user) return viewDashboard(ctx);
  return viewDiscover(ctx);
}

function circulationChart(s) {
  const max = Math.max(1, s.copies, s.openRequests, s.activeReservations);
  const rows = [
    ['On the shelf', s.available, 'teal'],
    ['Issued', s.issued, 'amber'],
    ['On hold', s.onHold || 0, ''],
    ['Overdue', s.overdue, 'red'],
    ['Open requests', s.openRequests, ''],
  ];
  return `<div class="card" style="margin-top:1rem"><h2>Inventory &amp; circulation overview</h2>
    <div class="bar-chart">${rows.map(([label, n, cls]) => `<div class="bar-row">
      <span class="bar-label">${label}</span>
      <div class="bar-track"><div class="bar-fill ${cls}" style="width:${Math.round((n / max) * 100)}%"></div></div>
      <span class="bar-val">${n}</span>
    </div>`).join('')}</div></div>`;
}

// ------------------------------------------------------------------ dashboard
async function viewDashboard({ seq }) {
  app.innerHTML = loading('Loading dashboard…');
  const s = await api('GET', '/api/stats');
  if (stale(seq)) return;
  const quickSearch = `<form class="card quick-form" id="quick">
      <input name="q" placeholder="Enter any book name to discover books..." required minlength="2">
      <button class="btn primary">🔍 Discover</button></form>`;
  if (state.user.role === 'librarian') {
    app.innerHTML = `<div class="page-head"><div><h1>Librarian dashboard</h1><p>Physical inventory and circulation at a glance.</p></div>
      <div class="btn-row"><a class="btn primary" href="#/discover">+ Add books from Global Book Finder</a><a class="btn" href="#/circulation">Issue / Return</a></div></div>
      ${quickSearch}
      <div id="lanBanner"></div>
      <div class="stats" style="margin-top:1rem">
        <div class="stat accent"><div class="n">${s.titles}</div><div class="l">Titles in physical inventory</div></div>
        <div class="stat"><div class="n">${s.copies}</div><div class="l">Circulating copies</div></div>
        <div class="stat"><div class="n">${s.available}</div><div class="l">On the shelf</div></div>
        <div class="stat"><div class="n">${s.issued}</div><div class="l">Issued</div></div>
        <div class="stat"><div class="n">${s.overdue}</div><div class="l">Overdue loans</div></div>
        <div class="stat"><div class="n">${s.activeReservations}</div><div class="l">Active reservations</div></div>
        <div class="stat"><div class="n">${s.openRequests}</div><div class="l">Open book requests</div></div>
        <div class="stat"><div class="n">${s.students}</div><div class="l">Active students</div></div>
      </div>
      ${circulationChart(s)}
      ${s.titles === 0 ? `<div class="notice info" style="margin-top:1rem">The physical inventory is empty. Use the <a href="#/discover">Global Book Finder</a> to find a genuine book and register the copies your library actually owns.</div>` : ''}
      <div class="section-head"><h2>Recent circulation</h2><a href="#/circulation">View all</a></div>
      ${loanTable(s.recentLoans, { showStudent: true })}`;
    api('GET', '/api/network-info').then((net) => {
      if (stale(seq) || !net.urls || !net.urls.length) return;
      const el = $('#lanBanner');
      if (!el) return;
      el.innerHTML = `<div class="lan-banner"><div><b>📱 Mobile Access (Same Wi-Fi)</b><div class="small muted">Open on Android or iPhone connected to the same Wi-Fi:</div></div>
        <div class="btn-row">${net.urls.map((u) => `<span class="lan-url">${esc(u.url)}</span>`).join('')}</div></div>`;
    }).catch(() => {});
  } else {
    app.innerHTML = `<div class="page-head"><div><h1>Hello, ${esc(state.user.fullName)}</h1><p>Your loans, reservations and requests.</p></div></div>
      ${quickSearch}
      <div class="section-head"><h2>My current loans</h2></div>${loanTable(s.loans, { renew: true })}
      <div class="section-head"><h2>My reservations</h2><a href="#/reservations">Manage</a></div>${reservationTable(s.reservations, {})}
      <div class="section-head"><h2>My book requests</h2><a href="#/requests">View all</a></div>${requestTable(s.requests, {})}
      <div class="section-head"><h2>Reading history</h2></div>${loanTable(s.history, {})}`;
  }
  $('#quick').onsubmit = (e) => { e.preventDefault(); const q = formData(e.target).q.trim(); addRecent(q); go(`#/discover?q=${encodeURIComponent(q)}`); };
}

// ------------------------------------------------------------------ global book finder
const RECENT_KEY = 'sl_recent_searches';
const getRecent = () => { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch { return []; } };
function addRecent(q) {
  if (!q) return;
  const list = [q, ...getRecent().filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 8);
  localStorage.setItem(RECENT_KEY, JSON.stringify(list));
}

const YEAR_PRESETS = {
  any: ['Any year', null, null],
  pre1900: ['Before 1900 (classical & historical)', null, 1899],
  '1900-2000': ['1900 – 2000', 1900, 2000],
  post2000: ['After 2000', 2001, null],
  new: ['Newly published (last 2 years)', 'NEW', null],
  custom: ['Custom range…', null, null],
};

function yearRange(query) {
  const preset = YEAR_PRESETS[query.year] ? query.year : 'any';
  if (preset === 'custom') return { from: query.from || '', to: query.to || '' };
  const [, f, t] = YEAR_PRESETS[preset];
  return { from: f === 'NEW' ? new Date().getFullYear() - 1 : f || '', to: t || '' };
}

async function viewDiscover({ query, seq }) {
  if (!state.meta) state.meta = await api('GET', '/api/meta');
  const q = query.q || '';
  const year = YEAR_PRESETS[query.year] ? query.year : 'any';
  app.innerHTML = `
  <section class="discover-hero">
    <h1>Global Book Finder</h1>
    <p class="lead">Search genuine books from Google Books and Open Library — ancient classics, historical publications and the newest releases.</p>
    <form id="searchForm" autocomplete="off" role="search">
      <div class="searchbox">
        <div class="input-wrap">
          <svg class="search-icon" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <input class="big" id="q" name="q" value="${esc(q)}" placeholder="Enter any book name to discover books..." aria-label="Book name" maxlength="200">
          <button type="button" class="clear-btn" id="clearQ" title="Clear search" ${q ? '' : 'hidden'}>✕</button>
          <div class="suggestions" id="suggest" hidden></div>
        </div>
        <button class="btn search-btn" type="submit">Search</button>
      </div>
      <div class="filters">
        <div class="f"><label for="year">Publication year</label><select id="year" name="year">
          ${Object.entries(YEAR_PRESETS).map(([k, [l]]) => `<option value="${k}" ${k === year ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="f year-custom" id="customYears" ${year === 'custom' ? '' : 'hidden'}>
          <div><label>From</label><input type="number" name="from" min="1" max="${state.meta.currentYear}" value="${esc(query.from || '')}" placeholder="e.g. 1800"></div>
          <div><label>To</label><input type="number" name="to" min="1" max="${state.meta.currentYear}" value="${esc(query.to || '')}" placeholder="e.g. 1950"></div>
        </div>
        <div class="f"><label for="lang">Language</label><select id="lang" name="lang"><option value="">Any language</option>
          ${state.meta.languages.map((l) => `<option value="${l.code}" ${l.code === query.lang ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select></div>
        <div class="f"><label for="source">Catalogue</label><select id="source" name="source">
          <option value="all">All (Google Books first + Open Library)</option>
          <option value="google_books" ${query.source === 'google_books' ? 'selected' : ''}>Google Books only</option>
          <option value="open_library" ${query.source === 'open_library' ? 'selected' : ''}>Open Library only</option></select></div>
      </div>
      <div class="recent" id="recent"></div>
    </form>
  </section>
  <div id="results"></div>`;

  const form = $('#searchForm');
  const input = $('#q');
  const submit = (overrides = {}) => {
    const d = { ...formData(form), ...overrides };
    const text = (d.q || '').trim();
    if (text.length < 2) { toast('Please enter a book name (at least 2 characters).', 'error'); input.focus(); return; }
    const p = new URLSearchParams({ q: text });
    if (d.year && d.year !== 'any') p.set('year', d.year);
    if (d.year === 'custom') { if (d.from) p.set('from', d.from); if (d.to) p.set('to', d.to); }
    if (d.lang) p.set('lang', d.lang);
    if (d.source && d.source !== 'all') p.set('source', d.source);
    addRecent(text);
    go(`#/discover?${p}`);
  };
  form.onsubmit = (e) => { e.preventDefault(); hideSuggest(); submit(); };
  $('#year').onchange = (e) => { $('#customYears').hidden = e.target.value !== 'custom'; if (q && e.target.value !== 'custom') submit(); };
  $('#lang').onchange = () => q && submit();
  $('#source').onchange = () => q && submit();
  $('#clearQ').onclick = () => { input.value = ''; $('#clearQ').hidden = true; hideSuggest(); input.focus(); if (q) go('#/discover'); };
  renderRecent(submit);
  setupSuggestions(input, submit);
  if (!q) {
    input.focus();
    $('#results').innerHTML = `${STATIC_MODE ? '<div class="notice info" style="margin-bottom:1rem"><b>Public Static Website (GitHub Pages):</b> Global Book Finder searches Google Books &amp; Open Library live in your browser, and Library Inventory shows the physical library snapshot. Account login and shared circulation/book requests require a running backend server.</div>' : ''}<div class="state-box"><h2>Search the world's book catalogues</h2>
      <p class="muted">Type the name of any book and press <b>Enter</b>. Results come live from Google Books and Open Library.<br>
      A book found here is <b>not automatically</b> part of our physical library — each result shows whether our library actually holds a copy.</p>
      ${!state.user ? `<div class="btn-row" style="justify-content:center;margin-top:1rem">
        <a class="btn" href="#/catalogue">Browse Physical Inventory</a>
        <a class="btn primary" href="#/login?mode=librarian">Librarian Login</a>
        <a class="btn" href="#/login?mode=student">Student Sign In</a>
      </div>` : ''}</div>`;
    return;
  }
  await runSearch(query, seq);
}

function renderRecent(submit) {
  const box = $('#recent');
  const list = getRecent();
  if (!list.length) { box.innerHTML = ''; return; }
  box.innerHTML = `<span style="opacity:.8">Recent searches:</span>${list.map((r) => `<button type="button" class="chip" data-q="${esc(r)}">${esc(r)}</button>`).join('')}
    <button type="button" class="link-btn" id="clearRecent">Clear history</button>`;
  $$('.chip', box).forEach((b) => { b.onclick = () => { $('#q').value = b.dataset.q; submit({ q: b.dataset.q }); }; });
  $('#clearRecent').onclick = () => { localStorage.removeItem(RECENT_KEY); renderRecent(submit); };
}

let suggestTimer = null;
let suggestAbort = null;
function hideSuggest() { const s = $('#suggest'); if (s) s.hidden = true; }
function setupSuggestions(input, submit) {
  const box = $('#suggest');
  let active = -1;
  const items = () => $$('button', box);
  input.addEventListener('input', () => {
    $('#clearQ').hidden = !input.value;
    clearTimeout(suggestTimer);
    const v = input.value.trim();
    if (v.length < 3) { hideSuggest(); return; }
    suggestTimer = setTimeout(async () => {
      if (suggestAbort) suggestAbort.abort();
      suggestAbort = new AbortController();
      try {
        let data;
        if (STATIC_MODE && window.__StaticLibraryApi) {
          data = await window.__StaticLibraryApi.request('GET', `/api/discover/suggest?q=${encodeURIComponent(v)}`);
        } else {
          const res = await fetch(apiUrl(`/api/discover/suggest?q=${encodeURIComponent(v)}`), { credentials: 'include', signal: suggestAbort.signal });
          if (!res.ok) return;
          data = await res.json();
        }
        if (input.value.trim() !== v) return;
        const recent = getRecent().filter((r) => r.toLowerCase().includes(v.toLowerCase()) && r.toLowerCase() !== v.toLowerCase()).slice(0, 3);
        let html = '';
        if (data.local.length) html += '<div class="group">In our library</div>' + data.local.map((s) => `<button type="button" data-edition="${s.id}">📗 <span>${esc(s.title)}</span><span class="s-meta">${esc(s.author || '')}</span></button>`).join('');
        if (recent.length) html += '<div class="group">Recent searches</div>' + recent.map((r) => `<button type="button" data-q="${esc(r)}">🕘 <span>${esc(r)}</span></button>`).join('');
        if (data.suggestions.length) html += '<div class="group">Suggestions from global catalogues</div>' + data.suggestions.map((s) => `<button type="button" data-q="${esc(s.title)}">📖 <span>${esc(s.title)}</span><span class="s-meta">${esc([s.author, s.year].filter(Boolean).join(' · '))}</span></button>`).join('');
        box.innerHTML = html;
        box.hidden = !html;
        active = -1;
        items().forEach((b) => {
          b.onmousedown = (e) => e.preventDefault();
          b.onclick = () => {
            hideSuggest();
            if (b.dataset.edition) return go(`#/catalogue/${b.dataset.edition}`);
            input.value = b.dataset.q;
            submit({ q: b.dataset.q });
          };
        });
      } catch { /* suggestions are optional */ }
    }, 350);
  });
  input.addEventListener('keydown', (e) => {
    const list = items();
    if (box.hidden || !list.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length;
      list.forEach((b, i) => b.classList.toggle('active', i === active));
    } else if (e.key === 'Enter' && active >= 0) {
      e.preventDefault();
      list[active].click();
    } else if (e.key === 'Escape') hideSuggest();
  });
  input.addEventListener('blur', () => setTimeout(hideSuggest, 150));
}

function skeletonResults(n = 4) {
  return Array.from({ length: n }, () => `<div class="result"><div class="skeleton" style="width:100%;height:150px"></div>
    <div><div class="skeleton sk-line" style="width:55%;height:18px"></div><div class="skeleton sk-line" style="width:30%"></div>
    <div class="skeleton sk-line" style="width:80%"></div><div class="skeleton sk-line" style="width:70%"></div><div class="skeleton sk-line" style="width:40%"></div></div></div>`).join('');
}

async function runSearch(query, seq) {
  const box = $('#results');
  const { from, to } = yearRange(query);
  const page = Math.max(1, Number(query.page) || 1);
  const p = new URLSearchParams({ q: query.q, page: String(page) });
  if (from) p.set('yearFrom', from);
  if (to) p.set('yearTo', to);
  if (query.lang) p.set('lang', query.lang);
  if (query.source) p.set('source', query.source);
  box.innerHTML = `<div class="loader"><div class="book-loader"><span></span><span></span><span></span><span></span><span></span></div>
    <span>Searching ${query.source === 'open_library' ? 'Open Library' : query.source === 'google_books' ? 'Google Books' : 'Google Books and Open Library'} for “${esc(query.q)}”…</span></div>
    <div class="results">${skeletonResults()}</div>`;
  let data;
  try {
    data = await api('GET', `/api/discover/search?${p}`);
  } catch (e) {
    if (stale(seq)) return;
    const srcInfo = e.details && e.details.sources ? sourceBar({ sources: e.details.sources }) : '';
    box.innerHTML = srcInfo + stateBox(e.status === 429 ? 'Catalogues are busy' : 'Search failed',
      `<p class="muted">${esc(e.message)}</p><button class="btn primary" data-action="retry">↻ Retry search</button>`, 'error');
    return;
  }
  if (stale(seq)) return;
  const head = sourceBar(data);
  if (!data.items.length) {
    const filtered = from || to || query.lang || query.source;
    box.innerHTML = head + stateBox(`No books found for “${esc(data.query)}”`, `<p class="muted">No matching records were returned by the external catalogues.</p>
      <ul><li>Check the spelling, or try a shorter part of the title</li><li>Try the title in another script or transliteration (e.g. Tamil / English)</li>
      ${filtered ? '<li>Remove the year, language or catalogue filters</li>' : ''}${page > 1 ? '<li>Go back to the previous page</li>' : ''}</ul>
      <div class="btn-row" style="justify-content:center">${filtered ? `<a class="btn" href="#/discover?q=${encodeURIComponent(data.query)}">Clear filters</a>` : ''}${page > 1 ? '<button class="btn" data-action="page" data-delta="-1">← Previous page</button>' : ''}</div>`);
    return;
  }
  box.innerHTML = `${head}<div class="results">${data.items.map(resultCard).join('')}</div>
    <div class="pager">
      <button class="btn" data-action="page" data-delta="-1" ${page <= 1 ? 'disabled' : ''}>← Previous</button>
      <span class="info">Page ${page}${data.totalEstimate ? ` · about ${data.totalEstimate.toLocaleString()} catalogue matches` : ''}</span>
      <button class="btn" data-action="page" data-delta="1" ${data.hasMore ? '' : 'disabled'}>Next →</button>
    </div>`;
}

function sourceBar(data) {
  const chip = (key) => {
    const s = data.sources[key];
    if (!s) return '';
    const dot = s.state === 'ok' ? 'ok' : s.state === 'skipped' ? 'skip' : 'err';
    const text = s.state === 'ok' ? `${s.count} result${s.count === 1 ? '' : 's'}` : s.state === 'skipped' ? 'not searched' : (s.kind === 'rate_limited' ? 'rate-limited' : s.kind === 'timeout' ? 'timed out' : 'unavailable');
    return `<span class="source-chip" title="${esc(s.message || '')}"><span class="dot ${dot}"></span><b>${SOURCE_LABEL[key]}</b> ${esc(text)}</span>`;
  };
  const gErr = data.sources.google_books && data.sources.google_books.state === 'error';
  const oOk = data.sources.open_library && data.sources.open_library.state === 'ok';
  return `<div class="source-bar">${chip('google_books')}${chip('open_library')}
    ${data.cached ? '<span class="muted small">· served from cache</span>' : ''}${data.isbn ? `<span class="muted small">· ISBN lookup ${esc(data.isbn)}</span>` : ''}</div>
    ${gErr && oOk ? `<div class="notice">Google Books is temporarily unavailable (${esc(data.sources.google_books.message)}). Showing genuine results from Open Library instead.</div>` : ''}`;
}

function yearText(rec) {
  const parts = [];
  if (rec.publicationYear) parts.push(`${rec.publicationYear}`);
  if (rec.firstPublishYear && rec.firstPublishYear !== rec.publicationYear) parts.push(`first published ${rec.firstPublishYear}`);
  return parts.length ? esc(parts.join(' · ')) : NA;
}

function bookLink(rec) { return `#/discover/book/${rec.source}/${encodeURIComponent(rec.sourceId)}`; }

function actionButtons(rec, { compact = false, alreadyRequested = false } = {}) {
  const a = rec.availability || {};
  const role = state.user ? state.user.role : 'public';
  const lib = role === 'librarian';
  const btns = [];
  if (compact) btns.push(`<a class="btn sm primary" href="${bookLink(rec)}">View details</a>`);
  if (lib) {
    if (a.editionId) {
      btns.push(`<a class="btn sm" href="#/catalogue/${a.editionId}">Open in inventory</a>`);
      btns.push(`<a class="btn sm teal" href="#/import/${rec.source}/${encodeURIComponent(rec.sourceId)}">+ Add more copies</a>`);
    } else {
      btns.push(`<a class="btn sm teal" href="#/import/${rec.source}/${encodeURIComponent(rec.sourceId)}">+ Add to Library Inventory</a>`);
    }
  } else {
    if (a.status === 'available') btns.push(`<a class="btn sm teal" href="#/catalogue/${a.editionId}">View in our library</a>`);
    if (a.status === 'all_issued') {
      if (role === 'student') btns.push(`<button class="btn sm teal" data-action="reserve" data-edition="${a.editionId}">Reserve this book</button>`);
      else btns.push('<a class="btn sm teal" href="#/login?mode=student">Sign in to reserve</a>');
    }
    if (a.status === 'not_available' || a.status === 'needs_verification') {
      if (alreadyRequested) btns.push('<span class="badge available">✔ Already Requested</span>');
      else btns.push(`<button class="btn sm" data-action="request" data-source="${rec.source}" data-id="${esc(rec.sourceId)}" data-title="${esc(rec.title)}">📨 Request This Book</button>`);
    }
    btns.push(`<button class="btn sm ghost" data-action="check" data-source="${rec.source}" data-id="${esc(rec.sourceId)}">Check library availability</button>`);
  }
  return btns.join('');
}

function resultCard(rec) {
  const isbn = [rec.isbn13, rec.isbn10].filter(Boolean).join(' / ');
  return `<article class="result" data-key="${esc(rec.key)}">
    <a href="${bookLink(rec)}" aria-label="Open details">${coverHtml(rec.thumbnailUrl || rec.coverUrl, rec.title)}</a>
    <div>
      <h3><a href="${bookLink(rec)}">${esc(rec.title)}</a></h3>
      ${rec.subtitle ? `<div class="subtitle">${esc(rec.subtitle)}</div>` : ''}
      <div class="authors">${rec.authors.length ? esc(rec.authors.join(', ')) : NA.replace('Information unavailable', 'Author information unavailable')}</div>
      <div class="badges">${globalBadge()}<span class="avail-slot">${availabilityBadge(rec.availability)}</span>
        <span class="badge src">Source: ${esc(rec.sourceLabel)}</span>${(rec.alsoFoundIn || []).map((s) => `<span class="badge src">Also in ${esc(s.sourceLabel)}</span>`).join('')}</div>
      <div class="meta-grid">
        <div><span>Publication year: </span>${yearText(rec)}</div>
        <div><span>Publisher: </span>${val(rec.publisher)}</div>
        <div><span>ISBN: </span>${val(isbn)}</div>
        <div><span>Language: </span>${val(rec.languageName)}</div>
        <div><span>Edition: </span>${val(rec.edition)}</div>
        ${rec.editionCount ? `<div><span>Editions of this work: </span>${esc(rec.editionCount)}</div>` : ''}
      </div>
      <div class="desc">${rec.description ? esc(rec.description) : `<span class="na">Description: Information unavailable${rec.source === 'open_library' ? ' in search results – open details to load the full record' : ''}</span>`}</div>
      <div class="result-actions">${actionButtons(rec, { compact: true })}${extLink(rec.infoLink, `View on ${rec.sourceLabel}`).replace('<a ', '<a class="btn sm ghost" ')}</div>
    </div>
  </article>`;
}

// ------------------------------------------------------------------ discovered book details
async function viewDiscoverBook({ params: [source, sourceId], seq }) {
  app.innerHTML = loading('Loading the full catalogue record…');
  const d = await api('GET', `/api/discover/book/${source}/${encodeURIComponent(sourceId)}`);
  if (stale(seq)) return;
  const r = d.record;
  const a = r.availability;
  const extra = r.extra || {};
  const rows = [
    ['Title', val(r.title)], ['Subtitle', val(r.subtitle)], ['Author(s)', val(r.authors)],
    ['Publisher', val(extra.publishers && extra.publishers.length > 1 ? extra.publishers : r.publisher)],
    ['Publication date', val(r.publishedDate)], ['Publication year', val(r.publicationYear)],
    ['First published', val(r.firstPublishYear)], ['Edition', val(r.edition)],
    ['ISBN-13', val(r.isbn13)], ['ISBN-10', val(r.isbn10)],
    ['Other identifiers', r.otherIdentifiers && r.otherIdentifiers.length ? esc(r.otherIdentifiers.slice(0, 8).map((i) => `${i.type}: ${i.value}`).join(', ')) : NA],
    ['Language', val(r.languageName)], ['Pages', val(r.pageCount)],
    ['Subjects / categories', val((r.categories || []).slice(0, 10))],
    ...(extra.physicalFormat ? [['Physical format', val(extra.physicalFormat)]] : []),
    ...(extra.publishPlaces && extra.publishPlaces.length ? [['Place of publication', val(extra.publishPlaces)]] : []),
    ...(extra.series && extra.series.length ? [['Series', val(extra.series)]] : []),
    ...(extra.byStatement ? [['Statement of responsibility', val(extra.byStatement)]] : []),
    ...(extra.deweyDecimal && extra.deweyDecimal.length ? [['Dewey decimal', val(extra.deweyDecimal)]] : []),
    ...(extra.lcClassification && extra.lcClassification.length ? [['LC classification', val(extra.lcClassification)]] : []),
    ...(r.editionCount ? [['Editions of this work', val(r.editionCount)]] : []),
    ['Source catalogue', esc(r.sourceLabel)], ['Catalogue record ID', esc(r.sourceId)],
    ['Original catalogue record', extLink(r.infoLink, r.infoLink)],
    ...(r.workLink ? [['Work record', extLink(r.workLink, r.workLink)]] : []),
    ...(extra.apiRecord ? [['API record (JSON)', extLink(extra.apiRecord, 'Open raw API record')]] : []),
    ...((r.alsoFoundIn || []).map((s) => [`Also found in ${esc(s.sourceLabel)}`, extLink(s.infoLink, s.infoLink)])),
  ];
  app.innerHTML = `
    <p><a href="javascript:history.back()">← Back to search results</a></p>
    ${d.notice ? `<div class="notice">${esc(d.notice)}</div>` : ''}
    <div class="card detail">
      <div>${coverHtml(r.coverUrl, r.title)}</div>
      <div>
        <div class="badges">${globalBadge()}<span class="badge src">Source: ${esc(r.sourceLabel)}</span></div>
        <h1>${esc(r.title)}</h1>
        ${r.subtitle ? `<div class="muted" style="font-size:1.1rem">${esc(r.subtitle)}</div>` : ''}
        <div style="font-weight:600;margin:.4rem 0">${r.authors.length ? esc(r.authors.join(', ')) : NA}</div>
        <div id="availPanel">${availabilityPanel(a, d)}</div>
        <div class="btn-row">${actionButtons(r, { alreadyRequested: Boolean(d.requests && d.requests.mine) })}${extLink(r.infoLink, `Open original ${r.sourceLabel} record`).replace('<a ', '<a class="btn sm ghost" ')}</div>
      </div>
    </div>
    <div class="card"><h2>Description</h2>${r.description ? `<p class="description">${esc(r.description)}</p>` : `<p>${NA}</p>`}</div>
    <div class="card"><h2>Bibliographic details</h2><table class="kv">${rows.map(([k, v]) => `<tr><th>${k}</th><td>${v}</td></tr>`).join('')}</table>
      <p class="small muted" style="margin-top:.75rem">All metadata is shown exactly as provided by ${esc(r.sourceLabel)}. Fields the catalogue does not supply are marked “Information unavailable”.</p></div>
    ${d.otherEditions && d.otherEditions.length ? `<div class="section-head"><h2>Other editions of this work (${esc(r.sourceLabel)})</h2></div>
      <div class="editions">${d.otherEditions.map(editionCard).join('')}</div>` : ''}`;
}

function availabilityPanel(a, d = {}) {
  const lib = state.user?.role === 'librarian';
  let body = '';
  if (a.status === 'available') body = `<p>${a.copies.available} of ${a.copies.total} cop${a.copies.total === 1 ? 'y is' : 'ies are'} on the shelf. <a href="#/catalogue/${a.editionId}">See shelf location →</a></p>`;
  else if (a.status === 'all_issued') body = `<p>${esc(a.detail)} (${a.copies.total} cop${a.copies.total === 1 ? 'y' : 'ies'} owned)</p>`;
  else if (a.status === 'needs_verification') body = `<p>${esc(a.detail)}</p><ul>${a.candidates.map((c) => `<li><a href="#/catalogue/${c.id}">${esc(c.title)}</a> — ${esc(c.publisher || 'publisher unknown')}${c.publicationYear ? `, ${c.publicationYear}` : ''} · ${c.copies.available}/${c.copies.total} available</li>`).join('')}</ul>`;
  else body = `<p>${a.detail ? esc(a.detail) : 'Our physical library does not hold this book.'} ${lib ? 'You can register copies the library has acquired.' : 'You can ask the library to acquire it.'}</p>`;
  const req = d.requests;
  const reqText = req && req.openRequests ? `<p class="small">${req.mine ? `✅ You requested this book (status: <b>${esc(req.mine.status)}</b>). ` : ''}${req.openRequests} open request${req.openRequests === 1 ? '' : 's'} from students.</p>` : '';
  const resText = d.myReservation ? `<p class="small">📌 You have a reservation for this book (${esc(d.myReservation.status)}).</p>` : '';
  return `<div class="avail-panel ${esc(a.status)}"><h3>${availabilityBadge(a)}</h3>${body}${reqText}${resText}
    ${a.checkedAt ? `<p class="small muted">Checked ${new Date(a.checkedAt).toLocaleTimeString()}</p>` : ''}</div>`;
}

function editionCard(e) {
  return `<a class="edition-card" href="${bookLink(e)}" style="color:inherit;text-decoration:none">
    ${coverHtml(e.thumbnailUrl || e.coverUrl, e.title, 'cover-ph-sm')}
    <div><b>${esc(e.title)}</b><div class="muted">${val(e.publisher)}</div><div>${val(e.publishedDate)}</div>
    <div class="small">ISBN: ${val(e.isbn13 || e.isbn10)}</div><div style="margin-top:.3rem">${availabilityBadge(e.availability)}</div></div></a>`;
}

// ------------------------------------------------------------------ librarian: register physical copies
function previewAccessions(start, count) {
  count = Number(count) || 1;
  if (!start) return [];
  if (count === 1) return [start];
  const m = start.match(/^(.*?)(\d+)([^\d]*)$/);
  if (!m) return null;
  return Array.from({ length: Math.min(count, 200) }, (_, i) => `${m[1]}${String(Number(m[2]) + i).padStart(m[2].length, '0')}${m[3]}`);
}

const DEPARTMENTS = ['General', 'Tamil', 'English', 'History', 'Computer Science', 'Information Technology', 'Electronics', 'Electrical', 'Mechanical', 'Civil', 'Mathematics', 'Physics', 'Chemistry', 'Commerce', 'Management', 'Reference'];

function copyFormFields() {
  return `<div class="grid-3">
      <div class="field"><label>Number of physical copies *</label><input type="number" name="copies" min="1" max="200" value="1" required></div>
      <div class="field"><label>Accession number *</label><input name="accessionNumber" placeholder="e.g. ACC-2026-0001" required>
        <div class="hint" id="accPreview">For several copies, numbers continue automatically.</div></div>
      <div class="field"><label>Acquisition date *</label><input type="date" name="acquisitionDate" value="${today()}" max="${today()}" required></div>
    </div>
    <div class="grid-3">
      <div class="field"><label>Shelf location *</label><input name="shelfLocation" placeholder="e.g. Ground floor – Literature" required></div>
      <div class="field"><label>Rack number *</label><input name="rackNumber" placeholder="e.g. R-12" required></div>
      <div class="field"><label>Department *</label><input name="department" list="deptList" required><datalist id="deptList">${DEPARTMENTS.map((d) => `<option value="${d}">`).join('')}</datalist></div>
    </div>`;
}
function bindAccessionPreview(form) {
  const upd = () => {
    const list = previewAccessions(form.accessionNumber.value.trim(), form.copies.value);
    const el = $('#accPreview', form);
    if (list === null) el.innerHTML = '<span style="color:var(--red)">To register several copies the accession number must end with digits.</span>';
    else if (list.length > 1) el.textContent = `Will register: ${list.slice(0, 4).join(', ')}${list.length > 4 ? ` … ${list[list.length - 1]}` : ''}`;
    else el.textContent = 'For several copies, numbers continue automatically.';
  };
  form.accessionNumber.oninput = upd;
  form.copies.oninput = upd;
}

async function viewImport({ params: [source, sourceId], seq }) {
  app.innerHTML = loading('Importing bibliographic details from the catalogue…');
  const d = await api('GET', `/api/discover/book/${source}/${encodeURIComponent(sourceId)}`);
  if (stale(seq)) return;
  const r = d.record;
  const a = r.availability;
  app.innerHTML = `
    <p><a href="javascript:history.back()">← Back</a></p>
    <div class="page-head"><div><h1>Register physical copies</h1><p>Add a genuine discovered book to the physical library inventory.</p></div></div>
    ${d.notice ? `<div class="notice">${esc(d.notice)}</div>` : ''}
    ${a.editionId ? `<div class="notice info">This exact edition is already in the inventory (${a.copies.total} circulating cop${a.copies.total === 1 ? 'y' : 'ies'}). New copies will be added to the same record — no duplicate will be created.</div>` : ''}
    ${a.status === 'needs_verification' ? `<div class="notice">A similar title already exists in the inventory (possibly another edition). Registering this record will store it as a separate edition of the same work.</div>` : ''}
    <div class="card detail compact">
      <div>${coverHtml(r.coverUrl, r.title)}</div>
      <div><div class="badges">${globalBadge()}<span class="badge src">Imported from ${esc(r.sourceLabel)}</span></div>
        <h2>${esc(r.title)}${r.subtitle ? `: <span class="muted">${esc(r.subtitle)}</span>` : ''}</h2>
        <table class="kv">
          <tr><th>Author(s)</th><td>${val(r.authors)}</td></tr><tr><th>Publisher</th><td>${val(r.publisher)}</td></tr>
          <tr><th>Publication year</th><td>${yearText(r)}</td></tr><tr><th>Edition</th><td>${val(r.edition)}</td></tr>
          <tr><th>ISBN</th><td>${val([r.isbn13, r.isbn10].filter(Boolean).join(' / '))}</td></tr><tr><th>Language</th><td>${val(r.languageName)}</td></tr>
          <tr><th>Catalogue record</th><td>${extLink(r.infoLink, `${r.sourceLabel} · ${r.sourceId}`)}</td></tr>
        </table>
        <p class="small muted">Bibliographic details are imported automatically from the external catalogue and cannot be edited, so the record always matches the genuine source.</p>
      </div>
    </div>
    <form class="card" id="importForm"><h2>Physical copy details</h2>
      <p class="muted small">The book becomes part of the physical inventory only after you register the copies the library actually holds.</p>
      ${copyFormFields()}
      <div class="btn-row"><button class="btn primary">Register in physical inventory</button><a class="btn ghost" href="javascript:history.back()">Cancel</a></div>
    </form>`;
  const form = $('#importForm');
  bindAccessionPreview(form);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button.primary');
    busy(btn, true, 'Registering…');
    try {
      const res = await api('POST', '/api/inventory/import', { source, sourceId, ...formData(form), copies: Number(form.copies.value) });
      toast(`Registered ${res.accessionNumbers.length} cop${res.accessionNumbers.length === 1 ? 'y' : 'ies'} of “${r.title}”${res.fulfilledRequests ? ` · ${res.fulfilledRequests} student request(s) fulfilled` : ''}`, 'ok');
      go(`#/catalogue/${res.editionId}`);
    } catch (err) { toast(err.message, 'error'); busy(btn, false); }
  };
}

// ------------------------------------------------------------------ physical inventory
async function viewCatalogue({ query, seq }) {
  const page = Math.max(1, Number(query.page) || 1);
  app.innerHTML = `<div class="page-head"><div><h1>Library Inventory</h1><p>Books physically held by our library. Only librarians can register copies.</p></div>
      ${state.user?.role === 'librarian' ? '<a class="btn primary" href="#/discover">+ Add a book from the Global Book Finder</a>' : ''}</div>
    <form id="catSearch" class="inline-search">
      <input name="q" value="${esc(query.q || '')}" placeholder="Search inventory by title, author, ISBN or accession number">
      <label style="display:flex;gap:.4rem;align-items:center;margin:0;font-weight:500;white-space:nowrap"><input type="checkbox" name="available" value="1" ${query.available === '1' ? 'checked' : ''}> On the shelf only</label>
      <button class="btn primary">Search</button></form>
    <div id="catList">${loading()}</div>`;
  $('#catSearch').onsubmit = (e) => {
    e.preventDefault();
    const d = formData(e.target);
    const p = new URLSearchParams();
    if (d.q) p.set('q', d.q.trim());
    if (d.available) p.set('available', '1');
    go(`#/catalogue${p.toString() ? '?' + p : ''}`);
  };
  const p = new URLSearchParams({ page: String(page) });
  if (query.q) p.set('q', query.q);
  if (query.available) p.set('available', '1');
  const data = await api('GET', `/api/editions?${p}`);
  if (stale(seq)) return;
  if (!data.items.length) {
    $('#catList').innerHTML = stateBox(query.q ? 'No matching books in our library' : 'The physical inventory is empty',
      `<p class="muted">${query.q ? 'This title is not registered in our physical collection.' : 'No physical copies have been registered yet.'}</p>
       <a class="btn primary" href="#/discover${query.q ? `?q=${encodeURIComponent(query.q)}` : ''}">Search the Global Book Finder</a>`);
    return;
  }
  const pages = Math.ceil(data.total / data.pageSize);
  const link = (pg) => { const x = new URLSearchParams(p); x.set('page', pg); return `#/catalogue?${x}`; };
  $('#catList').innerHTML = `<div class="table-wrap mobile-cards"><table class="data"><thead><tr><th></th><th>Title / Author</th><th>Publisher · Year</th><th>ISBN</th><th>Copies</th><th>Status</th><th>Source</th></tr></thead><tbody>
    ${data.items.map((e) => `<tr style="cursor:pointer" onclick="location.hash='#/catalogue/${e.id}'">
      <td class="td-cover">${safeUrl(e.coverUrl) ? `<img class="thumb" src="${esc(e.coverUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<div class="thumb"></div>'}</td>
      <td class="td-title"><a href="#/catalogue/${e.id}"><b>${esc(e.title)}</b></a><div class="muted small">${val(e.authors)}</div></td>
      <td data-label="Publisher · Year">${val(e.publisher)}<div class="muted small">${val(e.publicationYear)}</div></td>
      <td data-label="ISBN" class="small">${val(e.isbn13 || e.isbn10)}</td>
      <td data-label="Copies">${e.copies.available} / ${e.copies.total} available</td>
      <td data-label="Status">${e.copies.available ? statusPill('available', 'Available') : e.copies.total ? statusPill('issued', 'All issued') : statusPill('lost', 'No circulating copy')}</td>
      <td data-label="Source" class="small">${esc(e.sourceLabel)}</td></tr>`).join('')}
    </tbody></table></div>
    <div class="pager">${page > 1 ? `<a class="btn" href="${link(page - 1)}">← Previous</a>` : ''}<span class="info">Page ${page} of ${pages} · ${data.total} title${data.total === 1 ? '' : 's'}</span>${page < pages ? `<a class="btn" href="${link(page + 1)}">Next →</a>` : ''}</div>`;
}

async function viewEdition({ params: [id], seq }) {
  app.innerHTML = loading();
  const e = await api('GET', `/api/editions/${id}`);
  if (stale(seq)) return;
  const role = state.user ? state.user.role : 'public';
  const lib = role === 'librarian';
  const a = e.availability;
  const res = e.myReservation;
  let studentAction = '';
  if (role === 'student') {
    if (res) studentAction = `<div class="notice ${res.status === 'ready' ? 'ok' : 'info'}">${res.status === 'ready' ? `📗 A copy is on hold for you until ${fmtDate(res.expires_at)}. Collect it from the issue desk.` : '📌 You are on the waiting list for this book.'}
        <button class="btn sm danger" data-action="cancel-res" data-id="${res.id}" style="margin-left:.5rem">Cancel reservation</button></div>`;
    else if (e.copies.total) studentAction = `<button class="btn teal" data-action="reserve" data-edition="${e.id}">${e.copies.available ? 'Reserve & hold a copy for me' : 'Reserve (join waiting list)'}</button>`;
  } else if (role === 'public' && e.copies.total) {
    studentAction = `<p class="small muted">Students can <a href="#/login?mode=student">sign in</a> to reserve copies of this book.</p>`;
  }
  app.innerHTML = `
    <p><a href="#/catalogue">← Library Inventory</a></p>
    <div class="card detail">
      <div>${coverHtml(e.coverUrl, e.title)}</div>
      <div>
        <div class="badges">${availabilityBadge(a)}<span class="badge src">Bibliographic source: ${esc(e.sourceLabel)}</span></div>
        <h1>${esc(e.title)}</h1>${e.subtitle ? `<div class="muted" style="font-size:1.1rem">${esc(e.subtitle)}</div>` : ''}
        <div style="font-weight:600;margin:.4rem 0">${val(e.authors)}</div>
        <div class="stats compact-4">
          <div class="stat"><div class="n">${e.copies.total}</div><div class="l">Circulating copies</div></div>
          <div class="stat"><div class="n">${e.copies.available}</div><div class="l">On the shelf</div></div>
          <div class="stat"><div class="n">${e.copies.issued}</div><div class="l">Issued</div></div>
          <div class="stat"><div class="n">${e.waiting}</div><div class="l">Waiting list</div></div>
        </div>
        ${studentAction}
        <div class="btn-row" style="margin-top:.6rem">${lib ? `<button class="btn teal" id="addCopiesBtn">+ Add more copies</button>` : ''}
          ${extLink(e.infoLink, `Original ${e.sourceLabel} record`).replace('<a ', '<a class="btn sm ghost" ')}</div>
      </div>
    </div>
    ${lib ? `<form class="card" id="addCopiesForm" hidden><h2>Add more physical copies</h2>${copyFormFields()}<button class="btn primary">Register copies</button></form>` : ''}
    <div class="section-head"><h2>Physical copies</h2></div>
    ${copyTable(e.copyList, lib)}
    <div class="two-col" style="margin-top:1rem">
      <div class="card"><h2>Bibliographic details</h2><table class="kv">
        <tr><th>Publisher</th><td>${val(e.publisher)}</td></tr><tr><th>Publication date</th><td>${val(e.publishedDate)}</td></tr>
        <tr><th>First published</th><td>${val(e.firstPublishYear)}</td></tr><tr><th>Edition</th><td>${val(e.edition)}</td></tr>
        <tr><th>ISBN-13</th><td>${val(e.isbn13)}</td></tr><tr><th>ISBN-10</th><td>${val(e.isbn10)}</td></tr>
        <tr><th>Language</th><td>${val(e.languageName)}</td></tr><tr><th>Pages</th><td>${val(e.pageCount)}</td></tr>
        <tr><th>Subjects</th><td>${val(e.categories.slice(0, 8))}</td></tr>
        <tr><th>Source catalogue</th><td>${esc(e.sourceLabel)} · ${esc(e.sourceId)}</td></tr>
        <tr><th>External identifiers</th><td class="small">${e.identifiers.map((i) => `${esc(i.type)}: ${esc(i.value)}`).join('<br>')}</td></tr>
        <tr><th>Registered</th><td>${fmtDate(e.importedAt)}</td></tr></table></div>
      <div class="card"><h2>Description</h2>${e.description ? `<p class="description">${esc(e.description)}</p>` : `<p>${NA}</p>`}</div>
    </div>
    ${e.otherEditions.length ? `<div class="section-head"><h2>Other editions of this work in our library</h2></div>
      <div class="editions">${e.otherEditions.map((o) => `<a class="edition-card" href="#/catalogue/${o.id}" style="color:inherit;text-decoration:none">${coverHtml(o.coverUrl, o.title, 'cover-ph-sm')}
        <div><b>${esc(o.title)}</b><div class="muted">${val(o.publisher)} · ${val(o.publicationYear)}</div><div>${o.copies.available}/${o.copies.total} available</div></div></a>`).join('')}</div>` : ''}`;
  if (lib) {
    const form = $('#addCopiesForm');
    bindAccessionPreview(form);
    $('#addCopiesBtn').onclick = () => { form.hidden = !form.hidden; if (!form.hidden) form.accessionNumber.focus(); };
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      try {
        const r = await api('POST', `/api/editions/${e.id}/copies`, { ...formData(form), copies: Number(form.copies.value) });
        toast(`Registered ${r.accessionNumbers.length} cop${r.accessionNumbers.length === 1 ? 'y' : 'ies'}`, 'ok');
        render();
      } catch (err) { toast(err.message, 'error'); }
    };
  }
}

function copyTable(copies, lib) {
  if (!copies.length) return stateBox('No physical copies', '<p class="muted">No copies of this edition are registered.</p>');
  return `<div class="table-wrap mobile-cards"><table class="data"><thead><tr><th>Accession no.</th><th>Shelf location</th><th>Rack</th><th>Department</th><th>Status</th>${lib ? '<th>Borrower / hold</th><th>Acquired</th><th></th>' : '<th>Due back</th>'}</tr></thead><tbody>
  ${copies.map((c) => `<tr><td class="td-title"><b>${esc(c.accession_number)}</b></td>
    <td data-label="Shelf location">${esc(c.shelf_location)}</td><td data-label="Rack">${esc(c.rack_number)}</td><td data-label="Department">${esc(c.department)}</td>
    <td data-label="Status">${statusPill(c.status)}</td>
    ${lib ? `<td data-label="Borrower / hold" class="small">${c.borrower ? `${esc(c.borrower)} (${esc(c.borrower_student_id)})<br>due ${fmtDate(c.due_at)}` : c.hold_for ? `On hold for ${esc(c.hold_for)}` : '—'}</td>
      <td data-label="Acquired" class="small">${esc(c.acquisition_date)}</td>
      <td class="td-actions"><div class="btn-row"><button class="btn sm" data-action="edit-copy" data-copy='${esc(JSON.stringify({ id: c.id, shelf: c.shelf_location, rack: c.rack_number, dept: c.department, status: c.status, notes: c.notes || '' }))}'>Edit</button>
        <button class="btn sm danger" data-action="delete-copy" data-id="${c.id}" data-acc="${esc(c.accession_number)}">Delete</button></div></td>`
    : `<td data-label="Due back" class="small">${c.status === 'issued' ? fmtDate(c.due_at) : '—'}</td>`}</tr>`).join('')}
  </tbody></table></div>`;
}

// ------------------------------------------------------------------ circulation
async function viewCirculation({ query, seq }) {
  const status = ['active', 'overdue', 'returned', 'all'].includes(query.status) ? query.status : 'active';
  app.innerHTML = `<div class="page-head"><div><h1>Issue &amp; Return</h1><p>Circulation desk for physical copies.</p></div></div>
  <div class="two-col">
    <form class="card" id="issueForm"><h2>Issue a book</h2>
      <div class="field"><label>Accession number</label><input name="accessionNumber" required placeholder="Scan or type the accession number"></div>
      <div class="field"><label>Student ID</label><input name="studentId" required placeholder="e.g. 22CS101"></div>
      <button class="btn primary">Issue book</button><div id="issueResult" style="margin-top:.75rem"></div></form>
    <form class="card" id="returnForm"><h2>Return a book</h2>
      <div class="field"><label>Accession number</label><input name="accessionNumber" required placeholder="Scan or type the accession number"></div>
      <button class="btn teal">Return book</button><div id="returnResult" style="margin-top:.75rem"></div></form>
  </div>
  <div class="section-head"><h2>Loans</h2></div>
  <div class="tabs">${['active', 'overdue', 'returned', 'all'].map((s) => `<a href="#/circulation?status=${s}" class="${s === status ? 'active' : ''}">${s[0].toUpperCase() + s.slice(1)}</a>`).join('')}</div>
  <div id="loanList">${loading()}</div>`;
  $('#issueForm').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const l = await api('POST', '/api/loans/issue', formData(e.target));
      $('#issueResult').innerHTML = `<div class="notice ok">Issued <b>${esc(l.title)}</b> (${esc(l.accession_number)}) to ${esc(l.full_name)}. Due ${fmtDate(l.due_at)}.</div>`;
      e.target.reset();
      loadLoans();
    } catch (err) { $('#issueResult').innerHTML = `<div class="notice">${esc(err.message)}</div>`; }
  };
  $('#returnForm').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await api('POST', '/api/loans/return', formData(e.target));
      $('#returnResult').innerHTML = `<div class="notice ok">Returned <b>${esc(r.loan.title)}</b> from ${esc(r.loan.full_name)}.
        ${r.fine ? `<br><b>Late by ${r.lateDays} day(s) – fine ₹${r.fine}</b>` : ' Returned on time.'}
        ${r.heldFor ? `<br>📌 Place this copy on the hold shelf for <b>${esc(r.heldFor.full_name)}</b> (${esc(r.heldFor.student_id)}).` : ''}</div>`;
      e.target.reset();
      loadLoans();
    } catch (err) { $('#returnResult').innerHTML = `<div class="notice">${esc(err.message)}</div>`; }
  };
  async function loadLoans() {
    const loans = await api('GET', `/api/loans?status=${status}`);
    if (!stale(seq)) $('#loanList').innerHTML = loanTable(loans, { showStudent: true, renew: true });
  }
  await loadLoans();
}

function loanTable(loans, { showStudent = false, renew = false }) {
  if (!loans || !loans.length) return '<div class="state-box" style="padding:1.5rem"><p class="muted" style="margin:0">No loans to show.</p></div>';
  return `<div class="table-wrap mobile-cards"><table class="data"><thead><tr><th>Book</th><th>Accession</th>${showStudent ? '<th>Student</th>' : ''}<th>Issued</th><th>Due</th><th>Status</th><th>Fine</th>${renew ? '<th></th>' : ''}</tr></thead><tbody>
  ${loans.map((l) => `<tr><td class="td-title"><a href="#/catalogue/${l.edition_id}"><b>${esc(l.title)}</b></a><div class="muted small">${esc(authorsOf(l.authors).join(', '))}</div></td>
    <td data-label="Accession">${esc(l.accession_number)}</td>${showStudent ? `<td data-label="Student">${esc(l.full_name)}<div class="muted small">${esc(l.student_id)}</div></td>` : ''}
    <td data-label="Issued">${fmtDate(l.issued_at)}</td><td data-label="Due">${fmtDate(l.due_at)}</td>
    <td data-label="Status">${l.returned_at ? statusPill('fulfilled', `Returned ${fmtDate(l.returned_at)}`) : l.overdue ? statusPill('overdue', `Overdue ${l.overdueDays}d`) : statusPill('issued', 'On loan')}</td>
    <td data-label="Fine">${l.accruedFine ? `₹${l.accruedFine}` : '—'}</td>
    ${renew ? `<td class="td-actions">${!l.returned_at && !l.overdue && !l.renewals ? `<button class="btn sm" data-action="renew" data-id="${l.id}">Renew</button>` : ''}</td>` : ''}</tr>`).join('')}
  </tbody></table></div>`;
}

// ------------------------------------------------------------------ reservations
async function viewReservations({ query, seq }) {
  const status = ['active', 'fulfilled', 'cancelled', 'expired', 'all'].includes(query.status) ? query.status : 'active';
  app.innerHTML = `<div class="page-head"><div><h1>Reservations</h1><p>${state.user.role === 'librarian' ? 'Hold queue for books whose copies are issued.' : 'Books you have reserved. When a copy is returned it is held for you.'}</p></div></div>
    <div class="tabs">${['active', 'fulfilled', 'cancelled', 'expired', 'all'].map((s) => `<a href="#/reservations?status=${s}" class="${s === status ? 'active' : ''}">${s[0].toUpperCase() + s.slice(1)}</a>`).join('')}</div>
    <div id="resList">${loading()}</div>`;
  const list = await api('GET', `/api/reservations?status=${status}`);
  if (!stale(seq)) $('#resList').innerHTML = reservationTable(list, { showStudent: state.user.role === 'librarian' });
}

function reservationTable(list, { showStudent = false }) {
  if (!list || !list.length) return '<div class="state-box" style="padding:1.5rem"><p class="muted" style="margin:0">No reservations to show.</p></div>';
  return `<div class="table-wrap mobile-cards"><table class="data"><thead><tr><th>Book</th>${showStudent ? '<th>Student</th>' : ''}<th>Reserved</th><th>Status</th><th>Details</th><th></th></tr></thead><tbody>
  ${list.map((r) => `<tr><td class="td-title"><a href="#/catalogue/${r.edition_id}"><b>${esc(r.title)}</b></a><div class="muted small">${esc(authorsOf(r.authors).join(', '))}</div></td>
    ${showStudent ? `<td data-label="Student">${esc(r.full_name)}<div class="muted small">${esc(r.student_id)}</div></td>` : ''}
    <td data-label="Reserved">${fmtDate(r.created_at)}</td><td data-label="Status">${statusPill(r.status)}</td>
    <td data-label="Details" class="small">${r.status === 'ready' ? `Copy ${esc(r.accession_number)} on hold until ${fmtDate(r.expires_at)}` : r.status === 'waiting' ? `Position ${r.queue_position} in queue` : r.closed_at ? fmtDate(r.closed_at) : ''}</td>
    <td class="td-actions">${['waiting', 'ready'].includes(r.status) ? `<button class="btn sm danger" data-action="cancel-res" data-id="${r.id}">Cancel</button>` : ''}</td></tr>`).join('')}
  </tbody></table></div>`;
}

// ------------------------------------------------------------------ book requests
async function viewRequests({ query, seq }) {
  const lib = state.user.role === 'librarian';
  const status = ['open', 'pending', 'approved', 'ordered', 'rejected', 'fulfilled', 'all'].includes(query.status) ? query.status : 'open';
  app.innerHTML = `<div class="page-head"><div><h1>${lib ? 'Book requests' : 'My book requests'}</h1>
      <p>${lib ? 'Genuine books students found in the global catalogues and want the library to acquire.' : 'Books you asked the library to acquire.'}</p></div>
      ${lib ? '' : '<a class="btn primary" href="#/discover">Find a book to request</a>'}</div>
    <div class="tabs">${['open', 'pending', 'approved', 'ordered', 'fulfilled', 'rejected', 'all'].map((s) => `<a href="#/requests?status=${s}" class="${s === status ? 'active' : ''}">${s[0].toUpperCase() + s.slice(1)}</a>`).join('')}</div>
    <div id="reqList">${loading()}</div>`;
  const list = await api('GET', `/api/requests?status=${status}`);
  if (!stale(seq)) $('#reqList').innerHTML = requestTable(list, { lib });
}

function requestTable(list, { lib = false }) {
  if (!list || !list.length) return '<div class="state-box" style="padding:1.5rem"><p class="muted" style="margin:0">No book requests to show.</p></div>';
  return `<div class="table-wrap mobile-cards"><table class="data"><thead><tr><th>Book</th>${lib ? '<th>Requested by</th>' : ''}<th>Source</th><th>Requested</th><th>Status</th><th>Notes</th><th></th></tr></thead><tbody>
  ${list.map((r) => `<tr>
    <td class="td-title"><a href="#/discover/book/${r.source}/${encodeURIComponent(r.source_id)}"><b>${esc(r.title)}</b></a><div class="muted small">${esc(r.authors.join(', '))}${r.isbn ? ` · ISBN ${esc(r.isbn)}` : ''}</div></td>
    ${lib ? `<td data-label="Requested by">${esc(r.full_name)}<div class="muted small">${esc(r.student_id)} · ${esc(r.department || '')}</div>${r.demand > 1 ? `<div class="small"><b>${r.demand}</b> students want this</div>` : ''}</td>` : ''}
    <td data-label="Source" class="small">${extLink(r.info_link, SOURCE_LABEL[r.source])}</td><td data-label="Requested">${fmtDate(r.created_at)}</td><td data-label="Status">${statusPill(r.status)}</td>
    <td data-label="Notes" class="small">${r.note ? `<div>“${esc(r.note)}”</div>` : ''}${r.librarian_note ? `<div class="muted">Librarian: ${esc(r.librarian_note)}</div>` : ''}</td>
    <td class="td-actions">${lib ? `<div class="btn-row"><button class="btn sm" data-action="edit-req" data-id="${r.id}" data-status="${r.status}" data-note="${esc(r.librarian_note || '')}">Update</button>
        ${r.status !== 'fulfilled' && r.status !== 'rejected' ? `<a class="btn sm teal" href="#/import/${r.source}/${encodeURIComponent(r.source_id)}">Add to inventory</a>` : ''}</div>`
      : r.status === 'pending' ? `<button class="btn sm danger" data-action="withdraw-req" data-id="${r.id}">Withdraw</button>` : ''}</td></tr>`).join('')}
  </tbody></table></div>`;
}

// ------------------------------------------------------------------ students
async function viewStudents({ query, seq }) {
  app.innerHTML = `<div class="page-head"><div><h1>Students</h1><p>Library members.</p></div><button class="btn primary" id="newStudentBtn">+ Add student</button></div>
    <form class="card" id="studentForm" hidden><h2>New student</h2>
      <div class="grid-3"><div class="field"><label>Full name *</label><input name="fullName" required></div>
        <div class="field"><label>Student ID *</label><input name="studentId" required></div>
        <div class="field"><label>Department *</label><input name="department" list="deptList2" required><datalist id="deptList2">${DEPARTMENTS.map((d) => `<option value="${d}">`).join('')}</datalist></div></div>
      <div class="grid-3"><div class="field"><label>Email</label><input name="email" type="email"></div>
        <div class="field"><label>Phone</label><input name="phone"></div>
        <div class="field"><label>Initial password *</label><input name="password" type="text" minlength="6" required></div></div>
      <button class="btn primary">Create student</button></form>
    <form id="stuSearch" class="inline-search"><input name="q" value="${esc(query.q || '')}" placeholder="Search by name, student ID or department"><button class="btn">Search</button></form>
    <div id="stuList">${loading()}</div>`;
  $('#newStudentBtn').onclick = () => { $('#studentForm').hidden = !$('#studentForm').hidden; };
  $('#studentForm').onsubmit = async (e) => {
    e.preventDefault();
    try { const s = await api('POST', '/api/students', formData(e.target)); toast(`Student ${s.full_name} created`, 'ok'); render(); } catch (err) { toast(err.message, 'error'); }
  };
  $('#stuSearch').onsubmit = (e) => { e.preventDefault(); go(`#/students?q=${encodeURIComponent(formData(e.target).q.trim())}`); };
  const list = await api('GET', `/api/students?q=${encodeURIComponent(query.q || '')}`);
  if (stale(seq)) return;
  $('#stuList').innerHTML = list.length ? `<div class="table-wrap mobile-cards"><table class="data"><thead><tr><th>Name</th><th>Student ID</th><th>Department</th><th>Contact</th><th>Loans</th><th>Status</th></tr></thead><tbody>
    ${list.map((s) => `<tr style="cursor:pointer" onclick="location.hash='#/students/${s.id}'"><td class="td-title"><a href="#/students/${s.id}"><b>${esc(s.full_name)}</b></a></td><td data-label="Student ID">${esc(s.student_id)}</td><td data-label="Department">${esc(s.department)}</td>
      <td data-label="Contact" class="small">${esc(s.email || '—')}${s.phone ? `<br>${esc(s.phone)}` : ''}</td><td data-label="Loans">${s.active_loans}${s.overdue_loans ? ` ${statusPill('overdue', `${s.overdue_loans} overdue`)}` : ''}</td>
      <td data-label="Status">${s.active ? statusPill('available', 'Active') : statusPill('expired', 'Deactivated')}</td></tr>`).join('')}</tbody></table></div>`
    : stateBox('No students yet', '<p class="muted">Students can register themselves, or you can add them here.</p>');
}

async function viewStudent({ params: [id], seq }) {
  app.innerHTML = loading();
  const s = await api('GET', `/api/students/${id}`);
  if (stale(seq)) return;
  app.innerHTML = `<p><a href="#/students">← Students</a></p>
    <div class="page-head"><div><h1>${esc(s.full_name)}</h1><p>${esc(s.student_id)} · ${esc(s.department)} · ${esc(s.email || 'no email')} · ${esc(s.phone || 'no phone')}</p></div>
      <div class="btn-row">${s.active ? statusPill('available', 'Active') : statusPill('expired', 'Deactivated')}
        <button class="btn" data-action="toggle-student" data-id="${s.id}" data-active="${s.active}">${s.active ? 'Deactivate' : 'Activate'}</button>
        <button class="btn" data-action="reset-pw" data-id="${s.id}">Reset password</button></div></div>
    <div class="section-head"><h2>Loans</h2></div>${loanTable(s.loans, { renew: true })}
    <div class="section-head"><h2>Reservations</h2></div>${reservationTable(s.reservations, {})}
    <div class="section-head"><h2>Book requests</h2></div>${requestTable(s.requests, { lib: true })}`;
}

// ------------------------------------------------------------------ delegated actions
app.addEventListener('click', async (ev) => {
  const el = ev.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  try {
    if (action === 'retry') return render();
    if (action === 'page') {
      const { path, query } = parseHash();
      const page = Math.max(1, (Number(query.page) || 1) + Number(el.dataset.delta));
      return go(`#${path}?${new URLSearchParams({ ...query, page: String(page) })}`);
    }
    if (action === 'check') {
      busy(el, true, 'Checking…');
      const { availability, checkedAt } = await api('GET', `/api/discover/availability/${el.dataset.source}/${encodeURIComponent(el.dataset.id)}`);
      busy(el, false);
      const card = el.closest('.result');
      if (card) $('.avail-slot', card).innerHTML = availabilityBadge(availability);
      const panel = $('#availPanel');
      if (panel && !card) panel.innerHTML = availabilityPanel({ ...availability, checkedAt });
      toast(`${availability.label}`, availability.status === 'available' ? 'ok' : '');
      return;
    }
    if (action === 'request') {
      const { source, id, title } = el.dataset;
      if (STATIC_MODE) {
        modal(`<h2>Backend Required for Shared Requests</h2>
          <p>Submitting book acquisition requests for <b>${esc(title)}</b> to the librarian database requires a running Smart Library backend server.</p>
          <p class="small muted">GitHub Pages serves static files only. You can view the genuine external record in ${esc(SOURCE_LABEL[source])} or request it when connected to the library server.</p>
          <div class="btn-row"><button class="btn primary" data-close>Close</button></div>`);
        return;
      }
      const isPublic = !state.user;
      modal(`<h2>Request this book</h2><p>Ask the library to acquire <b>${esc(title)}</b>.</p>
        <p class="small muted">The request is linked to the genuine ${esc(SOURCE_LABEL[source])} record. The librarian will review it.</p>
        ${isPublic ? `<div class="grid-2"><div class="field"><label>Your name *</label><input id="reqName" maxlength="100" required placeholder="Full name"></div>
          <div class="field"><label>Email / Phone / ID (optional)</label><input id="reqContact" maxlength="120" placeholder="Contact or roll number"></div></div>` : ''}
        <div class="field"><label>Note for the librarian (optional)</label><textarea id="reqNote" rows="3" maxlength="500" placeholder="e.g. Needed for reference or semester study"></textarea></div>
        <div class="btn-row"><button class="btn primary" id="reqSend">Submit request</button><button class="btn ghost" data-close>Cancel</button></div>`, (m, close) => {
        $('#reqSend', m).onclick = async () => {
          const b = $('#reqSend', m);
          const payload = { source, sourceId: id, note: $('#reqNote', m).value };
          if (isPublic) {
            payload.requesterName = $('#reqName', m).value.trim();
            payload.requesterContact = $('#reqContact', m).value.trim();
            if (payload.requesterName.length < 2) { toast('Please enter your name.', 'error'); $('#reqName', m).focus(); return; }
          }
          busy(b, true, 'Submitting…');
          try {
            await api('POST', '/api/requests', payload);
            close();
            toast('Request submitted – the librarian will review it.', 'ok');
            el.outerHTML = '<span class="badge available">✔ Requested</span>';
          } catch (err) { toast(err.message, 'error'); busy(b, false); }
        };
      });
      return;
    }
    if (action === 'reserve') {
      busy(el, true, 'Reserving…');
      const r = await api('POST', '/api/reservations', { editionId: Number(el.dataset.edition) });
      toast(r.status === 'ready' ? `A copy (${r.accession_number}) is on hold for you until ${fmtDate(r.expires_at)}.` : `Reserved – you are number ${r.queue_position} in the queue.`, 'ok');
      return render();
    }
    if (action === 'cancel-res') {
      if (!confirm('Cancel this reservation?')) return;
      await api('DELETE', `/api/reservations/${el.dataset.id}`);
      toast('Reservation cancelled');
      return render();
    }
    if (action === 'renew') {
      const l = await api('POST', `/api/loans/${el.dataset.id}/renew`);
      toast(`Renewed – now due ${fmtDate(l.due_at)}`, 'ok');
      return render();
    }
    if (action === 'withdraw-req') {
      if (!confirm('Withdraw this request?')) return;
      await api('DELETE', `/api/requests/${el.dataset.id}`);
      toast('Request withdrawn');
      return render();
    }
    if (action === 'edit-req') {
      const { id, status, note } = el.dataset;
      modal(`<h2>Update request</h2>
        <div class="field"><label>Status</label><select id="rqStatus">${['pending', 'approved', 'ordered', 'fulfilled', 'rejected'].map((s) => `<option ${s === status ? 'selected' : ''}>${s}</option>`).join('')}</select></div>
        <div class="field"><label>Note to student</label><textarea id="rqNote" rows="3" maxlength="500">${esc(note)}</textarea></div>
        <div class="btn-row"><button class="btn primary" id="rqSave">Save</button><button class="btn ghost" data-close>Cancel</button></div>`, (m, close) => {
        $('#rqSave', m).onclick = async () => {
          try { await api('PATCH', `/api/requests/${id}`, { status: $('#rqStatus', m).value, librarianNote: $('#rqNote', m).value }); close(); toast('Request updated', 'ok'); render(); } catch (err) { toast(err.message, 'error'); }
        };
      });
      return;
    }
    if (action === 'edit-copy') {
      const c = JSON.parse(el.dataset.copy);
      const locked = ['issued', 'on_hold'].includes(c.status);
      modal(`<h2>Edit copy</h2>
        <div class="grid-2"><div class="field"><label>Shelf location</label><input id="cpShelf" value="${esc(c.shelf)}"></div><div class="field"><label>Rack number</label><input id="cpRack" value="${esc(c.rack)}"></div></div>
        <div class="grid-2"><div class="field"><label>Department</label><input id="cpDept" value="${esc(c.dept)}"></div>
          <div class="field"><label>Status</label><select id="cpStatus" ${locked ? 'disabled' : ''}>${(locked ? [c.status] : ['available', 'lost', 'damaged', 'withdrawn']).map((s) => `<option value="${s}" ${s === c.status ? 'selected' : ''}>${s.replace('_', ' ')}</option>`).join('')}</select>
          ${locked ? '<div class="hint">Status is managed by circulation while issued / on hold.</div>' : ''}</div></div>
        <div class="field"><label>Notes</label><input id="cpNotes" value="${esc(c.notes)}"></div>
        <div class="btn-row"><button class="btn primary" id="cpSave">Save</button><button class="btn ghost" data-close>Cancel</button></div>`, (m, close) => {
        $('#cpSave', m).onclick = async () => {
          const body = { shelfLocation: $('#cpShelf', m).value, rackNumber: $('#cpRack', m).value, department: $('#cpDept', m).value, notes: $('#cpNotes', m).value };
          if (!locked) body.status = $('#cpStatus', m).value;
          try { await api('PATCH', `/api/copies/${c.id}`, body); close(); toast('Copy updated', 'ok'); render(); } catch (err) { toast(err.message, 'error'); }
        };
      });
      return;
    }
    if (action === 'delete-copy') {
      if (!confirm(`Delete copy ${el.dataset.acc}? This cannot be undone.`)) return;
      await api('DELETE', `/api/copies/${el.dataset.id}`);
      toast('Copy deleted');
      return render();
    }
    if (action === 'toggle-student') {
      await api('PATCH', `/api/students/${el.dataset.id}`, { active: el.dataset.active !== '1' });
      toast('Student updated', 'ok');
      return render();
    }
    if (action === 'reset-pw') {
      const pw = prompt('Enter a new password for this student (min 6 characters):');
      if (!pw) return;
      await api('PATCH', `/api/students/${el.dataset.id}`, { password: pw });
      toast('Password reset', 'ok');
    }
  } catch (err) {
    busy(el, false);
    toast(err.message, 'error');
  }
});

// ------------------------------------------------------------------ boot
window.addEventListener('hashchange', render);
window.addEventListener('offline', () => toast('You appear to be offline. Live book searches require internet access.', 'error'));
window.addEventListener('online', () => toast('Internet connection restored.', 'ok'));
(async function boot() {
  if (!STATIC_MODE) {
    try {
      const { user } = await api('GET', '/api/auth/me');
      state.user = user;
    } catch { state.user = null; }
  }
  render();
})();
