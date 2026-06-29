// ─────────────────────────────────────────────────────────────────────────────
// automations/orderUpdates.js — fulfillment / delivery update calls.
//
// Triggers:
//   - Wix eCommerce "Order Fulfilled" / "Fulfillment Created or Updated" →
//     "orderUpdates" call that reads out the tracking number / URL.
//   - delivered / failed-delivery → STUBS (Wix's fulfillment lifecycle does not
//     emit a first-class "delivered" event; wire these to your carrier/3PL or a
//     fulfillment-status poller — see TODOs).
//
// The fulfillment webhook payload may be either:
//   - an order with `fulfillments[]`, OR
//   - a fulfillment object with `trackingInfo` + an `orderId`.
// We handle both shapes when reading tracking details.
// ─────────────────────────────────────────────────────────────────────────────

import { placeCall, firstName } from './_base.js';

/**
 * Handle a fulfillment webhook → shipped/out-for-delivery notification.
 * @param {string} instanceId
 * @param {object} payload  Either a Wix order (with fulfillments) or a fulfillment.
 * @param {object} [order]  Optional already-fetched order for buyer/phone context.
 */
export async function handleOrderUpdate(instanceId, payload, order) {
  // Resolve a fulfillment + an order id from either shape.
  const fulfillment = pickFulfillment(payload);
  const orderId =
    order?.id ||
    payload?.orderId ||
    payload?.order?.id ||
    payload?.id; // when payload IS the order

  if (!orderId) {
    return { placed: false, reason: 'no order id on fulfillment payload' };
  }

  const tracking = fulfillment?.trackingInfo || {};
  const trackingNumber = tracking.trackingNumber || '';
  const trackingUrl = tracking.trackingLink || tracking.trackingUrl || '';
  const carrier = tracking.shippingProvider || tracking.carrier || '';

  // Prefer a fetched order for name/phone; fall back to whatever is on payload.
  const entity = order || payload?.order || payload;

  const variables = {
    customer_name: firstName(entity),
    order_number: String(order?.number || payload?.order?.number || orderId),
    tracking_number: trackingNumber,
    tracking_url: trackingUrl,
    carrier,
    store_name: 'your store',
  };

  return placeCall({
    instanceId,
    automation: 'orderUpdates',
    entity,
    variables,
    identifier: `order:${orderId}`,
    mapExtra: {
      orderId,
      contactId: entity?.buyerInfo?.contactId || null,
    },
  });
}

/** Pull a fulfillment off whatever shape the webhook delivered. */
function pickFulfillment(payload) {
  if (!payload) return null;
  // Shape A: payload is itself a fulfillment object (has trackingInfo or a
  // fulfillment status + a parent orderId).
  if (payload.trackingInfo || (payload.status && payload.orderId)) {
    return payload;
  }
  // Shape B: payload (or payload.order) is an order with fulfillments[].
  const fs = payload.fulfillments || payload.order?.fulfillments;
  if (Array.isArray(fs) && fs.length) {
    return [...fs].sort(
      (a, b) => new Date(b.dateCreated || b._createdDate || 0) - new Date(a.dateCreated || a._createdDate || 0),
    )[0];
  }
  return null;
}

// ── Delivery state stubs ──────────────────────────────────────────────────────

/**
 * STUB: delivered confirmation / review nudge trigger.
 * TODO: Wix has no first-class "delivered" webhook. Options to wire this:
 *   1) Poll the order/fulfillment status for DELIVERED on shipped orders.
 *   2) Receive a carrier/3PL webhook (Shippo, AfterShip, Delhivery, Shiprocket…)
 *      and map it to the order, then call placeCall(...) with a "delivered"
 *      automation key.
 * @param {string} instanceId @param {object} order
 */
export async function handleOrderDelivered(instanceId, order) {
  // TODO: build delivered variables + placeCall with a "delivered" automation key.
  return { placed: false, reason: 'delivered handler is a stub (wire a carrier webhook)' };
}

/**
 * STUB: failed-delivery / RTO-in-progress recovery call.
 * TODO: Same wiring as delivered — trigger off a carrier "exception"/"failed"
 * event and call the customer to re-attempt / re-confirm the address.
 * @param {string} instanceId @param {object} order
 */
export async function handleFailedDelivery(instanceId, order) {
  // TODO: build failed-delivery variables + placeCall.
  return { placed: false, reason: 'failed-delivery handler is a stub (wire a carrier webhook)' };
}
