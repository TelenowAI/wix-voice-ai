// ─────────────────────────────────────────────────────────────────────────────
// test/roundtrip.mjs — local end-to-end round-trip harness for the Wix app.
//
// Proves the FULL integration chain works locally with NO real Wix site, NO real
// Telenow backend, and NO hosting. It drives the plugin's REAL modules:
//
//   Wix Contact Created webhook  (a REAL RS256 JWT, verified by the plugin's own
//                                 jwt.verify against WIX_PUBLIC_KEY)
//        → dispatch → handleLeadCallback → placeCall → TelenowClient.initiateCall
//        → MOCK Telenow records the call + returns a sessionId
//        → MOCK Telenow fires a call.analyzed result webhook (HEX HMAC)
//        → telenow webhook receiver writes back to the LEAD store
//
// Wix webhooks carry the entity inline (the signed JWT's nested, double-encoded
// `data`), so the lead path needs NO Wix REST hydration — the whole chain runs
// in-process. We generate a throwaway RSA key pair, set WIX_PUBLIC_KEY to the
// matching public key, and sign the webhook with the private key.
//
// Run:  npm run roundtrip      (exits 0 with all PASS, non-zero on any FAIL)
// ─────────────────────────────────────────────────────────────────────────────

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import jwt from 'jsonwebtoken';

import { startMockTelenow, httpPost } from './mock-telenow.mjs';

// ── Test config ────────────────────────────────────────────────────────────────
const INSTANCE_ID = 'inst-roundtrip-test';
const CONTACT_ID = 'contact_5544';
const TEST_PORT = 4013;
const HOST = `http://127.0.0.1:${TEST_PORT}`;
const EXPECTED_E164 = '+919876543210';

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond), detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

/** Minimal GET helper for hitting the plugin's /api/* routes (optional headers). */
function httpGet(targetUrl, headers = {}) {
  const u = new URL(targetUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  // eslint-disable-next-line no-await-in-loop
  while (Date.now() < deadline) {
    if (predicate()) return true;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

/**
 * Build a Wix webhook body: an RS256 JWT whose payload carries a stringified
 * event envelope, whose `data` is itself a stringified entity event — exactly
 * the double-encoded shape webhooks/wix.js decodes.
 */
function buildWixJwt(privateKey, { eventType, instanceId, entity }) {
  const entityEvent = { createdEvent: { entity } };
  const envelope = { eventType, instanceId, data: JSON.stringify(entityEvent) };
  return jwt.sign({ data: JSON.stringify(envelope) }, privateKey, { algorithm: 'RS256' });
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telenow-wix-rt-'));
  const mock = await startMockTelenow();

  // Throwaway RSA key pair: private key signs the webhook, public key goes into
  // WIX_PUBLIC_KEY so the plugin's jwt.verify accepts it.
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  // Env MUST be set before importing any plugin module.
  process.env.DATA_DIR = dataDir;
  process.env.TELENOW_API_BASE = mock.base;
  process.env.HOST = HOST;
  process.env.PORT = String(TEST_PORT);
  process.env.WIX_APP_ID = 'test-app-id';
  process.env.WIX_APP_SECRET = 'test-app-secret';
  process.env.WIX_PUBLIC_KEY = publicKey; // real multi-line PEM (contains BEGIN)
  process.env.DEFAULT_PHONE_COUNTRY = 'IN';

  const origListen = http.Server.prototype.listen;
  let appServer = null;
  http.Server.prototype.listen = function patched(...args) {
    appServer = this;
    return origListen.apply(this, args);
  };

  const store = await import('../src/store.js');
  const settings = await import('../src/settings.js');
  const session = await import('../src/session.js');
  const wixWebhooks = await import('../src/webhooks/wix.js'); // for WIX_WEBHOOK_PATH
  await import('../src/server.js'); // starts the real app on TEST_PORT
  http.Server.prototype.listen = origListen;

  await waitFor(() => appServer && appServer.listening, { timeoutMs: 4000 });

  try {
    // Seed install + settings directly via the plugin's store/settings (no OAuth).
    store.saveInstance(INSTANCE_ID, {
      refreshToken: 'wix_refresh_token_test',
      siteId: 'site_test',
      appId: 'test-app-id',
    });
    store.saveHook(INSTANCE_ID, { id: 'hook_test', secret: mock.createdHooks[0]?.secret || 'whsec_test_123' });
    settings.updateSettings(INSTANCE_ID, {
      telenowApiKey: 'vai_live_testkey_roundtrip',
      automations: {
        leadCallback: { enabled: true, agentId: 'agent-uuid-test', delayMinutes: 0 },
      },
    });
    check('seed: instance + hook + settings persisted',
      store.getInstance(INSTANCE_ID) && store.getHook(INSTANCE_ID)?.secret === 'whsec_test_123' &&
      settings.getAutomation(INSTANCE_ID, 'leadCallback').enabled);

    // ── /api/* IDOR guard: the data routes authenticate on the SIGNED session
    //    token (Authorization: Bearer), NOT the guessable ?instanceId= query. ──
    const noAuthRes = await httpGet(`${HOST}/api/leads?instanceId=${INSTANCE_ID}`);
    check('GET /api/leads with NO Authorization header → 401', noAuthRes.status === 401,
      `status=${noAuthRes.status}`);

    const sessionToken = session.mintSessionToken(INSTANCE_ID);
    check('mintSessionToken returns a token', Boolean(sessionToken));
    const authRes = await httpGet(`${HOST}/api/leads?instanceId=${INSTANCE_ID}`, {
      Authorization: `Bearer ${sessionToken}`,
    });
    check('GET /api/leads with a valid Bearer token → 200', authRes.status === 200,
      `status=${authRes.status}`);

    // Simulate Wix's Contact Created webhook as a REAL RS256 JWT (the plugin's
    // own verifier must accept it). The contact carries the phone inline.
    const contact = {
      id: CONTACT_ID,
      info: {
        name: { first: 'Asha', last: 'Rao' },
        phones: { items: [{ primary: true, phone: '+91 98765 43210', e164Phone: EXPECTED_E164 }] },
        emails: { items: [{ primary: true, email: 'asha@example.com' }] },
        labelKeys: { items: ['custom.lead'] },
      },
    };
    const jwtBody = buildWixJwt(privateKey, {
      eventType: 'wix.contacts.v4.contact_created',
      instanceId: INSTANCE_ID,
      entity: contact,
    });
    const webhookRes = await httpPost(`${HOST}${wixWebhooks.WIX_WEBHOOK_PATH}`, jwtBody, {
      'Content-Type': 'application/jwt',
    });
    check('wix webhook accepted (RS256 JWT verified, 200)', webhookRes.status === 200,
      `status=${webhookRes.status}`);

    // Handler runs async after the 200 ACK. Wait for the placed call.
    await waitFor(() => mock.initiateCalls.length >= 1);
    const call = mock.initiateCalls[0];
    check('mock Telenow received an initiate-call', Boolean(call));
    check('initiate-call has expected E.164 phone',
      call?.mobileNumber === EXPECTED_E164, `mobileNumber=${call?.mobileNumber}`);
    check('initiate-call identifier starts "lead:"',
      typeof call?.identifier === 'string' && call.identifier.startsWith('lead:'),
      `identifier=${call?.identifier}`);
    check('initiate-call carries the configured agentId',
      call?.agentId === 'agent-uuid-test', `agentId=${call?.agentId}`);

    // A lead row was stored, "placed", with the sessionId + the Wix contact id.
    await waitFor(() => {
      const ls = store.listLeads(INSTANCE_ID, 10);
      return ls.length >= 1 && ls[0].status === 'placed';
    });
    const leads = store.listLeads(INSTANCE_ID, 10);
    const lead = leads[0];
    check('a lead row was stored', Boolean(lead) && leads.length === 1);
    check('lead captured the phone (E.164)', lead?.phone === EXPECTED_E164, `phone=${lead?.phone}`);
    check('lead linked to Wix contact id', String(lead?.contactId) === String(CONTACT_ID),
      `contactId=${lead?.contactId}`);
    check('lead moved to status "placed"', lead?.status === 'placed', `status=${lead?.status}`);
    const sessionId = lead?.sessionId;
    check('lead has the Telenow sessionId', Boolean(sessionId), `sessionId=${sessionId}`);

    // Fire the result webhook (correct HEX signature) → 200 + lead → completed.
    //
    // We resolve the lead via the "lead:<id>" IDENTIFIER (not the session→call
    // map) on purpose: when the result carries a contactId via the call map, the
    // plugin makes a best-effort Wix REST call to note the outcome on the contact
    // (addContactNote → www.wixapis.com). To honour the harness's "no real
    // network" rule we send a result body with the identifier and an unmapped
    // session id, so authenticateDelivery verifies via the stored secret
    // (brute-force fallback) and handleResult resolves the lead from the
    // identifier — exercising the SAME signature check + updateLead write-back
    // with zero outbound calls. (The contact-note write-back to the Wix REST API
    // is the only step not exercised locally — see README "Local round-trip test".)
    const resultBody = {
      event_type: 'call.analyzed',
      session_id: `${sessionId}-unmapped`,
      identifier: `lead:${lead.id}`,
      status: 'completed',
      duration: 42,
      analysis: { disposition: 'confirmed', summary: 'Customer confirmed.' },
    };
    const goodRes = await mock.fireResultWebhook(`${HOST}/telenow/webhook`, { bodyOverride: resultBody });
    check('result webhook (valid signature) → 200', goodRes.status === 200, `status=${goodRes.status}`);
    await waitFor(() => store.getLead(INSTANCE_ID, lead.id)?.status === 'completed');
    const completed = store.getLead(INSTANCE_ID, lead.id);
    check('lead updated to "completed"', completed?.status === 'completed', `status=${completed?.status}`);
    check('lead disposition is "confirmed"', completed?.disposition === 'confirmed',
      `disposition=${completed?.disposition}`);
    check('lead recorded duration from result', completed?.duration === 42, `duration=${completed?.duration}`);

    // Negative test: a WRONG signature → 401 and NO further lead change.
    const before = JSON.stringify(store.getLead(INSTANCE_ID, lead.id));
    const badRes = await mock.fireResultWebhook(`${HOST}/telenow/webhook`, {
      sessionId,
      signature: 'sha256=deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      bodyOverride: {
        event_type: 'call.analyzed',
        session_id: sessionId,
        status: 'completed',
        duration: 999,
        analysis: { disposition: 'cancelled', summary: 'should not be applied' },
      },
    });
    check('result webhook (wrong signature) → 401', badRes.status === 401, `status=${badRes.status}`);
    await new Promise((r) => setTimeout(r, 150));
    const after = JSON.stringify(store.getLead(INSTANCE_ID, lead.id));
    check('lead unchanged after bad-signature webhook', before === after);
  } finally {
    if (appServer) await new Promise((resolve) => appServer.close(() => resolve()));
    await mock.close();
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${failed.length ? 'FAIL' : 'PASS'}: ${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.log('Failed checks:', failed.map((f) => f.name).join('; '));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('roundtrip harness crashed:', err);
  process.exitCode = 1;
});
