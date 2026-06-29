// ─────────────────────────────────────────────────────────────────────────────
// store.js — persistence stub (file-based JSON).
//
// !!! REPLACE WITH A REAL DATABASE IN PRODUCTION !!!
// This module keeps everything in a single JSON file under DATA_DIR plus an
// in-memory cache. It is fine for local development and a single-process demo,
// but it is NOT safe for multi-instance/concurrent production deployments
// (no locking, last-write-wins, whole-file rewrites). Swap the logical stores
// below for tables in Postgres/MySQL/DynamoDB/etc.:
//
//   1. instances   — installed Wix app instances keyed by instanceId. Each holds
//                    the long-lived OAuth refresh_token (access tokens are minted
//                    on demand — see wix.js — and are NOT persisted).
//   2. settings    — per-instance automation settings (see settings.js)
//   3. callMap     — sessionId → { instanceId, orderId|contactId|leadId, automation }
//                    (so the Telenow result webhook can find the originating entity)
//   4. hooks       — per-instance Telenow webhook subscription { id, secret }
//   5. attempts    — per-(automation+instance+stableId) dedupe marks
//   6. leads       — captured CRM contacts (PII) + leadSeq per-instance id counter
//
// Telenow API keys live inside `settings` (per instance). They are secrets — see
// the security note in README.md. Never log them.
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(__dirname, '..', 'data');

const DB_FILE = path.join(DATA_DIR, 'store.json');

/**
 * @typedef {{ instances: object, settings: object, callMap: object,
 *             hooks: object, attempts: object, leads: object, leadSeq: object }} DB
 */

/** In-memory cache of the whole DB. Loaded once at startup. */
let db = load();

function emptyDb() {
  return {
    instances: {},
    settings: {},
    callMap: {},
    hooks: {},
    attempts: {},
    leads: {},
    leadSeq: {},
  };
}

function load() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(DB_FILE)) return emptyDb();
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw || '{}');
    const merged = { ...emptyDb(), ...parsed };
    migrateLegacyLeadKeys(merged);
    return merged;
  } catch (err) {
    // Corrupt file shouldn't crash the app — start fresh.
    console.error('[store] failed to load DB, starting empty:', err.message);
    return emptyDb();
  }
}

/**
 * One-time migration: older builds keyed db.leads by the BARE per-tenant id, so
 * two tenants' first leads both landed at db.leads[1] and clobbered each other.
 * We now key by the composite `${instanceId}:${id}`. Rekey any legacy bare-id
 * entries in place so existing store.json data isn't orphaned. Entries that are
 * already composite-keyed (key contains the lead's instanceId prefix) are left
 * untouched. Idempotent.
 */
function migrateLegacyLeadKeys(target) {
  const leads = target.leads;
  if (!leads || typeof leads !== 'object') return;
  for (const [mapKey, lead] of Object.entries(leads)) {
    if (!lead || typeof lead !== 'object' || lead.instanceId == null || lead.id == null) {
      continue;
    }
    const composite = `${lead.instanceId}:${lead.id}`;
    if (mapKey === composite) continue; // already migrated
    delete leads[mapKey];
    leads[composite] = lead;
  }
}

/** Atomically-ish persist the in-memory DB to disk (write tmp + rename). */
function persist() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${DB_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, DB_FILE);
  } catch (err) {
    console.error('[store] failed to persist DB:', err.message);
  }
}

// ── Instances (installed Wix app instances) ──────────────────────────────────

/**
 * Persist an installed Wix app instance. We store the long-lived refresh_token
 * (used to mint short-lived access tokens on demand) plus identity metadata. The
 * access_token itself is NOT persisted — wix.js mints and caches it in memory.
 * @param {string} instanceId  Wix app instance id (tenant key).
 * @param {{ refreshToken: string, siteId?: string, appId?: string }} data
 */
export function saveInstance(instanceId, data) {
  db.instances[instanceId] = {
    instanceId,
    refreshToken: data.refreshToken,
    siteId: data.siteId ?? db.instances[instanceId]?.siteId ?? null,
    appId: data.appId ?? db.instances[instanceId]?.appId ?? null,
    installedAt: db.instances[instanceId]?.installedAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  persist();
  return db.instances[instanceId];
}

/** @returns {{ instanceId: string, refreshToken: string } | undefined} */
export function getInstance(instanceId) {
  return db.instances[instanceId];
}

export function listInstances() {
  return Object.values(db.instances);
}

/**
 * Remove an instance and ALL of its associated data (used on app-removed /
 * uninstall). Leads hold PII, so they MUST be purged here too.
 * @param {string} instanceId
 */
export function deleteInstance(instanceId) {
  delete db.instances[instanceId];
  delete db.settings[instanceId];
  delete db.hooks[instanceId];
  // Drop any callMap entries belonging to this instance.
  for (const [sid, entry] of Object.entries(db.callMap)) {
    if (entry?.instanceId === instanceId) delete db.callMap[sid];
  }
  // Drop dedupe attempts belonging to this instance. Keys are
  // "<automation>:<instanceId>:<identifier>" (see _base.js), so match ":<id>:".
  for (const k of Object.keys(db.attempts)) {
    if (k.includes(`:${instanceId}:`)) delete db.attempts[k];
  }
  // Drop this instance's leads (PII) and reset its lead id counter.
  for (const [id, lead] of Object.entries(db.leads)) {
    if (lead?.instanceId === instanceId) delete db.leads[id];
  }
  delete db.leadSeq[instanceId];
  persist();
}

// ── Settings (per instance) ──────────────────────────────────────────────────
// Raw get/set — the typed model + defaults live in settings.js.

export function getSettingsRaw(instanceId) {
  return db.settings[instanceId];
}

export function setSettingsRaw(instanceId, settings) {
  db.settings[instanceId] = settings;
  persist();
  return settings;
}

// ── Call map (sessionId → entity) ────────────────────────────────────────────
// Persisted so the Telenow result webhook can find the originating order/contact.

/**
 * @param {string} sessionId  Telenow sessionId returned by initiate-call
 * @param {{ instanceId: string, orderId?: string, contactId?: string,
 *           leadId?: number, automation: string, identifier?: string }} entry
 */
export function mapCall(sessionId, entry) {
  db.callMap[sessionId] = { ...entry, createdAt: new Date().toISOString() };
  persist();
}

export function getCall(sessionId) {
  return db.callMap[sessionId];
}

export function deleteCall(sessionId) {
  delete db.callMap[sessionId];
  persist();
}

// ── Per-entity attempt dedupe ────────────────────────────────────────────────
// Wix redelivers webhooks (on timeout/retry), so we record an attempt per
// (instance+automation+STABLE entity id) and refuse to place a second call for
// the same key within a TTL. Atomic check-and-set so two near-simultaneous
// deliveries can't both pass the guard.

/**
 * Record an attempt for `key` IF one isn't already live. Returns true if this
 * caller "won" (should proceed to place the call), false if a live attempt
 * already exists (skip — duplicate).
 * @param {string} key   stable key, e.g. "codConfirmation:<instanceId>:order:<id>"
 * @param {number} ttlMs how long the attempt blocks re-attempts (default 24h)
 */
export function markAttempt(key, ttlMs = 24 * 60 * 60 * 1000) {
  if (!key) return true;
  const now = Date.now();
  const prev = db.attempts[key];
  if (prev && now - prev.at < (prev.ttlMs ?? ttlMs)) {
    return false; // a live attempt already exists → caller should skip
  }
  db.attempts[key] = { at: now, ttlMs };
  // Opportunistically GC expired entries so the map doesn't grow unbounded.
  for (const [k, v] of Object.entries(db.attempts)) {
    if (now - v.at >= (v.ttlMs ?? ttlMs)) delete db.attempts[k];
  }
  persist();
  return true;
}

/** Forget an attempt (e.g. to allow a retry after a failed placement). */
export function clearAttempt(key) {
  if (db.attempts[key]) {
    delete db.attempts[key];
    persist();
  }
}

// ── Telenow hook subscription (per instance) ─────────────────────────────────
// We store the hook id + signing secret returned by POST /api/v1/hooks so we can
// verify inbound X-VoiceAI-Signature and clean up on uninstall.

/** @param {string} instanceId @param {{ id: string, secret: string }} hook */
export function saveHook(instanceId, hook) {
  db.hooks[instanceId] = { ...hook, savedAt: new Date().toISOString() };
  persist();
}

export function getHook(instanceId) {
  return db.hooks[instanceId];
}

/**
 * Find the instance that owns a Telenow hook by its signing secret. Used by the
 * Telenow webhook receiver to verify the signature when the call isn't in the
 * map. Returns { instanceId, hook } or undefined.
 */
export function findInstanceByHookSecret(secret) {
  for (const [instanceId, hook] of Object.entries(db.hooks)) {
    if (hook?.secret === secret) return { instanceId, hook };
  }
  return undefined;
}

export function deleteHook(instanceId) {
  delete db.hooks[instanceId];
  persist();
}

// ── Leads (per instance) ─────────────────────────────────────────────────────
// A lead is captured when Wix CRM creates a Contact (signup / lead form / contact
// box). We store it FIRST (so it appears in the dashboard even if the call is
// skipped), then place a speed-to-lead callback and patch the row with the result.
// These rows hold PII (name/email/phone) — deleteInstance() above purges them.
//
// File-stub caveat (same as the rest of this module): swap for a DB table in
// production. We cap the collection to the most recent ~1000 rows per instance so
// the JSON file doesn't grow without bound.

const MAX_LEADS_PER_INSTANCE = 1000;

/**
 * Insert a new lead row and return its auto-increment id (per-instance counter).
 * @param {string} instanceId
 * @param {object} data  { source, contactId, name, email, phone, fields,
 *                         sessionId, agentId, status, disposition, summary, duration }
 * @returns {number} the new lead id
 */
export function insertLead(instanceId, data = {}) {
  const id = (db.leadSeq[instanceId] = (db.leadSeq[instanceId] || 0) + 1);
  // Namespace the lead key by instance so two instances' counters never collide.
  const key = `${instanceId}:${id}`;
  db.leads[key] = {
    id,
    instanceId,
    createdAt: new Date().toISOString(),
    source: data.source ?? '',
    contactId: data.contactId ?? null,
    name: data.name ?? '',
    email: data.email ?? '',
    phone: data.phone ?? '',
    fields: data.fields ?? {},
    sessionId: data.sessionId ?? null,
    agentId: data.agentId ?? null,
    status: data.status ?? 'queued',
    disposition: data.disposition ?? '',
    summary: data.summary ?? '',
    duration: data.duration ?? null,
  };
  pruneLeads(instanceId);
  persist();
  return id;
}

/** Patch an existing lead row (shallow merge). No-op if it doesn't exist. */
export function updateLead(instanceId, id, patch = {}) {
  const key = `${instanceId}:${id}`;
  const lead = db.leads[key];
  if (!lead || lead.instanceId !== instanceId) return undefined;
  db.leads[key] = { ...lead, ...patch, updatedAt: new Date().toISOString() };
  persist();
  return db.leads[key];
}

/** @returns {object|undefined} the lead row, or undefined. */
export function getLead(instanceId, id) {
  const lead = db.leads[`${instanceId}:${id}`];
  return lead && lead.instanceId === instanceId ? lead : undefined;
}

/** List an instance's leads, newest first, capped to `limit`. */
export function listLeads(instanceId, limit = 100) {
  return Object.values(db.leads)
    .filter((l) => l?.instanceId === instanceId)
    .sort((a, b) => Number(b.id) - Number(a.id))
    .slice(0, limit);
}

/** Keep only the most recent MAX_LEADS_PER_INSTANCE rows for an instance. */
function pruneLeads(instanceId) {
  const stale = Object.values(db.leads)
    .filter((l) => l?.instanceId === instanceId)
    .sort((a, b) => Number(b.id) - Number(a.id))
    .slice(MAX_LEADS_PER_INSTANCE)
    .map((l) => `${l.instanceId}:${l.id}`);
  for (const key of stale) delete db.leads[key];
}
