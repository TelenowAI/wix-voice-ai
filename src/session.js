// ─────────────────────────────────────────────────────────────────────────────
// session.js — signed session tokens for the embedded settings UI (/api/* auth).
//
// The /api/* data routes expose tenant PII (leads) and let the merchant overwrite
// their Telenow API key / agent ids / automations. The non-secret instanceId
// alone MUST NOT authenticate those routes (anyone who guesses another tenant's
// instanceId could read/overwrite it — an IDOR). Instead, after the install /
// OAuth callback VERIFIES the instance, we mint a short-lived signed token and
// hand it to the UI via the URL fragment; the UI then sends it as
// `Authorization: Bearer <t>` on every /api/* call, and we derive the instanceId
// FROM THE TOKEN.
//
// Token format (mirrors the proven Magento RecoveryUrl HMAC scheme):
//   token = base64url("<instanceId>.<exp>.<hmac>")
//   hmac  = HMAC-SHA256("<instanceId>.<exp>", APP_SECRET)
//   exp   = unix-seconds, now + 8h
// We compare the hmac with crypto.timingSafeEqual (constant time) and reject
// expired tokens. APP_SECRET is the app's existing OAuth secret (WIX_APP_SECRET);
// if it's unset the token cannot be minted/verified and the routes degrade to 401.
// ─────────────────────────────────────────────────────────────────────────────

import crypto from 'node:crypto';

const TTL_SECONDS = 8 * 60 * 60; // 8h

/** The app secret used for OAuth doubles as the token signing key. */
function appSecret() {
  return process.env.WIX_APP_SECRET || '';
}

function base64UrlEncode(str) {
  return Buffer.from(str, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4;
  const padded = pad ? b64 + '='.repeat(4 - pad) : b64;
  try {
    return Buffer.from(padded, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

/**
 * Mint a signed session token for an instance, or '' when it can't be signed
 * (no instanceId, or no APP_SECRET — degrade safely).
 * @param {string} instanceId
 * @returns {string} base64url token, or ''.
 */
export function mintSessionToken(instanceId) {
  const id = instanceId ? String(instanceId) : '';
  if (!id) return '';
  const key = appSecret();
  if (!key) return '';
  const exp = Math.floor(Date.now() / 1000) + TTL_SECONDS;
  const data = `${id}.${exp}`;
  const hmac = crypto.createHmac('sha256', key).update(data, 'utf8').digest('hex');
  return base64UrlEncode(`${data}.${hmac}`);
}

/**
 * Verify a session token and return the encoded instanceId, or null when the
 * token is missing, malformed, tampered, or expired.
 * @param {string} token base64url token from the Authorization header.
 * @returns {string|null}
 */
export function verifySessionToken(token) {
  const t = token ? String(token).trim() : '';
  if (!t) return null;
  const key = appSecret();
  if (!key) return null;

  const decoded = base64UrlDecode(t);
  if (!decoded) return null;

  // "<instanceId>.<exp>.<hmac>" — split into exactly three parts. instanceId is
  // opaque and may not contain '.', exp + hmac never do, so split from the right.
  const parts = decoded.split('.');
  if (parts.length !== 3) return null;
  const [instanceId, expPart, providedHmac] = parts;
  if (!instanceId || !/^\d+$/.test(expPart) || !providedHmac) return null;

  const data = `${instanceId}.${expPart}`;
  const expectedHmac = crypto.createHmac('sha256', key).update(data, 'utf8').digest('hex');
  const a = Buffer.from(providedHmac);
  const b = Buffer.from(expectedHmac);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  if (Number(expPart) < Math.floor(Date.now() / 1000)) return null; // expired

  return instanceId;
}
