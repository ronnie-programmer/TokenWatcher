// Key hashing + admin-secret verification. Mirrors shiftstack's app/auth.py
// pattern (hash_password/verify_password via hashlib.pbkdf2_hmac, admin auth
// via hmac.compare_digest against a shared secret) ported to Node's crypto.
const crypto = require('crypto');

const _DEV_ADMIN_SECRET = 'dev-admin-secret-change-in-production';
const ADMIN_SECRET = process.env.TOKENWATCHER_ADMIN_SECRET || _DEV_ADMIN_SECRET;

if (ADMIN_SECRET === _DEV_ADMIN_SECRET) {
  console.warn(
    '[license-server] Using the hardcoded dev admin secret — set ' +
    'TOKENWATCHER_ADMIN_SECRET before deploying anywhere real.'
  );
}

const PBKDF2_ITERATIONS = 200_000;
const PBKDF2_KEYLEN = 32;
const PBKDF2_DIGEST = 'sha256';

// Salted pbkdf2 hash of the raw license key, stored at rest — same pattern
// shiftstack uses for account passwords. This is the value actually trusted
// for verification; it is never used for row lookup (a per-row random salt
// makes that an O(n) scan, see lookupHash below for why that's split out).
function hashKey(rawKey, saltBuf) {
  const salt = saltBuf || crypto.randomBytes(16);
  const digest = crypto.pbkdf2Sync(rawKey, salt, PBKDF2_ITERATIONS, PBKDF2_KEYLEN, PBKDF2_DIGEST);
  return `${salt.toString('hex')}$${digest.toString('hex')}`;
}

function verifyKey(rawKey, stored) {
  const [saltHex, digestHex] = String(stored || '').split('$');
  if (!saltHex || !digestHex) return false;
  const salt = Buffer.from(saltHex, 'hex');
  const candidate = crypto.pbkdf2Sync(rawKey, salt, PBKDF2_ITERATIONS, PBKDF2_KEYLEN, PBKDF2_DIGEST);
  const stored_ = Buffer.from(digestHex, 'hex');
  if (candidate.length !== stored_.length) return false;
  return crypto.timingSafeEqual(candidate, stored_);
}

// Deterministic (unsalted) SHA-256 digest of the raw key, stored indexed and
// unique, used ONLY to find which license row a submitted key might belong
// to in O(1) — never treated as proof of possession. License keys are
// server-generated with 128+ bits of entropy (not user-chosen, low-entropy
// passwords), so an unsalted digest doesn't reintroduce a rainbow-table risk
// the way it would for passwords; the salted pbkdf2 hash above is what's
// actually checked before a key is trusted.
function lookupHash(rawKey) {
  return crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

// Random, human-typeable-ish license key: TW-XXXXX-XXXXX-XXXXX-XXXXX
function generateLicenseKey() {
  const raw = crypto.randomBytes(20).toString('base64url').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const padded = (raw + crypto.randomBytes(20).toString('hex').toUpperCase()).slice(0, 20);
  const groups = padded.match(/.{1,5}/g);
  return `TW-${groups.join('-')}`;
}

function verifyAdminSecret(provided) {
  const expected = Buffer.from(ADMIN_SECRET, 'utf8');
  const candidate = Buffer.from(String(provided || ''), 'utf8');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

// Same dev-fallback-with-warning shape as ADMIN_SECRET above. Real value
// comes from Stripe (the Dashboard webhook endpoint's signing secret, or
// `stripe listen`'s printed secret for local testing).
const _DEV_STRIPE_WEBHOOK_SECRET = 'whsec_dev_stripe_webhook_secret_change_me';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || _DEV_STRIPE_WEBHOOK_SECRET;

if (STRIPE_WEBHOOK_SECRET === _DEV_STRIPE_WEBHOOK_SECRET) {
  console.warn(
    '[license-server] Using the hardcoded dev Stripe webhook secret — set ' +
    'STRIPE_WEBHOOK_SECRET (from `stripe listen` or the Dashboard webhook ' +
    'endpoint config) before pointing a real Payment Link at this service.'
  );
}

// Replay-attack tolerance window, same default Stripe's own SDK uses.
const STRIPE_SIG_TOLERANCE_SECONDS = 300;

// Verifies a Stripe-Signature header against the *raw* request body, using
// Stripe's own documented (SDK-independent) scheme: HMAC-SHA256 of
// "{timestamp}.{rawBody}" with the endpoint's signing secret, timing-safe
// compared against the v1 signature(s) in the header. No `stripe` package
// dependency needed — this is just HMAC over bytes, same as verifyAdminSecret
// above is just a timing-safe compare.
function verifyStripeSignature(rawBody, sigHeader, secret) {
  if (!sigHeader || typeof sigHeader !== 'string') return false;

  let timestamp = null;
  const v1Signatures = [];
  for (const piece of sigHeader.split(',')) {
    const [k, v] = piece.split('=');
    if (k === 't') timestamp = v;
    else if (k === 'v1' && v) v1Signatures.push(v);
  }
  if (!timestamp || v1Signatures.length === 0) return false;

  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (!Number.isFinite(age) || age > STRIPE_SIG_TOLERANCE_SECONDS) return false;

  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest();
  return v1Signatures.some((sig) => {
    let sigBuf;
    try {
      sigBuf = Buffer.from(sig, 'hex');
    } catch {
      return false;
    }
    return sigBuf.length === expected.length && crypto.timingSafeEqual(sigBuf, expected);
  });
}

module.exports = {
  hashKey,
  verifyKey,
  lookupHash,
  generateLicenseKey,
  verifyAdminSecret,
  ADMIN_SECRET,
  verifyStripeSignature,
  STRIPE_WEBHOOK_SECRET,
};
