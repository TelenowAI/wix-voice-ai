// ─────────────────────────────────────────────────────────────────────────────
// auth.js — Wix OAuth install + callback.
//
// Wix OAuth flow (App Market install):
//   1) The merchant clicks "Add to Site" in the Wix App Market. Wix opens this
//      app's "App URL" / redirects to our OAuth redirect URL with a one-time
//      ?code=... (and typically ?instanceId=...).
//   2) GET /wix/oauth/callback exchanges the code for a long-lived refresh_token
//      (+ a short-lived access_token) at POST https://www.wixapis.com/oauth/access.
//   3) We persist the refresh_token per INSTANCE (instanceId is the tenant key),
//      look up the App Instance to capture the instanceId/site, then (if a Telenow
//      key is already set) subscribe the Telenow result webhook.
//   4) We redirect the merchant to /app (the settings page) with ?instanceId=.
//
// The "app installed" and "app removed" lifecycle events ALSO arrive as Wix
// webhooks (JWT-signed) — see webhooks/wix.js. We persist on OAuth (the reliable
// path that yields tokens) and purge on the app-removed webhook.
// ─────────────────────────────────────────────────────────────────────────────

import express from 'express';

import { HOST, OAUTH_REDIRECT_PATH, exchangeCode, getAppInstance } from './wix.js';
import { saveInstance } from './store.js';
import { mintSessionToken } from './session.js';
import { getSettings } from './settings.js';
import { ensureTelenowHook } from './webhooks/telenow.js';

export const authRouter = express.Router();

// ── OAuth callback (Wix sends the install `code` here) ────────────────────────
authRouter.get(OAUTH_REDIRECT_PATH, async (req, res) => {
  const code = String(req.query.code || '');
  if (!code) {
    res.status(400).send('Missing ?code= from Wix OAuth redirect.');
    return;
  }

  try {
    // 1) Exchange the one-time code for tokens.
    const tokens = await exchangeCode(code);
    const refreshToken = tokens?.refresh_token;
    if (!refreshToken) {
      throw new Error('Wix did not return a refresh_token');
    }

    // 2) Resolve the instanceId (tenant key). Prefer the App Instance API; fall
    //    back to the instanceId query param Wix includes on the redirect.
    let instanceId = req.query.instanceId ? String(req.query.instanceId) : null;
    let siteId = null;
    let appId = null;
    try {
      const inst = await getAppInstance(refreshToken);
      instanceId = inst.instanceId || instanceId;
      siteId = inst.siteId;
      appId = inst.appId;
    } catch (err) {
      console.error('[auth] getAppInstance failed (using query instanceId):', err.message);
    }
    if (!instanceId) {
      throw new Error('Could not determine the Wix instanceId');
    }

    // 3) Persist the instance (refresh token + identity).
    saveInstance(instanceId, { refreshToken, siteId, appId });

    // 4) Subscribe the Telenow result webhook if the merchant already set a key
    //    (they usually set it later in /app — ensureTelenowHook is also called
    //    from the settings save path).
    try {
      const settings = getSettings(instanceId);
      if (settings.telenowApiKey) {
        await ensureTelenowHook(instanceId);
      }
    } catch (err) {
      console.error(`[auth] Telenow hook setup skipped for ${instanceId}:`, err.message);
    }

    console.log(`[auth] installed instance=${instanceId}`);

    // Send the merchant to the settings page. The instance is now VERIFIED, so
    // mint a signed session token and pass it in the URL FRAGMENT (#t=) — never
    // the query string or logs — for the UI to use as a Bearer token on /api/*.
    const token = mintSessionToken(instanceId);
    res.redirect(`/app?instanceId=${encodeURIComponent(instanceId)}#t=${encodeURIComponent(token)}`);
  } catch (err) {
    console.error('[auth] OAuth callback failed:', err.message);
    res.status(500).send(`OAuth failed: ${err.message}`);
  }
});

/**
 * Tiny landing helper. Wix opens the app at its configured App URL; if it lands
 * here with an ?instanceId we send them to the settings page, otherwise we show a
 * one-line hint with the install entry point. Mounted by server.js.
 */
export function rootHandler(req, res) {
  const instanceId = req.query.instanceId;
  if (instanceId) {
    res.redirect(`/app?instanceId=${encodeURIComponent(String(instanceId))}`);
    return;
  }
  res
    .status(200)
    .type('html')
    .send(
      `<h1>Telenow for Wix</h1>
       <p>Install this app from the <a href="https://www.wix.com/app-market" target="_blank" rel="noopener">Wix App Market</a>.</p>
       <p>OAuth redirect URL (set this in the Wix Dev Center): <code>${HOST}${OAUTH_REDIRECT_PATH}</code></p>
       <p>Already installed? Open the <a href="/app">settings page</a> (add <code>?instanceId=</code>).</p>`,
    );
}
