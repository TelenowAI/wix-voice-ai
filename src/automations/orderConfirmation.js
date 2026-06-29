// ─────────────────────────────────────────────────────────────────────────────
// automations/orderConfirmation.js — plain order confirmation call.
//
// Trigger: Wix eCommerce "Order Created" (and optionally "Order Paid").
// A thank-you / confirm-details call placed for every new order (separate from
// the COD confirmation automation — enable only one for Order Created if you
// don't want two calls; both are independently toggleable in settings).
//
// The *result* comes back on the Telenow webhook (src/webhooks/telenow.js) and
// is written back as an order activity + contact note.
// ─────────────────────────────────────────────────────────────────────────────

import { placeCall, formatMoney, summarizeLineItems, firstName } from './_base.js';

/**
 * Handle an Order Created (or Order Paid) webhook with a confirmation call.
 * @param {string} instanceId @param {object} order  Wix eCommerce order payload.
 */
export async function handleOrderConfirmation(instanceId, order) {
  const currency = order.currency || order.priceSummary?.total?.currency || '';
  const variables = {
    customer_name: firstName(order),
    order_number: String(order.number || order.id),
    order_items: summarizeLineItems(order.lineItems),
    order_total: formatMoney(order.priceSummary?.total?.amount ?? order.totals?.total, currency),
    currency,
    payment_status: String(order.paymentStatus || ''),
    store_name: 'your store',
  };

  return placeCall({
    instanceId,
    automation: 'orderConfirmation',
    entity: order,
    variables,
    identifier: `order:${order.id}`,
    mapExtra: {
      orderId: order.id,
      orderNumber: order.number,
      contactId: order.buyerInfo?.contactId || null,
    },
  });
}
