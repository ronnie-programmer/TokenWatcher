// Query helpers over the licenses/activations tables. Kept as plain prepared
// statements (no ORM) — same "no heavier ORM than the scale needs" call the
// plan made for this service, mirroring shiftstack's models.py in spirit but
// without SQLAlchemy since better-sqlite3 tables are this thin.
const { db } = require('./db');

function insertLicense({ keyHash, lookupHash, email, plan, seats, issuedAt, expiresAt, stripeCustomerId, stripeSessionId }) {
  const info = db.prepare(`
    INSERT INTO licenses (key_hash, lookup_hash, email, plan, seats, issued_at, expires_at, stripe_customer_id, stripe_session_id)
    VALUES (@keyHash, @lookupHash, @email, @plan, @seats, @issuedAt, @expiresAt, @stripeCustomerId, @stripeSessionId)
  `).run({
    keyHash, lookupHash, email, plan, seats, issuedAt,
    expiresAt: expiresAt || null,
    stripeCustomerId: stripeCustomerId || null,
    stripeSessionId: stripeSessionId || null,
  });
  return info.lastInsertRowid;
}

function findLicenseByLookupHash(lookupHash) {
  return db.prepare('SELECT * FROM licenses WHERE lookup_hash = ?').get(lookupHash);
}

// Used by the Stripe webhook handler to make redelivery idempotent: a given
// Checkout Session should only ever mint one license.
function findLicenseByStripeSessionId(sessionId) {
  return db.prepare('SELECT * FROM licenses WHERE stripe_session_id = ?').get(sessionId);
}

function findLicenseById(id) {
  return db.prepare('SELECT * FROM licenses WHERE id = ?').get(id);
}

function listLicenses() {
  return db.prepare('SELECT * FROM licenses ORDER BY id DESC').all();
}

function revokeLicense(id, revokedAt) {
  return db.prepare('UPDATE licenses SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(revokedAt, id);
}

function countActivations(licenseId) {
  return db.prepare('SELECT COUNT(*) AS n FROM activations WHERE license_id = ?').get(licenseId).n;
}

function findActivation(licenseId, machineId) {
  return db.prepare('SELECT * FROM activations WHERE license_id = ? AND machine_id = ?').get(licenseId, machineId);
}

function insertActivation({ licenseId, machineId, now }) {
  db.prepare(`
    INSERT INTO activations (license_id, machine_id, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?)
  `).run(licenseId, machineId, now, now);
}

function touchActivation(id, now) {
  db.prepare('UPDATE activations SET last_seen_at = ? WHERE id = ?').run(now, id);
}

function listActivationsForLicense(licenseId) {
  return db.prepare('SELECT machine_id, first_seen_at, last_seen_at FROM activations WHERE license_id = ? ORDER BY last_seen_at DESC').all(licenseId);
}

// license_id -> { activated_machines, last_seen_at } for every license that
// has at least one activation, in a single query (avoids N+1 in the admin list).
function activationSummaryByLicense() {
  const rows = db.prepare(`
    SELECT license_id, COUNT(*) AS activated_machines, MAX(last_seen_at) AS last_seen_at
    FROM activations
    GROUP BY license_id
  `).all();
  const byLicense = {};
  for (const row of rows) byLicense[row.license_id] = row;
  return byLicense;
}

module.exports = {
  insertLicense,
  findLicenseByLookupHash,
  findLicenseByStripeSessionId,
  findLicenseById,
  listLicenses,
  revokeLicense,
  countActivations,
  findActivation,
  insertActivation,
  touchActivation,
  listActivationsForLicense,
  activationSummaryByLicense,
};
