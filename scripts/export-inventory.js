'use strict';
/**
 * Exports a sanitized, public read-only snapshot of physical library inventory
 * (works, editions, identifiers, and non-personal physical copy shelf data)
 * from data/library.db into inventory-snapshot.json for static GitHub Pages builds.
 * Never exports user accounts, password hashes, sessions, loans, or student requests.
 */
const fs = require('fs');
const path = require('path');
const { openDatabase } = require('../src/db');
const { createCatalogue } = require('../src/library/catalogue');
const config = require('../src/config');

const ROOT = path.resolve(__dirname, '..');
const OUT_PATH = path.join(ROOT, 'inventory-snapshot.json');

function exportSnapshot(dbPath = config.dbPath, outPath = OUT_PATH) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Database not found at ${dbPath}`);
  }
  const db = openDatabase(dbPath);
  try {
    const catalogue = createCatalogue(db);
    const rows = db.prepare('SELECT id, normalized_title FROM editions ORDER BY id').all();
    const editions = rows.map((r) => {
      const e = catalogue.getEdition(r.id);
      const copyList = catalogue.listCopies(r.id).map((c) => ({
        accession_number: c.accession_number,
        shelf_location: c.shelf_location,
        rack_number: c.rack_number,
        department: c.department,
        acquisition_date: c.acquisition_date,
        status: c.status,
        notes: c.notes || null,
        due_at: c.status === 'issued' ? c.due_at : null,
      }));
      return {
        ...e,
        normalizedTitle: r.normalized_title,
        copyList,
      };
    });

    const snapshot = {
      exportedAt: new Date().toISOString(),
      sourceNote: 'Sanitized public inventory snapshot exported from Smart Library SQLite database (no user or personal records).',
      editions,
    };

    fs.writeFileSync(outPath, JSON.stringify(snapshot, null, 2), 'utf8');
    console.log(`Exported ${editions.length} edition(s) to ${outPath}`);
    return snapshot;
  } finally {
    db.close();
  }
}

if (require.main === module) {
  exportSnapshot();
}

module.exports = { exportSnapshot };
