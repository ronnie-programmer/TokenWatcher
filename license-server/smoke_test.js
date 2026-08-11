// Drives the running Express app end to end over real HTTP (in-process, on
// an ephemeral port), same spirit as shiftstack's smoke_test.py driving its
// FastAPI app via TestClient: assert on responses, not manual eyeballing.
// Uses a throwaway DB file so this never touches the real license-server.db.
'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const TEST_DB = path.join(__dirname, `.smoke-test-${process.pid}.db`);
const STRIPE_WEBHOOK_SECRET = 'smoke-test-stripe-webhook-secret';
process.env.LICENSE_DB_PATH = TEST_DB;
process.env.TOKENWATCHER_ADMIN_SECRET = 'smoke-test-admin-secret';
process.env.STRIPE_WEBHOOK_SECRET = STRIPE_WEBHOOK_SECRET;
for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) {
  if (fs.existsSync(f)) fs.unlinkSync(f);
}

const { app, initDb } = require('./server');

initDb();
const server = app.listen(0);
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;
const ADMIN_HEADERS = { 'x-admin-secret': process.env.TOKENWATCHER_ADMIN_SECRET, 'content-type': 'application/json' };

let failures = 0;

function show(label, status, body) {
  console.log(`\n-- ${label} [${status}] --`);
  console.log(body);
}

async function post(pathName, body, headers) {
  const res = await fetch(base + pathName, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function get(pathName, headers) {
  const res = await fetch(base + pathName, { headers });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

function check(condition, label) {
  if (!condition) {
    failures++;
    console.error(`  FAILED: ${label}`);
  } else {
    console.log(`  ok: ${label}`);
  }
}

async function main() {
  // --- GET /version: public, unauthenticated ---
  const version = await get('/version');
  show('GET /version', version.status, version.json);
  check(version.status === 200 && typeof version.json.version === 'string', 'version endpoint returns a version string');

  // --- admin auth is enforced ---
  const noAuth = await get('/admin/licenses');
  show('GET /admin/licenses without secret', noAuth.status, noAuth.json);
  check(noAuth.status === 401, 'admin list rejects missing secret');

  const wrongAuth = await get('/admin/licenses', { 'x-admin-secret': 'nope' });
  check(wrongAuth.status === 401, 'admin list rejects wrong secret');

  // --- issue a 1-seat license ---
  const issued = await post('/admin/licenses', { email: 'buyer@example.com', plan: 'pro', seats: 1 }, ADMIN_HEADERS);
  show('POST /admin/licenses (issue)', issued.status, issued.json);
  check(issued.status === 201 && issued.json.key, 'license issued with a raw key returned once');
  const key = issued.json.key;
  const licenseId = issued.json.id;

  // --- issuance without admin secret is rejected ---
  const issueNoAuth = await post('/admin/licenses', { email: 'x@example.com' });
  check(issueNoAuth.status === 401, 'issuance without admin secret rejected');

  // --- validate: correct key + first machine activates ---
  const v1 = await post('/licenses/validate', { key, machine_id: 'machine-A' });
  show('validate machine-A', v1.status, v1.json);
  check(v1.status === 200 && v1.json.valid === true && v1.json.plan === 'pro', 'first machine activates and validates');

  // --- validate: same machine again just re-validates (not a new seat) ---
  const v1b = await post('/licenses/validate', { key, machine_id: 'machine-A' });
  check(v1b.status === 200 && v1b.json.valid === true, 're-validating the same machine succeeds without consuming a new seat');

  // --- validate: second machine on a 1-seat license is rejected ---
  const v2 = await post('/licenses/validate', { key, machine_id: 'machine-B' });
  show('validate machine-B (should hit seat limit)', v2.status, v2.json);
  check(v2.status === 200 && v2.json.valid === false && v2.json.reason === 'seat_limit_exceeded', 'seat limit enforced for a second machine');

  // --- validate: wrong key rejected ---
  const vBad = await post('/licenses/validate', { key: 'TW-NOT-A-REAL-KEY', machine_id: 'machine-C' });
  check(vBad.status === 200 && vBad.json.valid === false && vBad.json.reason === 'not_found', 'unknown key rejected as not_found');

  // --- validate: malformed body is a 400 ---
  const vMalformed = await post('/licenses/validate', { key });
  check(vMalformed.status === 400, 'missing machine_id is a 400');

  // --- GET /admin/licenses reflects activation activity ---
  const list = await get('/admin/licenses', ADMIN_HEADERS);
  show('GET /admin/licenses', list.status, list.json);
  const row = list.json.find((l) => l.id === licenseId);
  check(!!row && row.activated_machines === 1, 'admin list shows 1 activated machine for the 1-seat license');
  check(!('key_hash' in row) && !('lookup_hash' in row), 'admin list never exposes key hashes');

  // --- revoke, then validate should fail ---
  const revoke = await post(`/admin/licenses/${licenseId}/revoke`, {}, ADMIN_HEADERS);
  show('revoke', revoke.status, revoke.json);
  check(revoke.status === 200 && !!revoke.json.revoked_at, 'revoke sets revoked_at');
  check(!('key_hash' in revoke.json) && !('lookup_hash' in revoke.json), 'revoke response never exposes key hashes');

  const vAfterRevoke = await post('/licenses/validate', { key, machine_id: 'machine-A' });
  check(vAfterRevoke.status === 200 && vAfterRevoke.json.valid === false && vAfterRevoke.json.reason === 'revoked', 'revoked license fails validation');

  // --- expired license ---
  const pastDate = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const expiredIssue = await post('/admin/licenses', { email: 'expired@example.com', seats: 1, expires_at: pastDate }, ADMIN_HEADERS);
  const expiredKey = expiredIssue.json.key;
  const vExpired = await post('/licenses/validate', { key: expiredKey, machine_id: 'machine-D' });
  show('validate an already-expired license', vExpired.status, vExpired.json);
  check(vExpired.status === 200 && vExpired.json.valid === false && vExpired.json.reason === 'expired', 'expired license fails validation');

  // --- multi-seat license allows N machines, rejects N+1 ---
  const multi = await post('/admin/licenses', { email: 'team@example.com', seats: 2 }, ADMIN_HEADERS);
  const multiKey = multi.json.key;
  const m1 = await post('/licenses/validate', { key: multiKey, machine_id: 'm1' });
  const m2 = await post('/licenses/validate', { key: multiKey, machine_id: 'm2' });
  const m3 = await post('/licenses/validate', { key: multiKey, machine_id: 'm3' });
  check(m1.json.valid && m2.json.valid, '2-seat license activates 2 distinct machines');
  check(!m3.json.valid && m3.json.reason === 'seat_limit_exceeded', '2-seat license rejects a 3rd machine');

  // --- POST /webhooks/stripe: checkout.session.completed auto-issues a license ---
  // Full edge-case coverage (redelivery/idempotency, bad signatures, stale
  // timestamps, missing email, etc.) lives in webhook_test.js — this is just
  // the happy-path smoke check for the overall suite.
  const stripeEvent = {
    id: 'evt_smoke_test',
    object: 'event',
    type: 'checkout.session.completed',
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: 'cs_smoke_test',
        object: 'checkout.session',
        customer: 'cus_smoke_test',
        customer_email: null,
        customer_details: { email: 'webhook-buyer@example.com', name: 'Webhook Buyer' },
        payment_status: 'paid',
        status: 'complete',
        metadata: { plan: 'pro', seats: '1' },
      },
    },
  };
  const stripeRawBody = JSON.stringify(stripeEvent);
  const stripeTimestamp = Math.floor(Date.now() / 1000);
  const stripeSig = crypto.createHmac('sha256', STRIPE_WEBHOOK_SECRET)
    .update(`${stripeTimestamp}.${stripeRawBody}`, 'utf8')
    .digest('hex');
  const webhookRes = await fetch(`${base}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${stripeTimestamp},v1=${stripeSig}` },
    body: stripeRawBody,
  });
  const webhookJson = await webhookRes.json().catch(() => null);
  show('POST /webhooks/stripe (checkout.session.completed)', webhookRes.status, webhookJson);
  check(
    webhookRes.status === 200 && webhookJson.received === true && !!(webhookJson.license && webhookJson.license.key),
    'Stripe webhook auto-issues a license on checkout.session.completed'
  );

  const webhookBadSig = await fetch(`${base}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': 't=123,v1=deadbeef' },
    body: stripeRawBody,
  });
  check(webhookBadSig.status === 400, 'Stripe webhook rejects a bad signature');

  server.close();
  fs.unlinkSync(TEST_DB);
  for (const f of [`${TEST_DB}-wal`, `${TEST_DB}-shm`]) if (fs.existsSync(f)) fs.unlinkSync(f);

  console.log(`\n${failures === 0 ? 'All smoke tests passed.' : `${failures} smoke test(s) FAILED.`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Smoke test crashed:', err);
  process.exit(1);
});
