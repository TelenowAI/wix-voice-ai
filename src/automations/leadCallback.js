// ─────────────────────────────────────────────────────────────────────────────
// automations/leadCallback.js — Lead callback (speed-to-lead).
//
// Trigger: Wix CRM "Contact Created" webhook.
// A newly-created Wix contact — site signup, a Wix lead/contact form, a contact
// box — IS the lead signal. The moment one appears we:
//   1) store the lead row (so it shows in the dashboard even if we don't call),
//   2) place an instant Telenow AI callback (delay defaults to 0 — speed-to-lead),
//   3) patch the row with the placement result.
//
// The *result* of the call comes back on the Telenow webhook and is handled in
// src/webhooks/telenow.js, which resolves the lead via the callMap entry's leadId
// (or by parsing the "lead:<id>" identifier) BEFORE the order write-back path.
// ─────────────────────────────────────────────────────────────────────────────

import { placeCall } from './_base.js';
import { insertLead, updateLead, markAttempt, clearAttempt } from '../store.js';
import { toE164 } from '../util/phone.js';

/** Default country used for E.164 normalization when a number has no country code. */
const DEFAULT_COUNTRY = process.env.DEFAULT_PHONE_COUNTRY || 'IN';

/**
 * Handle a Contact Created webhook: capture the lead and call them back.
 * @param {string} instanceId
 * @param {object} contact  Wix CRM contact payload.
 * @returns {Promise<{ placed: boolean, reason?: string, leadId: number }>}
 */
export async function handleLeadCallback(instanceId, contact) {
  contact = contact || {};
  const info = contact.info || contact.primaryInfo || {};

  // Wix contact phones live under info.phones.items[]; prefer the primary, then
  // any e164/raw value. emails likewise under info.emails.items[].
  const phones = info.phones?.items || [];
  const rawPhone =
    phones.find((p) => p?.primary)?.phone ||
    phones.find((p) => p?.e164Phone)?.e164Phone ||
    phones[0]?.phone ||
    contact.primaryPhone ||
    '';
  const phone = toE164(rawPhone, DEFAULT_COUNTRY);

  const emails = info.emails?.items || [];
  const email =
    emails.find((e) => e?.primary)?.email || emails[0]?.email || contact.primaryEmail || '';

  const name = [info.name?.first, info.name?.last].filter(Boolean).join(' ');

  // Context strings for the agent. All values are strings (Telenow variables).
  const labelKeys = Array.isArray(contact.info?.labelKeys?.items)
    ? contact.info.labelKeys.items
    : Array.isArray(contact.labelKeys)
      ? contact.labelKeys
      : [];
  const variables = {
    customer_name: name || 'there',
    email,
    source: 'wix_contact',
    store_name: 'your store',
    labels: labelKeys.join(', '),
  };

  // Wix redelivers Contact Created on timeout/retry. Each delivery would otherwise
  // mint a fresh leadId, so placeCall's per-identifier dedupe (which keys off the
  // local leadId) can't catch it → a duplicate lead row AND a duplicate callback.
  // Dedupe on the STABLE Wix contact id here, BEFORE we store or call.
  const contactId = contact.id != null ? String(contact.id) : '';
  const dedupeKey = contactId ? `leadCallback:${instanceId}:contact:${contactId}` : '';
  if (dedupeKey && !markAttempt(dedupeKey)) {
    return { placed: false, reason: 'duplicate Contact Created — already handled', leadId: 0 };
  }

  // Always store the lead FIRST so it lands in the dashboard regardless of whether
  // the call is placed (no phone, disabled, quiet hours, etc.).
  const leadId = insertLead(instanceId, {
    source: 'wix_contact',
    contactId: contact.id ?? null,
    name,
    email,
    phone: phone || '',
    fields: variables,
    status: 'queued',
  });

  // No usable phone → nothing to call. Record and bail.
  if (!phone) {
    updateLead(instanceId, leadId, { status: 'skipped', disposition: 'no phone' });
    return { placed: false, reason: 'no phone', leadId };
  }

  try {
    // placeCall extracts a phone from `entity` OR uses `phoneOverride`; we already
    // normalized one, so pass it explicitly. mapExtra.leadId is persisted on the
    // callMap entry so the result webhook can find this lead. The identifier uses
    // the local leadId so the webhook can resolve via "lead:<id>" too.
    const result = await placeCall({
      instanceId,
      automation: 'leadCallback',
      entity: contact,
      variables,
      identifier: `lead:${leadId}`,
      mapExtra: { leadId, contactId: contact.id ?? null },
      phoneOverride: phone,
    });

    if (result?.placed) {
      updateLead(instanceId, leadId, { status: 'placed', sessionId: result.sessionId || null });
    } else {
      // Skipped/scheduled/disabled/quiet-hours — keep the reason for the UI.
      updateLead(instanceId, leadId, { status: 'skipped', disposition: result?.reason || 'skipped' });
    }
    return { ...result, leadId };
  } catch (err) {
    // Telenow placement threw (network/4xx). Release the dedupe mark so a genuine
    // redelivery can retry, and record the failure on the lead.
    if (dedupeKey) clearAttempt(dedupeKey);
    updateLead(instanceId, leadId, { status: 'failed', disposition: err.message });
    throw err;
  }
}
