// ─────────────────────────────────────────────────────────────────────────────
// server.js — Express app entrypoint.
//
// Wiring order matters because of body parsers:
//   - Webhook routes need the RAW body:
//       * Wix webhooks are a signed JWT (jwt.verify needs the exact string).
//       * Telenow webhooks are HMAC-signed over the raw bytes.
//     Both get express.text({ type:'*/*' }) and are mounted BEFORE express.json().
//   - The settings API gets express.json().
//   - /app serves the static settings page.
//
// Run with: `npm start` (needs env from .env — see .env.example).
// ─────────────────────────────────────────────────────────────────────────────

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import 'dotenv/config';
import express from 'express';

import { HOST, OAUTH_REDIRECT_PATH } from './wix.js';
import { authRouter, rootHandler } from './auth.js';
import { wixWebhookRouter, WIX_WEBHOOK_PATH } from './webhooks/wix.js';
import { telenowWebhookRouter, ensureTelenowHook } from './webhooks/telenow.js';
import { getSettings, getRedactedSettings, updateSettings, AUTOMATIONS } from './settings.js';
import { getInstance, listLeads } from './store.js';
import { verifySessionToken } from './session.js';
import { TelenowClient } from './telenow.js';
import { runWinBackSweep } from './automations/winBack.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;

const app = express();
app.disable('x-powered-by');

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/healthz', (_req, res) => res.json({ ok: true, service: 'telenow-wix' }));

// ── Webhook receivers (RAW body — must come before express.json) ──────────────
// Wix JWT signature and Telenow X-VoiceAI-Signature both need the raw bytes.
app.use(WIX_WEBHOOK_PATH, express.text({ type: '*/*', limit: '2mb' }), wixWebhookRouter);
app.use('/telenow/webhook', express.text({ type: '*/*', limit: '2mb' }), telenowWebhookRouter);

// ── Everything else can use JSON ──────────────────────────────────────────────
app.use(express.json({ limit: '1mb' }));

// ── OAuth (install callback) ──────────────────────────────────────────────────
app.use(authRouter);

// ── Landing ───────────────────────────────────────────────────────────────────
app.get('/', rootHandler);

// ── Embedded settings UI ──────────────────────────────────────────────────────
app.get('/app', (_req, res) => {
  // The page reads ?instanceId= itself; we just serve the static page.
  res.sendFile(path.join(__dirname, 'public', 'app.html'));
});

// ─────────────────────────────────────────────────────────────────────────────
// Settings API (consumed by /app)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Authenticate + resolve the instance from the SIGNED session token in the
 * `Authorization: Bearer <t>` header (NOT the non-secret ?instanceId= query — a
 * tenant's instanceId is guessable, so trusting it would be an IDOR letting any
 * caller read another tenant's leads/PII and overwrite its API key/automations).
 * The token is minted at the verified install/OAuth entry point. 401 on a
 * missing/invalid/expired token; 404 if the instance is no longer installed.
 */
function requireInstalledInstance(req, res) {
  const header = req.get('authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(header);
  const token = m ? m[1].trim() : '';
  const instanceId = verifySessionToken(token);
  if (!instanceId) {
    res.status(401).json({ error: 'unauthorized — missing or invalid session token' });
    return null;
  }
  if (!getInstance(instanceId)) {
    res.status(404).json({ error: 'instance not installed — complete OAuth first' });
    return null;
  }
  return instanceId;
}

// GET current settings (redacted key) + the automation catalog for the UI.
app.get('/api/settings', (req, res) => {
  const instanceId = requireInstalledInstance(req, res);
  if (!instanceId) return;
  res.json({
    settings: getRedactedSettings(instanceId),
    catalog: AUTOMATIONS.map(({ key, label, triggers }) => ({ key, label, triggers })),
  });
});

// GET captured leads (newest first) for the Leads view in the embedded app.
app.get('/api/leads', (req, res) => {
  const instanceId = requireInstalledInstance(req, res);
  if (!instanceId) return;
  res.json({ leads: listLeads(instanceId, 100) });
});

// POST settings update. If the API key changed, (re)subscribe the Telenow hook.
app.post('/api/settings', async (req, res) => {
  const instanceId = requireInstalledInstance(req, res);
  if (!instanceId) return;

  const before = getSettings(instanceId).telenowApiKey;
  const patch = sanitizeSettingsPatch(req.body);
  const saved = updateSettings(instanceId, patch);

  // If a (new) key was provided, validate it and ensure the result webhook hook.
  let hookStatus = '';
  if (patch.telenowApiKey && patch.telenowApiKey !== before) {
    try {
      const client = new TelenowClient(saved.telenowApiKey);
      await client.me(); // throws if invalid
      await ensureTelenowHook(instanceId);
      hookStatus = 'Telenow connected and result webhook subscribed.';
    } catch (err) {
      hookStatus = `Saved, but Telenow setup failed: ${err.message}`;
    }
  }

  res.json({ settings: getRedactedSettings(instanceId), hookStatus });
});

// POST validate-key: optionally save a new key, then call Telenow /me.
app.post('/api/validate-key', async (req, res) => {
  const instanceId = requireInstalledInstance(req, res);
  if (!instanceId) return;

  if (req.body?.telenowApiKey) {
    updateSettings(instanceId, { telenowApiKey: String(req.body.telenowApiKey) });
  }
  const key = getSettings(instanceId).telenowApiKey;
  if (!key) {
    res.status(400).json({ error: 'no API key set' });
    return;
  }
  try {
    const me = await new TelenowClient(key).me();
    res.json(me);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Whitelist + coerce the settings patch coming from the browser so we never
 * persist arbitrary fields. Mirrors the shape settings.js understands.
 */
function sanitizeSettingsPatch(body = {}) {
  const out = {};
  if (typeof body.telenowApiKey === 'string' && body.telenowApiKey.trim()) {
    out.telenowApiKey = body.telenowApiKey.trim();
  }
  if (body.winBackDays != null) out.winBackDays = Number(body.winBackDays) || 60;

  if (body.automations && typeof body.automations === 'object') {
    out.automations = {};
    for (const def of AUTOMATIONS) {
      const a = body.automations[def.key];
      if (!a) continue;
      out.automations[def.key] = {
        enabled: Boolean(a.enabled),
        agentId: typeof a.agentId === 'string' ? a.agentId.trim() : '',
        delayMinutes: Math.max(0, Number(a.delayMinutes) || 0),
        filters: a.filters && typeof a.filters === 'object' ? a.filters : undefined,
        quietHours: a.quietHours
          ? {
              enabled: Boolean(a.quietHours.enabled),
              start: String(a.quietHours.start || '21:00'),
              end: String(a.quietHours.end || '09:00'),
              timezone: String(a.quietHours.timezone || 'Asia/Kolkata'),
            }
          : undefined,
      };
      // Drop undefined keys so updateSettings' deep-merge keeps existing values.
      if (out.automations[def.key].filters === undefined) delete out.automations[def.key].filters;
      if (out.automations[def.key].quietHours === undefined) {
        delete out.automations[def.key].quietHours;
      }
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Scheduled jobs (win-back)
//
// Simple setInterval scheduler. TODO: swap for node-cron or a real job runner in
// production; also guard against overlapping runs across multiple instances.
// ─────────────────────────────────────────────────────────────────────────────

const SWEEP_INTERVAL_MS = Number(process.env.SWEEP_INTERVAL_MS) || 6 * 60 * 60 * 1000; // 6h

function startSchedulers() {
  const tick = async () => {
    try {
      await runWinBackSweep();
    } catch (err) {
      console.error('[scheduler] win-back sweep error:', err.message);
    }
  };
  // Don't run immediately at boot (let the process settle); first run after one
  // interval. Set SWEEP_RUN_ON_BOOT=1 to run once at startup for testing.
  if (process.env.SWEEP_RUN_ON_BOOT === '1') tick();
  const t = setInterval(tick, SWEEP_INTERVAL_MS);
  t.unref?.(); // don't keep the process alive solely for the timer
  console.log(`[scheduler] win-back sweep every ${Math.round(SWEEP_INTERVAL_MS / 3600000)}h`);
}

// ── 404 + error handlers ──────────────────────────────────────────────────────
app.use((req, res) => res.status(404).json({ error: 'not found', path: req.path }));
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  console.error('[server] unhandled error:', err);
  if (!res.headersSent) res.status(500).json({ error: 'internal error' });
});

// ── Boot ──────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\nTelenow Wix app listening on :${PORT}`);
  console.log(`  Public HOST:        ${HOST}`);
  console.log(`  OAuth redirect URL: ${HOST}${OAUTH_REDIRECT_PATH}`);
  console.log(`  Settings UI:        ${HOST}/app?instanceId=YOUR-INSTANCE-ID`);
  console.log(`  Wix webhooks →      ${HOST}${WIX_WEBHOOK_PATH}`);
  console.log(`  Telenow webhooks →  ${HOST}/telenow/webhook`);
  console.log(`  Telenow API base:   ${process.env.TELENOW_API_BASE || 'https://api.telenow.ai'}\n`);
  startSchedulers();
});

export { app };
