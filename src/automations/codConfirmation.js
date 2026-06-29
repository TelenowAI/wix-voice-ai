// ─────────────────────────────────────────────────────────────────────────────
// automations/codConfirmation.js — COD confirmation / RTO reduction.
//
// Trigger: Wix eCommerce "Order Created" webhook.
// If the order is Cash-on-Delivery / pay-offline (and therefore at risk of
// return-to-origin), call the customer to confirm BEFORE fulfillment.
//
// The *result* of the call comes back on the Telenow webhook and is handled in
// src/webhooks/telenow.js, which labels the contact + adds an order activity:
//   confirmed  → "telenow-cod-confirmed"
//   cancelled  → "telenow-cod-cancelled"   (does NOT auto-cancel the order)
// ─────────────────────────────────────────────────────────────────────────────

import { getAutomation } from '../settings.js';
import { placeCall, formatMoney, summarizeLineItems, firstName } from './_base.js';

/**
 * Heuristic COD / pay-offline detection for a Wix order.
 *
 * Wix expresses "pay on delivery / manual / offline" in a few ways:
 *   - order.paymentStatus is NOT_PAID / PENDING (COD orders are unpaid at create)
 *   - the payment method / provider is an offline/manual one. Depending on the
 *     order shape this can appear as:
 *       order.billingInfo.paymentMethod
 *       order.paymentMethod
 *       order.appliedDiscounts / order.priceSummary (no help) — so we also let
 *       merchants add extra matcher substrings via filters.codMethodsExtra.
 *
 * @param {object} order
 * @param {string[]} [extraMethods]  extra method substrings to treat as COD
 * @returns {boolean}
 */
export function isCodOrder(order, extraMethods = []) {
  if (!order) return false;

  const needles = ['cash on delivery', 'cod', 'cash_on_delivery', 'offline', 'manual', 'inperson', 'pay on delivery']
    .concat(extraMethods)
    .map((s) => String(s).toLowerCase())
    .filter(Boolean);

  const haystacks = [
    order.billingInfo?.paymentMethod,
    order.paymentMethod,
    order.paymentProvider,
    // Some payloads carry an array of payment method names.
    ...(Array.isArray(order.paymentMethodNames) ? order.paymentMethodNames : []),
  ]
    .filter(Boolean)
    .map((s) => String(s).toLowerCase());

  const methodMatch = haystacks.some((h) => needles.some((n) => h.includes(n)));

  // COD orders are typically unpaid at creation. NOT_PAID/PENDING with an offline
  // or manual method is the strongest combined signal.
  const status = String(order.paymentStatus || '').toUpperCase();
  const unpaid = status === 'NOT_PAID' || status === 'PENDING' || status === 'PARTIALLY_PAID';

  return methodMatch || (unpaid && haystacks.some((h) => /(manual|offline|cod|cash|delivery)/.test(h)));
}

/**
 * Handle an Order Created webhook for COD confirmation.
 * @param {string} instanceId
 * @param {object} order  Wix eCommerce order payload.
 */
export async function handleCodConfirmation(instanceId, order) {
  const cfg = getAutomation(instanceId, 'codConfirmation');
  const extraMethods = cfg?.filters?.codMethodsExtra || [];

  if (!isCodOrder(order, extraMethods)) {
    return { placed: false, reason: 'not a COD/offline order' };
  }

  // Optional minimum-order-value filter (skip tiny COD orders if configured).
  const minValue = Number(cfg?.filters?.minOrderValue) || 0;
  const total = Number(order.priceSummary?.total?.amount ?? order.totals?.total ?? 0);
  if (minValue > 0 && total < minValue) {
    return { placed: false, reason: `below minOrderValue ${minValue}` };
  }

  const currency = order.currency || order.priceSummary?.total?.currency || '';
  const variables = {
    customer_name: firstName(order),
    order_number: String(order.number || order.id),
    order_items: summarizeLineItems(order.lineItems),
    order_total: formatMoney(order.priceSummary?.total?.amount ?? order.totals?.total, currency),
    currency,
    payment_method: 'Cash on Delivery',
    shipping_city: order.recipientInfo?.contactDetails?.address?.city || order.billingInfo?.address?.city || '',
    store_name: 'your store',
  };

  return placeCall({
    instanceId,
    automation: 'codConfirmation',
    entity: order,
    variables,
    // Dedupe + write-back key off the STABLE Wix order id.
    identifier: `order:${order.id}`,
    mapExtra: { orderId: order.id, orderNumber: order.number, contactId: order.buyerInfo?.contactId || null },
  });
}
