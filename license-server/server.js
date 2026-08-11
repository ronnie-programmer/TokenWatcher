// TokenWatcher license-server — Node + Express, matching TokenWatcher's own
// stack (same call as shiftstack's FastAPI stack for that app: don't
// introduce a heavier/different framework than the product already uses).
//
// Endpoints:
//   POST /licenses/validate        - {key, machine_id} -> seat/expiry-checked validation, upserts an Activation
//   POST /webhooks/stripe          - Stripe webhook receiver: checkout.session.completed auto-issues a License
//   POST /admin/licenses           - manual issuance, gated by X-Admin-Secret
//   GET  /admin/licenses           - list all licenses + last-seen activity, gated by X-Admin-Secret
//   POST /admin/licenses/:id/revoke- revoke a license (comps/refunds/support), gated by X-Admin-Secret
//   GET  /version                  - public, unauthenticated: latest published TokenWatcher version
const path = require('path');
const fs = require('fs');
const express = require('express');

const { initDb } = require('./db');
const models = require('./models');
const auth = require('./auth');

const PORT = process.env.PORT || 4141;
const VERSION_FILE = path.join(__dirname, 'version.json');

const app = express();
// `verify` stashes the exact raw bytes on req.rawBody alongside the parsed
// req.body — the Stripe webhook route needs the raw bytes (signatures are
// computed over the exact wire payload, not a re-serialized JS object).
app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf;
  },
}));

// Malformed JSON body -> 400, not a 500 stack trace.
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ detail: 'malformed JSON body' });
  }
  next(err);
});

function requireAdmin(req, res, next) {
  const provided = req.header('x-admin-secret');
  if (!auth.verifyAdminSecret(provided)) {
    return res.status(401).json({ detail: 'invalid or missing admin secret' });
  }
  next();
}

function nowIso() {
  return new Date().toISOString();
}

// Strip the hash columns before any license row goes out over the wire —
// neither is reversible to the raw key, but there's no reason to expose them.
function publicLicense(lic) {
  const { key_hash, lookup_hash, ...rest } = lic; // eslint-disable-line no-unused-vars
  return rest;
}

// ---------------------------------------------------------------------------
// GET /version — public, unauthenticated, used by the tracker's startup
// auto-update check. Reads a small local config file so the operator can
// bump it on each release without a code change; LATEST_VERSION env var
// overrides the file when set (handy for container/PaaS deploys).
// ---------------------------------------------------------------------------
app.get('/version', (req, res) => {
  if (process.env.LATEST_VERSION) {
    return res.json({ version: process.env.LATEST_VERSION });
  }
  try {
    const raw = JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8'));
    return res.json({ version: raw.version });
  } catch {
    return res.status(500).json({ detail: 'version config unavailable' });
  }
});

// ---------------------------------------------------------------------------
// POST /licenses/validate
// Body: { key, machine_id }
// Always 200 for a well-formed request — {valid:false, reason} covers every
// business-logic rejection (not found / revoked / expired / seat limit) on
// purpose, so the tracker can tell "server said no" apart from "server
// unreachable" (an HTTP-level failure) and only fail-open/grace-period on
// the latter, per the plan's "don't hard-block on a network hiccup" note.
// Malformed input (missing key/machine_id) is the one case that's a genuine
// 400, since it's a caller bug, not a licensing decision.
// ---------------------------------------------------------------------------
app.post('/licenses/validate', (req, res) => {
  const { key, machine_id: machineId } = req.body || {};
  if (!key || typeof key !== 'string' || !machineId || typeof machineId !== 'string') {
    return res.status(400).json({ detail: 'key and machine_id are required' });
  }

  const lookup = auth.lookupHash(key);
  const license = models.findLicenseByLookupHash(lookup);
  if (!license || !auth.verifyKey(key, license.key_hash)) {
    return res.json({ valid: false, reason: 'not_found' });
  }

  if (license.revoked_at) {
    return res.json({ valid: false, reason: 'revoked' });
  }

  if (license.expires_at && license.expires_at < nowIso()) {
    return res.json({ valid: false, reason: 'expired', expires_at: license.expires_at });
  }

  const now = nowIso();
  const existing = models.findActivation(license.id, machineId);
  if (existing) {
    models.touchActivation(existing.id, now);
  } else {
    const activeCount = models.countActivations(license.id);
    if (activeCount >= license.seats) {
      return res.json({ valid: false, reason: 'seat_limit_exceeded', seats: license.seats });
    }
    models.insertActivation({ licenseId: license.id, machineId, now });
  }

  return res.json({
    valid: true,
    plan: license.plan,
    expires_at: license.expires_at,
    seats: license.seats,
  });
});

// ---------------------------------------------------------------------------
// POST /admin/licenses — manual issuance (comps, support). Admin-gated.
// Body: { email, plan?, seats?, expires_at?, stripe_customer_id? }
// Returns the raw key exactly once — only the salted hash is persisted, so
// this is the only moment the plaintext key is ever available anywhere.
// ---------------------------------------------------------------------------
app.post('/admin/licenses', requireAdmin, (req, res) => {
  const { email, plan, seats, expires_at: expiresAt, stripe_customer_id: stripeCustomerId } = req.body || {};
  if (!email || typeof email !== 'string') {
    return res.status(400).json({ detail: 'email is required' });
  }
  const seatCount = Number.isInteger(seats) && seats > 0 ? seats : 1;

  const rawKey = auth.generateLicenseKey();
  const keyHash = auth.hashKey(rawKey);
  const lookup = auth.lookupHash(rawKey);
  const issuedAt = nowIso();

  const id = models.insertLicense({
    keyHash,
    lookupHash: lookup,
    email,
    plan: plan || 'pro',
    seats: seatCount,
    issuedAt,
    expiresAt: expiresAt || null,
    stripeCustomerId: stripeCustomerId || null,
  });

  return res.status(201).json({
    id,
    key: rawKey,
    email,
    plan: plan || 'pro',
    seats: seatCount,
    issued_at: issuedAt,
    expires_at: expiresAt || null,
    stripe_customer_id: stripeCustomerId || null,
  });
});

// ---------------------------------------------------------------------------
// POST /webhooks/stripe — Stripe webhook receiver. On checkout.session.completed
// auto-issues a License the same way /admin/licenses does (server-generated
// key, salted-hash at rest, raw key returned exactly once in the response).
// No Stripe SDK dependency: auth.verifyStripeSignature re-implements
// Stripe's own documented signing scheme, so this is testable against a
// hand-built simulated payload (see webhook_test.js) as well as the real
// `stripe trigger` / `stripe listen --forward-to` CLI flow.
//
// Every other event type is 200-acknowledged-and-ignored rather than
// rejected, so Stripe doesn't retry indefinitely for events this service
// doesn't act on. Idempotent on Checkout Session id: a redelivered event for
// a session that already issued a license reports that license's id again
// instead of minting a second one (the raw key itself can't be re-returned —
// like admin issuance, it's only ever handed back once, at original mint).
// ---------------------------------------------------------------------------
app.post('/webhooks/stripe', (req, res) => {
  const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {});
  const sig = req.header('stripe-signature');
  if (!auth.verifyStripeSignature(rawBody, sig, auth.STRIPE_WEBHOOK_SECRET)) {
    return res.status(400).json({ detail: 'invalid or missing stripe-signature' });
  }

  const event = req.body;
  if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
    return res.status(400).json({ detail: 'malformed event body' });
  }

  if (event.type !== 'checkout.session.completed') {
    return res.json({ received: true, ignored: event.type });
  }

  const session = event.data && event.data.object;
  if (!session || typeof session !== 'object') {
    return res.status(400).json({ detail: 'malformed checkout.session.completed event: missing data.object' });
  }

  const sessionId = typeof session.id === 'string' ? session.id : null;
  if (sessionId) {
    const existing = models.findLicenseByStripeSessionId(sessionId);
    if (existing) {
      return res.json({ received: true, duplicate: true, license_id: existing.id });
    }
  }

  const email = session.customer_email || (session.customer_details && session.customer_details.email);
  if (!email || typeof email !== 'string') {
    return res.status(400).json({ detail: 'checkout session has no customer email' });
  }

  // A Stripe Payment Link can carry custom metadata through to the
  // Checkout Session unchanged — this is how plan/seats reach the webhook
  // without any custom checkout code (metadata values are always strings).
  const metadata = session.metadata || {};
  const plan = typeof metadata.plan === 'string' && metadata.plan ? metadata.plan : 'pro';
  const parsedSeats = Number.parseInt(metadata.seats, 10);
  const seats = Number.isInteger(parsedSeats) && parsedSeats > 0 ? parsedSeats : 1;

  const rawKey = auth.generateLicenseKey();
  const keyHash = auth.hashKey(rawKey);
  const lookup = auth.lookupHash(rawKey);
  const issuedAt = nowIso();
  const stripeCustomerId = typeof session.customer === 'string' ? session.customer : null;

  const id = models.insertLicense({
    keyHash,
    lookupHash: lookup,
    email,
    plan,
    seats,
    issuedAt,
    expiresAt: null,
    stripeCustomerId,
    stripeSessionId: sessionId,
  });

  console.log(
    `[license-server] issued license #${id} (${plan}, ${seats} seat${seats === 1 ? '' : 's'}) ` +
    `for ${email} via Stripe checkout ${sessionId || '(no session id)'}`
  );

  return res.json({
    received: true,
    license: {
      id,
      key: rawKey,
      email,
      plan,
      seats,
      issued_at: issuedAt,
      expires_at: null,
      stripe_customer_id: stripeCustomerId,
    },
  });
});

// ---------------------------------------------------------------------------
// GET /admin/licenses — list all licenses + last-seen activity. Admin-gated.
// Never returns key_hash/lookup_hash (no reason to expose either, even
// though neither can be reversed to the raw key).
// ---------------------------------------------------------------------------
app.get('/admin/licenses', requireAdmin, (req, res) => {
  const licenses = models.listLicenses();
  const activity = models.activationSummaryByLicense();

  const out = licenses.map((lic) => {
    const summary = activity[lic.id];
    return {
      id: lic.id,
      email: lic.email,
      plan: lic.plan,
      seats: lic.seats,
      issued_at: lic.issued_at,
      expires_at: lic.expires_at,
      stripe_customer_id: lic.stripe_customer_id,
      stripe_session_id: lic.stripe_session_id,
      revoked_at: lic.revoked_at,
      activated_machines: summary ? summary.activated_machines : 0,
      last_seen_at: summary ? summary.last_seen_at : null,
    };
  });

  return res.json(out);
});

// ---------------------------------------------------------------------------
// POST /admin/licenses/:id/revoke — refunds-as-revoke / support. Admin-gated.
// Not in the original 4-endpoint list but added so the revoked_at column the
// validate logic already checks has a way to actually get set; without this
// a revoked license could never exist. Idempotent no-op if already revoked.
// ---------------------------------------------------------------------------
app.post('/admin/licenses/:id/revoke', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const license = models.findLicenseById(id);
  if (!license) {
    return res.status(404).json({ detail: 'license not found' });
  }
  if (!license.revoked_at) {
    models.revokeLicense(id, nowIso());
  }
  return res.json(publicLicense(models.findLicenseById(id)));
});

// Fallback error handler for anything unexpected — 500 with no stack leak.
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error('[license-server] unhandled error:', err);
  res.status(500).json({ detail: 'internal server error' });
});

function start() {
  initDb();
  return app.listen(PORT, () => {
    console.log(`TokenWatcher license-server listening on http://localhost:${PORT}`);
  });
}

if (require.main === module) {
  start();
}

module.exports = { app, start, initDb };
