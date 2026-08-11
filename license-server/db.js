const path = require('path');
const Database = require('better-sqlite3');

const DB_PATH = process.env.LICENSE_DB_PATH || path.join(__dirname, 'license-server.db');

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

function initDb() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS licenses (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      key_hash            TEXT NOT NULL,               -- pbkdf2 salt$hash, verification (never reversed)
      lookup_hash         TEXT NOT NULL UNIQUE,         -- sha256(raw key), indexed, O(1) row lookup only
      email               TEXT NOT NULL,
      plan                TEXT NOT NULL DEFAULT 'pro',
      seats               INTEGER NOT NULL DEFAULT 1,
      issued_at           TEXT NOT NULL,
      expires_at          TEXT,                         -- NULL = lifetime
      stripe_customer_id  TEXT,
      stripe_session_id   TEXT,                         -- Checkout Session id; dedupes webhook redelivery, NULL for admin-issued licenses
      revoked_at          TEXT
    );

    CREATE TABLE IF NOT EXISTS activations (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      license_id      INTEGER NOT NULL REFERENCES licenses(id),
      machine_id      TEXT NOT NULL,
      first_seen_at   TEXT NOT NULL,
      last_seen_at    TEXT NOT NULL,
      UNIQUE(license_id, machine_id)
    );

    CREATE INDEX IF NOT EXISTS idx_activations_license ON activations(license_id);

    -- Partial unique index (only enforced when non-NULL) so admin-issued
    -- licenses, which have no Checkout Session, don't collide with each
    -- other on a shared NULL value.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_licenses_stripe_session
      ON licenses(stripe_session_id) WHERE stripe_session_id IS NOT NULL;
  `);
}

module.exports = { db, initDb, DB_PATH };
