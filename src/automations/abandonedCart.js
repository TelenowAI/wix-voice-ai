// ─────────────────────────────────────────────────────────────────────────────
// automations/abandonedCart.js — Abandoned cart recovery (best-effort / stub).
//
// Trigger: Wix eCommerce "Abandoned Checkout / Cart" webhook.
// After a configurable delay, if the cart has NOT turned into an order, call the
// shopper to recover it. We pass cart context + a recovery URL so the agent can
// read it out / SMS it.
//
// STATUS: Wix DOES expose an Abandoned Checkouts API + (in some plans) a webhook,
// but the payload shape and availability vary by site plan, so this is wired
// best-effort and gated behind the `abandonedCart` automation toggle. If your
// site does not deliver an abandoned-cart event, leave this automation disabled.
// The handler below works if a payload with a recovery URL + line items arrives.
// TODO(production): confirm the abandoned-checkout webhook is enabled in the Wix
// Dev Center for the app, and verify the field names against the delivered body.
// ─────────────────────────────────────────────────────────────────────────────

import { getAutomation } from '../settings.js';
import { placeCall, formatMoney, summarizeLineItems, firstName } from './_base.js';

/**
 * Handle an abandoned-checkout/cart webhook.
 * @param {string} instanceId
 * @param {object} cart  Wix abandoned-checkout/cart payload.
 */
export async function handleAbandonedCart(instanceId, cart) {
  cart = cart || {};

  // Already converted → nothing to recover.
  if (cart.completed || cart.status === 'COMPLETED' || cart.orderId) {
    return { placed: false, reason: 'cart already converted' };
  }

  // A recovery URL is what lets the shopper jump back to the cart.
  const recoveryUrl = cart.checkoutUrl || cart.abandonedCheckoutUrl || cart.cartUrl || '';
  if (!recoveryUrl) {
    return { placed: false, reason: 'no recovery URL on abandoned-cart payload' };
  }

  const currency = cart.currency || cart.priceSummary?.total?.currency || '';
  const variables = {
    customer_name: firstName(cart),
    cart_items: summarizeLineItems(cart.lineItems),
    cart_total: formatMoney(cart.priceSummary?.total?.amount ?? cart.totals?.total, currency),
    currency,
    recovery_url: recoveryUrl,
    store_name: 'your store',
    discount_code: getAutomation(instanceId, 'abandonedCart')?.filters?.discountCode || '',
  };

  // Stable id: prefer the cart/checkout id so dedupe keys off a real entity.
  const cartId = cart.id || cart.checkoutId || cart.cartId;
  if (!cartId) {
    return { placed: false, reason: 'no stable cart id to dedupe on' };
  }

  return placeCall({
    instanceId,
    automation: 'abandonedCart',
    entity: cart,
    variables,
    identifier: `cart:${cartId}`,
    mapExtra: {
      cartId,
      contactId: cart.buyerInfo?.contactId || null,
      // Re-check conversion right before a delayed call fires.
      shouldStillCall: () => notYetConverted(cart),
    },
  });
}

/**
 * Cheap "did this cart convert yet?" check run just before a delayed call.
 * Primary signal: the payload's own completed/orderId flags. For stronger
 * guarantees, cross-check the eCommerce Orders API for an order created from this
 * checkout — TODO once the abandoned-checkout shape is confirmed.
 */
async function notYetConverted(cart) {
  if (cart?.completed || cart?.status === 'COMPLETED' || cart?.orderId) return false;
  return true;
}
