'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const SCHEMA_VERSION = '1';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS feeds (
  id         INTEGER PRIMARY KEY,
  started_at TEXT NOT NULL,
  ended_at   TEXT,
  note       TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS feed_segments (
  id         INTEGER PRIMARY KEY,
  feed_id    INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
  side       TEXT NOT NULL CHECK (side IN ('L', 'R')),
  started_at TEXT NOT NULL,
  ended_at   TEXT
);

CREATE TABLE IF NOT EXISTS weights (
  id          INTEGER PRIMARY KEY,
  measured_at TEXT NOT NULL,
  grams       INTEGER NOT NULL,
  note        TEXT
);

CREATE INDEX IF NOT EXISTS idx_feeds_started_at    ON feeds (started_at);
CREATE INDEX IF NOT EXISTS idx_segments_feed_id    ON feed_segments (feed_id);
CREATE INDEX IF NOT EXISTS idx_weights_measured_at ON weights (measured_at);
`;

/**
 * Opens the database, applies pragmas and makes sure the schema exists.
 * Safe to call on every boot - every statement is idempotent.
 */
function open(dbPath) {
  const dir = path.dirname(path.resolve(dbPath));
  fs.mkdirSync(dir, { recursive: true });

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  db.exec(SCHEMA);
  migrate(db);

  return db;
}

/**
 * Schema versioning hook. Version 1 is the initial schema created above, so
 * there is nothing to upgrade yet - future migrations get chained here.
 */
function migrate(db) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('schema_version');

  if (!row) {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('schema_version', SCHEMA_VERSION);
    return;
  }

  if (row.value !== SCHEMA_VERSION) {
    throw new Error(`Unsupported schema version ${row.value}, expected ${SCHEMA_VERSION}`);
  }
}

module.exports = { open, SCHEMA_VERSION };
