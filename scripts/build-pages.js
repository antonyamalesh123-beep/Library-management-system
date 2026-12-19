'use strict';
/**
 * Builds the static GitHub Pages bundle for Smart Library into ./dist.
 * Copies ./public, writes static config.js, injects static-adapter.js,
 * and bundles the sanitized inventory-snapshot.json as ./data/inventory.json.
 */
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const config = require('../src/config');
const { exportSnapshot } = require('./export-inventory');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DIST_DIR = path.join(ROOT, 'dist');
const SNAPSHOT_PATH = path.join(ROOT, 'inventory-snapshot.json');

fs.rmSync(DIST_DIR, { recursive: true, force: true });
fs.cpSync(PUBLIC_DIR, DIST_DIR, { recursive: true });

// Ensure sanitized inventory snapshot exists (use live DB locally if snapshot absent)
if (fs.existsSync(config.dbPath) && !fs.existsSync(SNAPSHOT_PATH)) {
  exportSnapshot(config.dbPath, SNAPSHOT_PATH);
}
assert.ok(fs.existsSync(SNAPSHOT_PATH), 'Missing inventory-snapshot.json');

const snapshotRaw = fs.readFileSync(SNAPSHOT_PATH, 'utf8');
const snapshot = JSON.parse(snapshotRaw);
assert.ok(Array.isArray(snapshot.editions), 'Snapshot must contain editions array');

// Guard against accidental credential/user leaks
assert.equal('users' in snapshot, false, 'Snapshot must not contain users');
assert.equal('sessions' in snapshot, false, 'Snapshot must not contain sessions');

fs.mkdirSync(path.join(DIST_DIR, 'data'), { recursive: true });
fs.writeFileSync(path.join(DIST_DIR, 'data', 'inventory.json'), snapshotRaw, 'utf8');

// Static config.js (overrides dynamic server /config.js)
fs.writeFileSync(
  path.join(DIST_DIR, 'config.js'),
  "window.__API_BASE__ = '';\nwindow.__STATIC_PAGES__ = true;\n",
  'utf8'
);

// Inject static-adapter.js before app.js in dist/index.html
const indexPath = path.join(DIST_DIR, 'index.html');
const html = fs.readFileSync(indexPath, 'utf8');
assert.ok(html.includes('<script src="./app.js"></script>'), 'Expected relative ./app.js script tag');
assert.equal(html.includes('href="/styles.css"'), false, 'index.html must not contain root-relative /styles.css');
assert.equal(html.includes('src="/app.js"'), false, 'index.html must not contain root-relative /app.js');

const patchedHtml = html.replace(
  '<script src="./app.js"></script>',
  '<script src="./static-adapter.js"></script>\n  <script src="./app.js"></script>'
);
fs.writeFileSync(indexPath, patchedHtml, 'utf8');
fs.writeFileSync(path.join(DIST_DIR, '404.html'), patchedHtml, 'utf8');
fs.writeFileSync(path.join(DIST_DIR, '.nojekyll'), '', 'utf8');

const requiredFiles = [
  'index.html',
  '404.html',
  '.nojekyll',
  'styles.css',
  'config.js',
  'static-adapter.js',
  'app.js',
  'data/inventory.json',
];
for (const rel of requiredFiles) {
  assert.ok(fs.existsSync(path.join(DIST_DIR, rel)), `Missing build file: ${rel}`);
}

console.log(`Built Smart Library static GitHub Pages bundle in ${DIST_DIR} (${snapshot.editions.length} real book editions included).`);
