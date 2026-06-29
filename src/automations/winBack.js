// ─────────────────────────────────────────────────────────────────────────────
// automations/winBack.js — win-back / re-engagement (scheduled, best-effort).
//
// A periodic job finds customers whose most recent order is older than
// `settings.winBackDays` and calls them with an optional win-back discount.
//
// Scheduling: src/server.js starts this on an interval (a setInterval stub).
// TODO(production): swap for a DURABLE scheduler (node-cron + leader lock, BullMQ,
// SQS) so it survives restarts and doesn't double-run across instances.
//
// SOURCE OF "lapsed customers": Wix doesn't expose a "last order older than N
// days" query directly, so we page the eCommerce Orders search sorted by created
// date, keep the FIRST (most recent) order we see per buyer, and select buyers
// whose most-recent order predates the cutoff. For large stores, maintain your
// own last_order_at index from the Order Created webhook instead of scanning.
// ─────────────────────────────────────────────────────────────────────────────

import { getInstance, listInstances, getCall, mapCall } from '../store.js';
import { getSettings, getAutomation } from '../settings.js';
import { getAccessToken } from '../wix.js';
import { placeCall, formatMoney } from './_base.js';

/** Run a win-back sweep across all installed instances. Called by the scheduler. */
export async function runWinBackSweep() {
  for (const { instanceId } of listInstances()) {
    try {
      const cfg = getAutomation(instanceId, 'winBack');
      if (!cfg?.enabled || !cfg.agentId) continue;
      await sweepInstance(instanceId);
    } catch (err) {
      console.error(`[winBack] sweep failed for ${instanceId}:`, err.message);
    }
  }
}

/** Sweep a single instance for lapsed customers and place win-back calls. */
async function sweepInstance(instanceId) {
  const settings = getSettings(instanceId);
  const days = Number(settings.winBackDays) || 60;
  const cfg = settings.automations.winBack;

  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const customers = await lapsedCustomers(instanceId, cutoff);

  for (const c of customers) {
    // Dedupe: don't win-back the same customer more than once per `days` window.
    // We reuse the callMap as a marker keyed by a stable per-customer key.
    const dedupeKey = `winback:${instanceId}:${c.id}`;
    const prev = getCall(dedupeKey);
    if (prev && new Date(prev.createdAt).getTime() > Date.now() - days * 24 * 60 * 60 * 1000) {
      continue;
    }

    const variables = {
      customer_name: c.firstName || 'there',
      days_since_last_order: String(daysSince(c.lastOrderAt)),
      store_name: 'your store',
      discount_code: cfg?.filters?.discountCode || '',
      last_order_total: formatMoney(c.lastOrderTotal, c.currency),
    };

    const res = await placeCall({
      instanceId,
      automation: 'winBack',
      entity: c, // extractPhone() reads c.phone
      variables,
      // Stable per-customer id keeps the dedupe + write-back consistent. Use a
      // non-lead "customer:" form (matching shopify/bigcommerce): win-back never
      // creates a lead row, so a "lead:" identifier would make the result webhook
      // enter the lead branch, no-op updateLead, log a false write-back, and drop
      // the order outcome. "customer:" falls through to the log-only path.
      identifier: `customer:${c.contactId || c.id}`,
      phoneOverride: c.phone || undefined,
      mapExtra: { contactId: c.contactId || null },
    });

    // Mark as attempted (even if scheduled/skipped for quiet hours) to avoid
    // hammering the same customer every tick.
    if (res.placed || res.reason === 'within quiet hours') {
      mapCall(dedupeKey, { instanceId, automation: 'winBack', contactId: c.contactId || null });
    }
  }
}

/**
 * Fetch customers whose most recent order predates `cutoff`. Best-effort via the
 * eCommerce Orders search, sorted newest-first; we keep the first (most recent)
 * order per buyer and select those older than the cutoff.
 *
 * @param {string} instanceId @param {Date} cutoff
 * @returns {Promise<Array<{ id, contactId, firstName, phone, lastOrderAt, lastOrderTotal, currency }>>}
 */
async function lapsedCustomers(instanceId, cutoff) {
  const inst = getInstance(instanceId);
  if (!inst?.refreshToken) return [];

  let accessToken;
  try {
    accessToken = await getAccessToken(inst.refreshToken);
  } catch (err) {
    console.error(`[winBack] token mint failed for ${instanceId}:`, err.message);
    return [];
  }

  let data;
  try {
    // Single page is plenty for a demo; production should follow cursor paging.
    const res = await fetch('https://www.wixapis.com/ecom/v1/orders/search', {
      method: 'POST',
      headers: {
        Authorization: accessToken, // RAW token (no Bearer)
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        search: {
          cursorPaging: { limit: 100 },
          sort: [{ fieldName: 'createdDate', order: 'DESC' }],
        },
      }),
    });
    if (!res.ok) return [];
    data = await res.json();
  } catch (err) {
    console.error(`[winBack] orders search failed for ${instanceId}:`, err.message);
    return [];
  }

  const out = [];
  const seen = new Set(); // first time we see a buyer = their most recent order
  for (const o of data?.orders || []) {
    const buyerKey =
      o.buyerInfo?.contactId || o.billingInfo?.contactDetails?.phone || o.buyerInfo?.email || o.id;
    if (seen.has(buyerKey)) continue; // an earlier (newer) order already counted
    seen.add(buyerKey);

    const createdDate = o.createdDate || o._createdDate;
    if (createdDate && new Date(createdDate) > cutoff) continue; // ordered recently → skip

    out.push({
      id: o.id,
      contactId: o.buyerInfo?.contactId || null,
      firstName: o.billingInfo?.contactDetails?.firstName || o.recipientInfo?.contactDetails?.firstName || '',
      phone:
        o.billingInfo?.contactDetails?.phone ||
        o.recipientInfo?.contactDetails?.phone ||
        o.buyerInfo?.phone ||
        '',
      lastOrderAt: createdDate || null,
      lastOrderTotal: o.priceSummary?.total?.amount ?? null,
      currency: o.currency || o.priceSummary?.total?.currency || null,
    });
  }
  return out;
}

function daysSince(iso) {
  if (!iso) return '';
  return Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / (24 * 60 * 60 * 1000)));
}
