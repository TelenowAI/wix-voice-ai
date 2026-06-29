// ─────────────────────────────────────────────────────────────────────────────
// wix.js — Wix OAuth + access-token refresh + REST client + write-back helpers.
//
// Unlike Shopify (which has an official Node library), Wix is plain REST. This
// module centralizes everything that touches Wix:
//
//   OAuth
//   -----
//   The app is installed from the Wix App Market. Wix redirects to our redirect
//   URL with a one-time `code`. We exchange it at
//     POST https://www.wixapis.com/oauth/access
//       { grant_type:"authorization_code", client_id, client_secret, code }
//   which returns a long-lived `refresh_token` + a short-lived `access_token`.
//   We persist ONLY the refresh_token (per instance) and mint access tokens on
//   demand via:
//     POST https://www.wixapis.com/oauth/access
//       { grant_type:"refresh_token", client_id, client_secret, refresh_token }
//
//   REST calls
//   ----------
//   Authenticated with header `Authorization: <access_token>` — Wix uses the RAW
//   token, NOT "Bearer <token>". Base is https://www.wixapis.com.
//     - eCommerce Orders : /ecom/v1/orders
//     - CRM Contacts     : /contacts/v4/contacts
//     - App Instance     : /apps/v1/instance   (to read instanceId / site)
//
// SECURITY: never log the refresh/access token or the merchant's Telenow key.
// ─────────────────────────────────────────────────────────────────────────────

const HOST = (process.env.HOST || 'http://localhost:3000').replace(/\/$/, '');

/** Public OAuth redirect URL Wix sends the install `code` to. */
export const OAUTH_REDIRECT_PATH = '/wix/oauth/callback';
export const OAUTH_REDIRECT_URL = `${HOST}${OAUTH_REDIRECT_PATH}`;

const WIX_API_BASE = 'https://www.wixapis.com';
const OAUTH_URL = `${WIX_API_BASE}/oauth/access`;

const APP_ID = process.env.WIX_APP_ID || '';
const APP_SECRET = process.env.WIX_APP_SECRET || '';

if (!APP_ID || !APP_SECRET) {
  // Don't throw at import time (lets tooling/`node --check` load the module), but
  // warn loudly — OAuth will fail until these are set.
  console.warn(
    '[wix] WIX_APP_ID / WIX_APP_SECRET are not set — OAuth will fail until they are.',
  );
}

export { HOST };

export class WixError extends Error {
  /** @param {string} message @param {number} [status] @param {any} [body] */
  constructor(message, status, body) {
    super(message);
    this.name = 'WixError';
    this.status = status;
    this.body = body;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// OAuth
// ─────────────────────────────────────────────────────────────────────────────

/** Low-level POST to the Wix OAuth token endpoint. */
async function oauthPost(body) {
  let res;
  try {
    res = await fetch(OAUTH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new WixError(`Wix OAuth request failed: ${err.message}`);
  }
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg = data?.message || data?.error_description || data?.error || `Wix OAuth → ${res.status}`;
    throw new WixError(typeof msg === 'string' ? msg : JSON.stringify(msg), res.status, data);
  }
  return data;
}

/**
 * Exchange a one-time install `code` for tokens.
 * @param {string} code  The `code` query param Wix sent to the redirect URL.
 * @returns {Promise<{ refresh_token: string, access_token: string }>}
 */
export function exchangeCode(code) {
  if (!code) throw new WixError('exchangeCode: code is required');
  return oauthPost({
    grant_type: 'authorization_code',
    client_id: APP_ID,
    client_secret: APP_SECRET,
    code,
  });
}

/**
 * Mint a fresh short-lived access token from a long-lived refresh token.
 * @param {string} refreshToken
 * @returns {Promise<{ access_token: string, refresh_token?: string }>}
 */
export function refreshAccessToken(refreshToken) {
  if (!refreshToken) throw new WixError('refreshAccessToken: refreshToken is required');
  return oauthPost({
    grant_type: 'refresh_token',
    client_id: APP_ID,
    client_secret: APP_SECRET,
    refresh_token: refreshToken,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Access-token cache (in memory; per refresh token)
//
// Access tokens are short-lived (~5 min). We cache the minted token in memory
// keyed by the refresh token and refresh ~30s before expiry. NOT persisted —
// only the refresh token is durable (see store.js). For multi-instance prod,
// move this cache to a shared store (Redis) or just mint per request.
// ─────────────────────────────────────────────────────────────────────────────

/** @type {Map<string, { token: string, expiresAt: number }>} */
const accessTokenCache = new Map();
const ACCESS_TOKEN_TTL_MS = 4 * 60 * 1000; // assume ~5min; refresh a bit early
const REFRESH_SKEW_MS = 30 * 1000;

/**
 * Get a valid access token for a refresh token, minting/refreshing as needed.
 * @param {string} refreshToken
 * @returns {Promise<string>}
 */
export async function getAccessToken(refreshToken) {
  if (!refreshToken) throw new WixError('getAccessToken: refreshToken is required');
  const cached = accessTokenCache.get(refreshToken);
  if (cached && cached.expiresAt - REFRESH_SKEW_MS > Date.now()) {
    return cached.token;
  }
  const tokens = await refreshAccessToken(refreshToken);
  const token = tokens?.access_token;
  if (!token) throw new WixError('Wix did not return an access_token on refresh');
  accessTokenCache.set(refreshToken, { token, expiresAt: Date.now() + ACCESS_TOKEN_TTL_MS });
  return token;
}

/** Drop a cached access token (e.g. on uninstall). */
export function forgetAccessToken(refreshToken) {
  if (refreshToken) accessTokenCache.delete(refreshToken);
}

// ─────────────────────────────────────────────────────────────────────────────
// Authenticated Wix REST request
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Make an authenticated Wix REST request for an instance. Resolves the instance's
 * refresh token, mints an access token, and sends `Authorization: <token>` (RAW).
 * @param {string} refreshToken  the instance's persisted refresh token
 * @param {string} method
 * @param {string} path          e.g. "/ecom/v1/orders/123"
 * @param {object} [body]
 * @returns {Promise<any>} parsed JSON (or null)
 */
async function wixRequest(refreshToken, method, path, body) {
  const accessToken = await getAccessToken(refreshToken);
  let res;
  try {
    res = await fetch(`${WIX_API_BASE}${path}`, {
      method,
      headers: {
        // Wix uses the RAW token here, NOT "Bearer <token>".
        Authorization: accessToken,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new WixError(`Wix ${method} ${path} failed: ${err.message}`);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg = data?.message || data?.error || `Wix ${method} ${path} → ${res.status}`;
    throw new WixError(typeof msg === 'string' ? msg : JSON.stringify(msg), res.status, data);
  }
  return data;
}

// ─────────────────────────────────────────────────────────────────────────────
// App Instance lookup
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Read the App Instance for a refresh token. Returns the Wix instanceId (the
 * tenant key we store everything under) plus the site id when present.
 * GET https://www.wixapis.com/apps/v1/instance
 * @param {string} refreshToken
 * @returns {Promise<{ instanceId: string|null, siteId: string|null, appId: string|null,
 *                      raw: object }>}
 */
export async function getAppInstance(refreshToken) {
  const data = await wixRequest(refreshToken, 'GET', '/apps/v1/instance');
  const inst = data?.instance || data || {};
  const site = data?.site || {};
  return {
    instanceId: inst.instanceId || null,
    siteId: site.siteId || inst.siteId || null,
    appId: inst.appId || null,
    raw: data,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// eCommerce Orders — read + write-back helpers
// https://www.wixapis.com/ecom/v1/orders
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Fetch a single eCommerce order.
 * @param {string} refreshToken @param {string} orderId
 * @returns {Promise<object|undefined>} the order object
 */
export async function getOrder(refreshToken, orderId) {
  const data = await wixRequest(
    refreshToken,
    'GET',
    `/ecom/v1/orders/${encodeURIComponent(orderId)}`,
  );
  return data?.order || data;
}

/**
 * Append a line to an order's buyer/merchant note. Wix stores a single
 * `buyerNote` and the orders API does not expose a generic free-text "note" the
 * way Shopify does, so we record outcomes as an order-level **activity** instead
 * (the timeline merchants actually read). This helper adds a CUSTOM activity.
 * POST /ecom/v1/orders/{orderId}/create-activity
 * @param {string} refreshToken @param {string} orderId @param {string} line
 */
export async function addOrderActivity(refreshToken, orderId, line) {
  if (!line) return;
  return wixRequest(
    refreshToken,
    'POST',
    `/ecom/v1/orders/${encodeURIComponent(orderId)}/create-activity`,
    {
      activity: {
        type: 'CUSTOM_ACTIVITY',
        customActivity: { type: 'telenow-call', additionalData: { note: String(line) } },
      },
    },
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// CRM Contacts — read + write-back helpers
// https://www.wixapis.com/contacts/v4/contacts
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Fetch a single CRM contact.
 * @param {string} refreshToken @param {string} contactId
 * @returns {Promise<object|undefined>} the contact object
 */
export async function getContact(refreshToken, contactId) {
  const data = await wixRequest(
    refreshToken,
    'GET',
    `/contacts/v4/contacts/${encodeURIComponent(contactId)}`,
  );
  return data?.contact || data;
}

/**
 * Attach a label to a contact (Wix labels are the closest analog to Shopify
 * order tags for CRM records — e.g. "telenow-cod-confirmed"). Labels are
 * referenced by key; we use the public label endpoint that creates/attaches by
 * displayName so the merchant doesn't have to pre-create them.
 * POST /contacts/v4/contacts/{contactId}/labels
 * @param {string} refreshToken @param {string} contactId @param {string|string[]} labelKeys
 */
export async function addContactLabels(refreshToken, contactId, labelKeys) {
  const keys = (Array.isArray(labelKeys) ? labelKeys : [labelKeys])
    .map((k) => String(k).trim())
    .filter(Boolean);
  if (keys.length === 0) return;
  return wixRequest(
    refreshToken,
    'POST',
    `/contacts/v4/contacts/${encodeURIComponent(contactId)}/labels`,
    { labelKeys: keys },
  );
}

/**
 * Add a free-text note to a contact's activity timeline. Uses the CRM activities
 * service so the outcome shows on the contact's timeline in the Wix dashboard.
 * POST /crm/v2/activities  (legacy: /contacts/v4 has no note endpoint)
 * @param {string} refreshToken @param {string} contactId @param {string} line
 */
export async function addContactNote(refreshToken, contactId, line) {
  if (!line) return;
  return wixRequest(refreshToken, 'POST', '/crm/v2/activities', {
    activity: {
      contactId,
      activityType: 'NOTE',
      // Wix activity "note" carries content under details/info depending on type.
      note: { content: String(line).slice(0, 5000) },
    },
  });
}
