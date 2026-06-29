// ─────────────────────────────────────────────────────────────────────────────
// webhooks/wix.js — Wix webhook receiver (JWT-verified) + dispatch.
//
// Wix delivers webhooks as a SIGNED JWT in the raw request body, signed with the
// app's RSA key pair (RS256). The PUBLIC key is configured per app in the Wix
// Dev Center (Webhooks page / View ID & Keys) and pasted into WIX_PUBLIC_KEY.
//
// Decoding (per Wix's "without the SDK" guide):
//   const rawPayload = jwt.verify(body, WIX_PUBLIC_KEY, { algorithms:['RS256'] });
//   const event      = JSON.parse(rawPayload.data);   // { eventType, instanceId, data }
//   const eventData  = JSON.parse(event.data);        // the entity event
//
// `event.eventType` is a dotted slug, e.g.:
//   wix.ecom.v1.order_created
//   wix.ecom.v1.order_approved        (online payment received / COD auto-approved)
//   wix.ecom.v1.fulfillments_updated  (shipment created/updated → tracking)
//   wix.contacts.v4.contact_created   (lead)
//   wix.ecom.v1.checkout_abandoned    (abandoned cart — if subscribed)
// and the entity lives at eventData.createdEvent.entity / updatedEvent.entity /
// actionEvent.body depending on the event. We extract defensively.
//
// SUBSCRIBE to these events in the Wix Dev Center → your app → Webhooks, pointing
// the callback URL at HOST/webhooks/wix.
//
// IMPORTANT: this route receives the RAW body (string). server.js mounts
// express.text({ type:'*/*' }) for this path so jwt.verify gets the exact JWT.
// ─────────────────────────────────────────────────────────────────────────────

import express from 'express';
import jwt from 'jsonwebtoken';

import { deleteInstance } from '../store.js';
import { removeTelenowHook } from './telenow.js';

import { handleOrderConfirmation } from '../automations/orderConfirmation.js';
import { handleCodConfirmation } from '../automations/codConfirmation.js';
import { handleOrderUpdate } from '../automations/orderUpdates.js';
import { handleLeadCallback } from '../automations/leadCallback.js';
import { handleAbandonedCart } from '../automations/abandonedCart.js';

export const wixWebhookRouter = express.Router();

const WEBHOOK_PATH = '/webhooks/wix';

/**
 * The Wix webhook public key (PEM). The dev pastes it from the Wix Dev Center.
 * Because PEM is multi-line, we accept it with literal "\n" escapes in .env and
 * un-escape them here. If it is missing, the app still boots (a loud warning is
 * logged) but webhook verification is DISABLED and inbound webhooks are rejected
 * with 503 — so OAuth/install can be finished before the key is pasted.
 */
const WIX_PUBLIC_KEY = (process.env.WIX_PUBLIC_KEY || '').includes('BEGIN')
  ? process.env.WIX_PUBLIC_KEY.replace(/\\n/g, '\n')
  : '';

if (!WIX_PUBLIC_KEY) {
  console.warn(
    '[wix] WIX_PUBLIC_KEY is not set — Wix webhook verification is DISABLED. ' +
      'Paste your app PUBLIC key (Wix Dev Center → Webhooks) into WIX_PUBLIC_KEY ' +
      'to receive store events. Inbound webhooks will be rejected with 503 until set.',
  );
}

/** Topics we ask the merchant to subscribe to in the Dev Center (documented). */
export const WEBHOOK_TOPICS = [
  'wix.ecom.v1.order_created',
  'wix.ecom.v1.order_approved',
  'wix.ecom.v1.fulfillments_updated',
  'wix.contacts.v4.contact_created',
  'wix.ecom.v1.checkout_abandoned', // optional / plan-dependent
  // App lifecycle:
  'wix.app_market.v1.app_removed',
];

/**
 * Safely run an automation handler in the background. We log errors but never let
 * a handler failure turn into a non-200 to Wix (Wix retries non-200 aggressively;
 * our work is async/best-effort, so we ACK fast and self-heal).
 */
function runHandler(name, fn) {
  Promise.resolve()
    .then(fn)
    .then((res) => {
      if (res && res.placed === false && res.reason) {
        console.log(`[webhook:${name}] skipped: ${res.reason}`);
      }
    })
    .catch((err) => console.error(`[webhook:${name}] error:`, err.message));
}

// ─────────────────────────────────────────────────────────────────────────────
// The receiver endpoint
// ─────────────────────────────────────────────────────────────────────────────
// Mounted at WEBHOOK_PATH in server.js, so the inner route is '/'. We verify the
// JWT (RS256, app public key), decode the nested event, then dispatch. We ACK 200
// fast and process automations in the background.

wixWebhookRouter.post('/', (req, res) => {
  if (!WIX_PUBLIC_KEY) {
    // No key configured → can't verify. Reject (don't process unverified events).
    res.status(503).send('webhook verification not configured');
    return;
  }

  const rawBody = typeof req.body === 'string' ? req.body : req.body?.toString('utf8') ?? '';

  let event;
  let eventData;
  try {
    // 1) Verify the JWT signature with the app PUBLIC key (RS256).
    const rawPayload = jwt.verify(rawBody, WIX_PUBLIC_KEY, { algorithms: ['RS256'] });
    // 2) The signed payload carries a stringified `data` with the event envelope.
    event = typeof rawPayload.data === 'string' ? JSON.parse(rawPayload.data) : rawPayload.data;
    // 3) The envelope's `data` is itself a stringified entity event.
    eventData =
      typeof event?.data === 'string' ? JSON.parse(event.data) : event?.data ?? {};
  } catch (err) {
    console.warn('[wix] webhook verification/parse failed:', err.message);
    res.status(401).send('invalid webhook');
    return;
  }

  const eventType = String(event?.eventType || '');
  const instanceId = event?.instanceId;
  if (!instanceId) {
    // Can't attribute the event to an instance → ACK so Wix stops retrying.
    console.warn(`[wix] webhook ${eventType} missing instanceId — ignoring`);
    res.status(200).send();
    return;
  }

  // ACK immediately; dispatch in the background.
  res.status(200).send();

  dispatch(eventType, instanceId, eventData);
});

/**
 * Route a verified, decoded event to the right automation. We match on the
 * eventType slug with substrings so minor version bumps (v1→v2) keep working.
 * @param {string} eventType  e.g. "wix.ecom.v1.order_created"
 * @param {string} instanceId
 * @param {object} eventData  parsed entity event (createdEvent/updatedEvent/...)
 */
function dispatch(eventType, instanceId, eventData) {
  // ── App lifecycle: removed/uninstalled → purge everything (incl. leads PII) ──
  if (eventType.includes('app_removed') || eventType.includes('app_uninstalled')) {
    console.log(`[wix] app removed for instance=${instanceId} — cleaning up`);
    runHandler('app_removed→telenow-cleanup', () => removeTelenowHook(instanceId));
    deleteInstance(instanceId);
    return;
  }

  // ── eCommerce orders ─────────────────────────────────────────────────────────
  if (eventType.includes('order_created') || eventType.includes('order_approved')) {
    const order = extractEntity(eventData, 'order');
    if (!order) {
      console.warn(`[wix] ${eventType} had no order entity`);
      return;
    }
    // Two independent automations key off a new order; each is individually gated
    // by its own enabled flag in settings, so both can run or neither.
    runHandler('order→cod', () => handleCodConfirmation(instanceId, order));
    runHandler('order→confirm', () => handleOrderConfirmation(instanceId, order));
    return;
  }

  // ── Fulfillment / delivery updates ────────────────────────────────────────────
  if (eventType.includes('fulfillment')) {
    // The fulfillment event carries an orderId + the fulfillment(s); orderUpdates
    // handles either an order-with-fulfillments or a fulfillment-with-orderId.
    const payload = extractEntity(eventData, 'fulfillment') || eventData;
    runHandler('order→fulfilled', () => handleOrderUpdate(instanceId, payload));
    return;
  }

  // ── CRM contact created → lead callback ──────────────────────────────────────
  if (eventType.includes('contact_created')) {
    const contact = extractEntity(eventData, 'contact');
    if (!contact) {
      console.warn(`[wix] ${eventType} had no contact entity`);
      return;
    }
    runHandler('contact→lead', () => handleLeadCallback(instanceId, contact));
    return;
  }

  // ── Abandoned cart / checkout ────────────────────────────────────────────────
  if (eventType.includes('checkout_abandoned') || eventType.includes('cart_abandoned')) {
    const cart = extractEntity(eventData, 'checkout') || eventData;
    runHandler('cart→abandoned', () => handleAbandonedCart(instanceId, cart));
    return;
  }

  console.log(`[wix] unhandled event type: ${eventType}`);
}

/**
 * Pull the affected entity out of a Wix event-data object, which can wrap it as
 * createdEvent.entity / updatedEvent.entity / actionEvent.body[.<name>] / entity.
 * @param {object} eventData
 * @param {string} [name]  optional sub-key inside actionEvent.body (e.g. "order")
 * @returns {object|undefined}
 */
function extractEntity(eventData, name) {
  if (!eventData || typeof eventData !== 'object') return undefined;
  return (
    eventData.createdEvent?.entity ||
    eventData.updatedEvent?.entity ||
    (name && eventData.actionEvent?.body?.[name]) ||
    eventData.actionEvent?.body ||
    eventData.entity ||
    (name && eventData[name]) ||
    undefined
  );
}

/** Exposed so docs/other modules can reference the absolute callback URL. */
export const WIX_WEBHOOK_PATH = WEBHOOK_PATH;
