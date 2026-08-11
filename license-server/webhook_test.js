// Simulates Stripe delivering webhooks to POST /webhooks/stripe — same
// in-process-HTTP-over-an-ephemeral-port-plus-throwaway-DB pattern as
// smoke_test.js. No Stripe SDK, no network access to Stripe: this hand-
// builds the event JSON Stripe would send for a completed Checkout Session
// and signs it with the exact HMAC scheme Stripe itself uses (the same
// scheme /webhooks/stripe verifies via auth.verifyStripeSignature), so it
// exercises the real signature-checking code path rather than bypassing it.
'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const TEST_DB = path.join(__dirname, `.webhook-test-${process.pid}.db`);
const WEBHOOK_SECRET = 'whsec_test_secret_for_webhook_test';
process.env.LICENSE_DB_PATH = TEST_DB;
process.env.TOKENWATCHER_ADMIN_SECRET = 'webhook-test-admin-secret';
process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) {
  if (fs.existsSync(f)) fs.unlinkSync(f);
}

const { app, initDb } = require('./server');

initDb();
const server = app.listen(0);
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

let failures = 0;

function check(condition, label) {
  if (!condition) {
    failures++;
    console.error(`  FAILED: ${label}`);
  } else {
    console.log(`  ok: ${label}`);
  }
}

function show(label, status, body) {
  console.log(`\n-- ${label} [${status}] --`);
  console.log(body);
}

// Reproduces Stripe's documented webhook signing scheme — the same thing
// stripe-node's own `stripe.webhooks.generateTestHeaderString` test helper
// produces. No SDK required: it's just HMAC-SHA256 over "timestamp.body".
function signStripePayload(rawBody, secret, timestamp = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

async function postWebhook(event, { secret = WEBHOOK_SECRET, timestamp, omitSignature = false } = {}) {
  const rawBody = JSON.stringify(event);
  const headers = { 'content-type': 'application/json' };
  if (!omitSignature) {
    headers['stripe-signature'] = signStripePayload(rawBody, secret, timestamp);
  }
  const res = await fetch(`${base}/webhooks/stripe`, { method: 'POST', headers, body: rawBody });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

// Builds a checkout.session.completed event with the same shape Stripe
// actually sends (trimmed to the fields this service reads).
function checkoutCompletedEvent({ sessionId, customerId, email, plan, seats }) {
  return {
    id: `evt_${crypto.randomBytes(8).toString('hex')}`,
    object: 'event',
    type: 'checkout.session.completed',
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: sessionId,
        object: 'checkout.session',
        customer: customerId,
        customer_email: null,
        customer_details: email ? { email, name: 'Test Buyer' } : null,
        payment_status: 'paid',
        status: 'complete',
        amount_total: 4900,
        currency: 'usd',
        metadata: {
          ...(plan ? { plan } : {}),
          ...(seats ? { seats: String(seats) } : {}),
        },
      },
    },
  };
}

async function main() {
  // --- happy path: checkout.session.completed auto-issues a license ---
  const sessionId = `cs_test_${crypto.randomBytes(6).toString('hex')}`;
  const event = checkoutCompletedEvent({
    sessionId,
    customerId: 'cus_TEST123',
    email: 'buyer@example.com',
    plan: 'pro',
    seats: 3,
  });
  const first = await postWebhook(event);
  show('checkout.session.completed', first.status, first.json);
  check(first.status === 200 && first.json.received === true, 'webhook acknowledged with 200');
  check(!!(first.json.license && first.json.license.key), 'license auto-issued, raw key returned');
  check(first.json.license.email === 'buyer@example.com', 'issued license carries the checkout email');
  check(first.json.license.plan === 'pro' && first.json.license.seats === 3, 'plan/seats taken from session metadata');
  check(first.json.license.stripe_customer_id === 'cus_TEST123', 'stripe_customer_id recorded on the license');
  const issuedKey = first.json.license.key;
  const licenseId = first.json.license.id;

  // --- the auto-issued key actually works against /licenses/validate ---
  const validateRes = await fetch(`${base}/licenses/validate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: issuedKey, machine_id: 'webhook-test-machine' }),
  });
  const validateJson = await validateRes.json();
  show('validate the auto-issued key', validateRes.status, validateJson);
  check(validateJson.valid === true && validateJson.plan === 'pro', 'webhook-issued key validates like any other license');

  // --- redelivery of the same event (Stripe retries on timeout) is a no-op ---
  const redelivered = await postWebhook(event);
  show('redelivered checkout.session.completed (same session id)', redelivered.status, redelivered.json);
  check(
    redelivered.status === 200 && redelivered.json.duplicate === true && redelivered.json.license_id === licenseId,
    'redelivered event is idempotent — no second license minted'
  );

  // --- no metadata on the session -> falls back to pro / 1 seat ---
  const noMetaEvent = checkoutCompletedEvent({
    sessionId: `cs_test_${crypto.randomBytes(6).toString('hex')}`,
    customerId: 'cus_TEST456',
    email: 'nometa@example.com',
  });
  const noMeta = await postWebhook(noMetaEvent);
  show('checkout.session.completed with no metadata', noMeta.status, noMeta.json);
  check(noMeta.json.license.plan === 'pro' && noMeta.json.license.seats === 1, 'defaults to pro / 1 seat when metadata is absent');

  // --- irrelevant event types are acknowledged, not acted on ---
  const otherEvent = { id: 'evt_other', object: 'event', type: 'customer.subscription.deleted', data: { object: {} } };
  const other = await postWebhook(otherEvent);
  show('unrelated event type', other.status, other.json);
  check(
    other.status === 200 && other.json.received === true && other.json.ignored === 'customer.subscription.deleted',
    'non-checkout event types are acknowledged and ignored, not rejected'
  );

  // --- missing signature header is rejected ---
  const noSig = await postWebhook(event, { omitSignature: true });
  check(noSig.status === 400, 'missing stripe-signature header is rejected with 400');

  // --- signature made with the wrong secret is rejected ---
  const wrongSecret = await postWebhook(event, { secret: 'whsec_not_the_real_one' });
  check(wrongSecret.status === 400, 'signature signed with the wrong secret is rejected');

  // --- stale timestamp is rejected (replay-attack tolerance window) ---
  const stale = await postWebhook(event, { timestamp: Math.floor(Date.now() / 1000) - 3600 });
  check(stale.status === 400, 'signature outside the tolerance window is rejected');

  // --- checkout session with no email at all is rejected ---
  const noEmailEvent = checkoutCompletedEvent({ sessionId: 'cs_test_noemail', customerId: 'cus_X' });
  const noEmail = await postWebhook(noEmailEvent);
  show('checkout.session.completed with no email', noEmail.status, noEmail.json);
  check(noEmail.status === 400, 'checkout session missing a customer email is rejected');

  server.close();
  fs.unlinkSync(TEST_DB);
  for (const f of [`${TEST_DB}-wal`, `${TEST_DB}-shm`]) if (fs.existsSync(f)) fs.unlinkSync(f);

  console.log(`\n${failures === 0 ? 'All webhook tests passed.' : `${failures} webhook test(s) FAILED.`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Webhook test crashed:', err);
  process.exit(1);
});
