// ─────────────────────────────────────────────────────────────────────────────
// webhooks/telenow.js — receive Telenow call-result webhooks + write back to Wix.
//
// Inbound from Telenow → this app:
//   headers: X-VoiceAI-Signature: sha256=<hex HMAC-SHA256 of raw body>
//            X-VoiceAI-Event:     call.ended | call.analyzed
//            X-VoiceAI-Delivery:  <uuid>
//   body (call.ended / call.analyzed):
//     { event_type, session_id, agent_id, status, duration, from_number,
//       to_number, ended_at, identifier?, transcript?, analysis? }
//
// We verify the HMAC over the RAW body using the signing secret returned when we
// created the hook (persisted per-instance in the store). We try the secret of
// the instance that owns the originating call (looked up via session_id→entity
// map); if the call isn't found, we fall back to trying all known secrets.
//
// Write-back (LEAD BRANCH RESOLVES BEFORE THE ORDER PATH):
//   - lead callback result → patch the lead row (status/disposition/summary)
//   - COD confirmation result → label the contact telenow-cod-* + order activity
//   - any other order call → order activity note (+ contact note when known)
//
// Also exports ensureTelenowHook()/removeTelenowHook() used at install + settings.
// ─────────────────────────────────────────────────────────────────────────────

import crypto from 'node:crypto';
import express from 'express';

import {
  HOST,
  addOrderActivity,
  addContactLabels,
  addContactNote,
} from '../wix.js';
import { getInstance } from '../store.js';
import { getSettings } from '../settings.js';
import {
  getHook,
  saveHook,
  deleteHook,
  getCall,
  deleteCall,
  listInstances,
  updateLead,
} from '../store.js';
import { TelenowClient } from '../telenow.js';

export const telenowWebhookRouter = express.Router();

const WEBHOOK_PATH = '/telenow/webhook';

/** Absolute URL Telenow should POST results to (used when creating the hook). */
export const TELENOW_WEBHOOK_URL = `${HOST}${WEBHOOK_PATH}`;

// ─────────────────────────────────────────────────────────────────────────────
// Hook lifecycle (subscribe / unsubscribe to Telenow result webhooks)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Ensure this instance has exactly one Telenow webhook subscription pointing at
 * us, and persist its signing secret. Idempotent: reuses an existing matching
 * hook. Call this after the merchant saves their API key.
 * @param {string} instanceId
 */
export async function ensureTelenowHook(instanceId) {
  const settings = getSettings(instanceId);
  if (!settings.telenowApiKey) throw new Error('No Telenow API key set for instance');

  const client = new TelenowClient(settings.telenowApiKey);
  const existingLocal = getHook(instanceId);

  // Check Telenow's side for a wix-source hook pointing at our URL.
  let remote = [];
  try {
    remote = await client.listHooks('wix');
  } catch (err) {
    console.error(`[telenow] listHooks failed for ${instanceId}:`, err.message);
  }
  // Hook fields from the list endpoint are snake_case (target_url).
  const match = (remote || []).find((h) => h.target_url === TELENOW_WEBHOOK_URL);

  if (match && existingLocal?.id === match.id && existingLocal?.secret) {
    return existingLocal; // already wired and we have the secret
  }

  // If there's a remote match but we lost the secret, recreate it (the secret is
  // only returned at creation time). Delete the stale one first.
  if (match) {
    try {
      await client.deleteHook(match.id);
    } catch (err) {
      console.error(`[telenow] could not delete stale hook ${match.id}:`, err.message);
    }
  }

  const created = await client.createHook({
    targetUrl: TELENOW_WEBHOOK_URL,
    events: ['call.ended', 'call.analyzed'],
    source: 'wix',
    includeTranscript: true,
  });
  // The signing secret is only returned at creation. Prefer signing_secret;
  // the backend also returns it as `secret` for backward compatibility.
  const signingSecret = created?.signing_secret ?? created?.secret;
  if (!signingSecret) {
    throw new Error('Telenow createHook did not return a signing secret');
  }
  saveHook(instanceId, { id: created.id, secret: signingSecret });
  console.log(`[telenow] hook created for ${instanceId} (id=${created.id})`);
  return getHook(instanceId);
}

/** Remove this instance's Telenow webhook subscription (on uninstall / key change). */
export async function removeTelenowHook(instanceId) {
  const local = getHook(instanceId);
  const settings = getSettings(instanceId);
  if (local?.id && settings.telenowApiKey) {
    try {
      const client = new TelenowClient(settings.telenowApiKey);
      await client.deleteHook(local.id);
    } catch (err) {
      console.error(`[telenow] deleteHook failed for ${instanceId}:`, err.message);
    }
  }
  deleteHook(instanceId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Signature verification
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Verify X-VoiceAI-Signature ("sha256=<hex>") over the raw body with a secret.
 * Telenow emits HMAC-SHA256 hex-encoded (backend uses hex::encode; the
 * server-node SDK verifies hex). We compare against hex and, defensively,
 * base64 — using a constant-time comparison for each candidate.
 * @param {string} rawBody  exact bytes received
 * @param {string} header   value of X-VoiceAI-Signature
 * @param {string} secret   hook signing secret
 * @returns {boolean}
 */
export function verifyTelenowSignature(rawBody, header, secret) {
  if (!header || !secret) return false;
  const provided = header.startsWith('sha256=') ? header.slice('sha256='.length) : header;
  const mac = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest();
  // Canonical is hex; base64 kept as a belt-and-braces fallback.
  return [mac.toString('hex'), mac.toString('base64')].some((expected) => {
    try {
      const a = Buffer.from(provided);
      const b = Buffer.from(expected);
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    } catch {
      return false;
    }
  });
}

/**
 * Resolve which instance/secret a delivery belongs to and verify it.
 * Strategy: if we can match the call by session_id, use that instance's secret;
 * otherwise brute-force across all stored secrets (small N) so we still verify.
 * @param {string} rawBody @param {string} sigHeader @param {object} payload
 * @returns {{ instanceId: string, call?: object } | null}
 */
function authenticateDelivery(rawBody, sigHeader, payload) {
  // 1) Preferred: locate by the call we placed.
  const call = payload?.session_id ? getCall(payload.session_id) : undefined;
  if (call?.instanceId) {
    const hook = getHook(call.instanceId);
    if (hook?.secret && verifyTelenowSignature(rawBody, sigHeader, hook.secret)) {
      return { instanceId: call.instanceId, call };
    }
  }
  // 2) Fallback: try every stored secret (handles calls not in the map, e.g.
  //    after a restart dropped the in-memory map). N = installed instances.
  for (const { instanceId } of listInstances()) {
    const hook = getHook(instanceId);
    if (hook?.secret && verifyTelenowSignature(rawBody, sigHeader, hook.secret)) {
      // Defense: never carry a call that belongs to a DIFFERENT tenant than the
      // one whose secret authenticated this delivery, so one tenant's session can
      // never be written under another.
      const ownCall = call?.instanceId === instanceId ? call : undefined;
      return { instanceId, call: ownCall };
    }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// The receiver endpoint
// ─────────────────────────────────────────────────────────────────────────────
// Mounted at WEBHOOK_PATH in server.js, so the inner route is '/'. server.js also
// applies express.text({ type: '*/*' }) for this path so req.body is the raw
// string we must HMAC. Always ACK 2xx once authenticated so Telenow doesn't
// retry; do the Wix write-back asynchronously.

telenowWebhookRouter.post('/', async (req, res) => {
  const rawBody = typeof req.body === 'string' ? req.body : req.body?.toString('utf8') ?? '';
  const sig = req.get('X-VoiceAI-Signature');
  const eventHeader = req.get('X-VoiceAI-Event');

  let payload;
  try {
    payload = JSON.parse(rawBody || '{}');
  } catch {
    res.status(400).send('invalid JSON');
    return;
  }

  const auth = authenticateDelivery(rawBody, sig, payload);
  if (!auth) {
    console.warn(`[telenow] signature verification failed (event=${eventHeader})`);
    res.status(401).send('invalid signature');
    return;
  }

  // ACK immediately; process write-back in the background.
  res.status(200).json({ ok: true });

  handleResult(auth.instanceId, auth.call, payload).catch((err) =>
    console.error(`[telenow] write-back failed for ${auth.instanceId}:`, err.message),
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// Outcome → Wix write-back
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Apply the call outcome. The LEAD branch resolves BEFORE the order path, since
 * lead callbacks never have an order to write to.
 * @param {string} instanceId
 * @param {object|undefined} call  the persisted callMap entry
 * @param {object} payload         the Telenow webhook body
 */
async function handleResult(instanceId, call, payload) {
  const eventType = payload.event_type || '';
  const sessionId = payload.session_id;

  // ── Lead callback: write back to the lead row, not an order (resolves first) ──
  let leadId = call?.leadId;
  if (!leadId) {
    const id = parseIdentifier(payload.identifier);
    if (id?.type === 'lead') leadId = id.value;
  }
  if (leadId) {
    updateLead(instanceId, leadId, {
      status: 'completed',
      disposition: readDisposition(payload),
      summary: payload.analysis?.summary || '',
      duration: payload.duration ?? null,
      sessionId: payload.session_id || null,
    });
    // Best-effort: also note the outcome on the underlying contact if we know it.
    if (call?.contactId) {
      try {
        await addContactNote(
          instanceId,
          call.contactId,
          `Telenow lead callback ${payload.status || 'completed'}${
            payload.duration ? ` (${payload.duration}s)` : ''
          }.${payload.analysis?.summary ? ' ' + payload.analysis.summary : ''}`,
        );
      } catch (err) {
        console.error(`[telenow] contact note failed (lead) for ${instanceId}:`, err.message);
      }
    }
    console.log(`[telenow] wrote back lead=${leadId} instance=${instanceId}`);
    cleanupIfFinal(eventType, sessionId);
    return;
  }

  // ── Order path ───────────────────────────────────────────────────────────────
  let orderId = call?.orderId;
  const automation = call?.automation;
  const contactId = call?.contactId || null;
  if (!orderId) {
    const id = parseIdentifier(payload.identifier);
    if (id?.type === 'order') orderId = id.value;
  }

  // No order to write back to (e.g. an abandoned-cart call) — log + clean up.
  if (!orderId) {
    console.log(
      `[telenow] result for session=${sessionId} automation=${automation || '?'} ` +
        `has no order to write back (likely a cart/contact call) — logged only`,
    );
    cleanupIfFinal(eventType, sessionId);
    return;
  }

  const disposition = readDisposition(payload);
  const summary = payload.analysis?.summary || '';
  const durationLine = payload.duration ? ` (${payload.duration}s)` : '';

  // ── COD-specific labelling ────────────────────────────────────────────────────
  if (automation === 'codConfirmation') {
    let label;
    let note;
    if (disposition === 'confirmed') {
      label = 'telenow-cod-confirmed';
      note = `Telenow: COD CONFIRMED by customer${durationLine}.${summary ? ' ' + summary : ''}`;
    } else if (disposition === 'cancelled') {
      label = 'telenow-cod-cancelled';
      note = `Telenow: COD CANCELLED/refused by customer${durationLine}.${summary ? ' ' + summary : ''}`;
      // TODO (optional): auto-cancel the order via the eCommerce Orders API.
      // We deliberately DO NOT auto-cancel — the merchant reviews the label first.
    } else {
      label = 'telenow-cod-no-response';
      note = `Telenow: COD call completed, no clear confirmation${durationLine}.${summary ? ' ' + summary : ''}`;
    }
    // Order activity (timeline) is always written; the contact label is best-effort.
    await addOrderActivity(instanceId, orderId, note);
    if (contactId) {
      try {
        await addContactLabels(instanceId, contactId, label);
      } catch (err) {
        console.error(`[telenow] contact label failed for ${instanceId}:`, err.message);
      }
    }
  } else {
    // ── Generic outcome activity for non-COD order automations ─────────────────
    const labelTxt = automation ? `[${automation}] ` : '';
    await addOrderActivity(
      instanceId,
      orderId,
      `Telenow ${labelTxt}call ${payload.status || 'completed'}${durationLine}.${
        summary ? ' ' + summary : ''
      }`,
    );
  }

  console.log(
    `[telenow] wrote back order=${orderId} automation=${automation || '?'} disposition=${disposition}`,
  );

  cleanupIfFinal(eventType, sessionId);
}

/** Drop the session→entity mapping once we've seen a terminal event. */
function cleanupIfFinal(eventType, sessionId) {
  // call.analyzed is the richest/last event; clean up after it. If only
  // call.ended arrives (no analysis configured), the entry is GC'd later.
  if (eventType === 'call.analyzed' && sessionId) deleteCall(sessionId);
}

/**
 * Map Telenow's analysis to a COD decision. Telenow's `analysis` may carry a
 * disposition/summary; we look at a few likely fields and keyword-match the
 * summary as a fallback.
 * @param {object} payload
 * @returns {'confirmed'|'cancelled'|'unknown'}
 */
function readDisposition(payload) {
  const a = payload.analysis || {};
  const raw = String(a.disposition || a.outcome || a.result || a.label || '').toLowerCase();

  if (/(confirm|accept|yes|approved|will take|keep)/.test(raw)) return 'confirmed';
  if (/(cancel|refus|reject|decline|no longer|don'?t want|return)/.test(raw)) return 'cancelled';

  // Fallback: scan the summary/transcript text.
  const summary = String(a.summary || payload.transcript || '').toLowerCase();
  if (summary) {
    if (/(confirmed the order|wants to keep|will accept|happy to pay)/.test(summary)) {
      return 'confirmed';
    }
    if (/(cancel|does not want|refused|won'?t accept|return it)/.test(summary)) {
      return 'cancelled';
    }
  }
  return 'unknown';
}

/** Parse identifiers like "order:12345" / "lead:42" / "cart:abc". */
function parseIdentifier(identifier) {
  if (!identifier || typeof identifier !== 'string') return null;
  const idx = identifier.indexOf(':');
  if (idx < 1) return null;
  const type = identifier.slice(0, idx);
  const value = identifier.slice(idx + 1);
  if (!type || !value) return null;
  return { type, value };
}
