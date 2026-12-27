// ApplyPilot — background/service-worker.js
// The message router. ALL chrome.* glue lives here (and in content/):
// storage, tabs, scripting, downloads, badges, alarms, notifications, the
// optional AI endpoint calls and the companion bridge. Pure logic (parsing,
// tailoring, scoring, docx, grounding, crypto, QA bank) lives in ../core/*.js
// which are Node-testable ES modules with no chrome/DOM access. The v3
// multi-pass LLM pipeline lives in ./llm-pipeline.js.

import { analyzeJD } from '../core/jd-analyzer.js';
import { applyEdit } from '../core/tailor-engine.js';
import { scoreATS, projectedScore } from '../core/ats-scorer.js';
import { buildDocx, buildPrintHtml } from '../core/docx-writer.js';
import {
  normalizeProfile, parseResumeText, serializeResumeText, diffResumes
} from '../core/resume-model.js';
// v3 core modules (pure, Node-testable — see EXTENSION_CONTRACT_V3.md).
import { scanJD, checkDealbreakers } from '../core/jd-scanner.js';
import { buildPrepPack } from '../core/interview-prep.js';
import {
  normalizeQuestion, matchQABank, generateAlias, generatePassword
} from '../core/qa-bank.js';
import { addSources, needsVerification } from '../core/grounding.js';
import { findDuplicate } from '../core/dedup.js';
import { encryptJson, decryptJson } from '../core/crypto.js';
import { sanitizeJDForLLM, buildDraftAnswerPrompt } from '../core/llm-prompts.js';
// v3 multi-pass LLM pipeline (extractor → rewriter → critic).
import {
  chatCompletion, detectJobFromPage, isLocalAiEndpoint, runTailorPipeline
} from './llm-pipeline.js';

// ---------------------------------------------------------------------------
// Storage helpers (chrome.storage.local, key-based)
// ---------------------------------------------------------------------------

const DEFAULT_SETTINGS = {
  aiEndpoint: 'https://integrate.api.nvidia.com/v1/chat/completions',
  // Bring your own key — set it in Settings → AI. Stored in chrome.storage only.
  aiKey: '',
  aiModel: 'qwen/qwen4-35b-a3b',
  autoFillEnabled: true,
  defaultTemplate: 'clean',
  quotaLimit: 3,
  // ---- v3 (EXTENSION_CONTRACT_V3.md) ----
  activeVariantId: 'master',
  pausedDomains: [],
  dealbreakers: {
    minYoe: null,
    maxYoe: null,
    requireRemoteOk: false,
    targetCities: [],
    bannedStack: [],
    maxNoticeDays: null
  },
  dailyGoal: 15,
  companionUrl: '',
  snapshotEvery: 25
};

/**
 * One-time migration for installs created by v1 (empty aiEndpoint/aiKey and
 * the old default model): merge missing keys into stored settings WITHOUT
 * overwriting non-empty user values. When both endpoint and key are empty
 * the settings were never user-modified → adopt the new defaults wholesale.
 */
async function migrateSettings() {
  const { settings } = await storageGet('settings');
  if (!settings) return; // fresh install — onInstalled seeds DEFAULT_SETTINGS
  const patch = {};
  if (!settings.aiEndpoint && !settings.aiKey) {
    patch.aiEndpoint = DEFAULT_SETTINGS.aiEndpoint;
    patch.aiModel = DEFAULT_SETTINGS.aiModel;
    patch.aiKey = DEFAULT_SETTINGS.aiKey;
  } else {
    if (!settings.aiEndpoint) patch.aiEndpoint = DEFAULT_SETTINGS.aiEndpoint;
    if (!settings.aiKey) patch.aiKey = DEFAULT_SETTINGS.aiKey;
    if (!settings.aiModel) patch.aiModel = DEFAULT_SETTINGS.aiModel;
  }
  if (Object.keys(patch).length) {
    await storageSet({ settings: { ...settings, ...patch } });
  }
}

async function storageGet(keys) {
  return chrome.storage.local.get(keys);
}

async function storageSet(obj) {
  return chrome.storage.local.set(obj);
}

async function getSettings() {
  const { settings } = await storageGet('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

/** Current ISO week key like "2026-W52". */
function isoWeekKey(date = new Date()) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;                 // Mon=1..Sun=7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);          // nearest Thursday
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** Weekly tailoring usage, resetting the counter on a new ISO week. */
async function getQuotaState(settings) {
  const { quota } = await storageGet('quota');
  const week = isoWeekKey();
  if (!quota || quota.week !== week) {
    return { week, used: 0 };
  }
  return { week, used: quota.used || 0 };
}

async function incrementQuota() {
  const { quota } = await storageGet('quota');
  const week = isoWeekKey();
  const used = quota && quota.week === week ? (quota.used || 0) + 1 : 1;
  const next = { week, used };
  await storageSet({ quota: next });
  return next;
}

// ---------------------------------------------------------------------------
// Badge
// ---------------------------------------------------------------------------

function setBadge(text) {
  try {
    chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
    chrome.action.setBadgeText({ text });
  } catch (_e) {
    /* badge is cosmetic; never let it break routing */
  }
}

// ---------------------------------------------------------------------------
// Per-tab job context + form state (v2)
//
// The core fix: a JD detected on a job page must survive the navigation to
// the application form (often a new origin, e.g. Workday). Context is kept
// for ANY same-tab navigation and only replaced by a NEW JD detection,
// CLEAR_TAB_CONTEXT, or tabs.onRemoved. Child tabs (openerTabId) inherit a
// copy because Workday flows often open a new tab.
// ---------------------------------------------------------------------------

const tabJobs = new Map();  // tabId -> { jd, applyUrl, sourceUrl, site, detectedAt, sessionId }
const tabForms = new Map(); // tabId -> { fieldCount, at }

// v3.0.1 fix ("lost memory on the external form page"): the two Maps above
// are wiped every time the MV3 service worker sleeps (~30s idle) — which is
// exactly the window between "JD page detected" and "Workday-style form
// opened". Every mutation is now mirrored into chrome.storage.session
// (survives SW restarts, cleared when the browser closes) and hydrated back
// into the Maps on the next SW wake.
const CTX_MAX_AGE_MS = 24 * 60 * 60 * 1000;     // drop contexts older than a day
const CTX_FALLBACK_WINDOW_MS = 15 * 60 * 1000;  // freshest-context fallback window
const CTX_JD_TEXT_CHARS = 20000;                // same cap the job history uses

function sessionArea() {
  try {
    return (chrome.storage && chrome.storage.session) || null;
  } catch (_e) {
    return null;
  }
}

/** Shallow-serialize a Map (numeric tabId keys) into a plain object. */
function mapToObj(map) {
  const out = {};
  for (const [k, v] of map) out[k] = v;
  return out;
}

/** Mirror both Maps into chrome.storage.session (fire-and-forget, never throws). */
function persistTabContexts() {
  const area = sessionArea();
  if (!area) return;
  try {
    const jobs = mapToObj(tabJobs);
    // Cap the JD text so a handful of contexts stay far below the quota.
    for (const ctx of Object.values(jobs)) {
      if (ctx && ctx.jd && typeof ctx.jd.text === 'string' && ctx.jd.text.length > CTX_JD_TEXT_CHARS) {
        ctx.jd = { ...ctx.jd, text: ctx.jd.text.slice(0, CTX_JD_TEXT_CHARS) };
      }
    }
    const p = area.set({ apTabJobs: jobs, apTabForms: mapToObj(tabForms) });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch (_e) { /* persistence must never break the SW */ }
}

/** Load persisted contexts back into the Maps on SW wake (runs once per wake). */
async function hydrateTabContexts() {
  const area = sessionArea();
  if (!area) return;
  try {
    const { apTabJobs, apTabForms } = await area.get(['apTabJobs', 'apTabForms']);
    const cutoff = Date.now() - CTX_MAX_AGE_MS;
    for (const [k, v] of Object.entries(apTabJobs || {})) {
      const id = Number(k);
      if (!Number.isInteger(id) || !v || typeof v !== 'object') continue;
      if (v.detectedAt && v.detectedAt < cutoff) continue; // stale — drop
      if (!tabJobs.has(id)) tabJobs.set(id, v);
    }
    for (const [k, v] of Object.entries(apTabForms || {})) {
      const id = Number(k);
      if (!Number.isInteger(id) || !v || typeof v !== 'object') continue;
      if (!tabForms.has(id)) tabForms.set(id, v);
    }
  } catch (_e) { /* hydration is best-effort */ }
}

const tabContextsReady = hydrateTabContexts(); // kicked off at every SW wake

/**
 * Resolve the job context for a tab: exact tabId first; then any context
 * whose applyUrl host matches the page host (Workday/Greenhouse flows that
 * open the form on a different origin); then the freshest context detected
 * within the fallback window. This is what keeps the JD alive from the job
 * page to the external application form even when the SW slept in between
 * or the form opened in a tab without openerTabId.
 */
async function getJobContextForTab(tabId, url) {
  await tabContextsReady;
  if (tabId != null && tabJobs.has(tabId)) return tabJobs.get(tabId);
  const host = hostOf(url);
  if (host) {
    let best = null;
    for (const ctx of tabJobs.values()) {
      const applyHost = hostOf(ctx && ctx.applyUrl);
      if (applyHost && (applyHost === host || host.endsWith('.' + applyHost) || applyHost.endsWith('.' + host))) {
        if (!best || (ctx.detectedAt || 0) > (best.detectedAt || 0)) best = ctx;
      }
    }
    if (best) return best;
  }
  const cutoff = Date.now() - CTX_FALLBACK_WINDOW_MS;
  let freshest = null;
  for (const ctx of tabJobs.values()) {
    if ((ctx.detectedAt || 0) >= cutoff && (!freshest || (ctx.detectedAt || 0) > (freshest.detectedAt || 0))) {
      freshest = ctx;
    }
  }
  return freshest;
}

/** Badge precedence: JD context over detected form. */
function badgeFor(tabId) {
  if (tabJobs.has(tabId)) return 'JD';
  if (tabForms.has(tabId)) return 'FORM';
  return '';
}

async function getActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab || null;
  } catch (_e) {
    return null;
  }
}

/** Recompute the global badge for a tab (only meaningful when it is active). */
async function updateBadgeForTab(tabId) {
  try {
    if (tabId == null) {
      setBadge('');
      return;
    }
    const tab = await getActiveTab();
    if (tab && tab.id === tabId) setBadge(badgeFor(tabId));
  } catch (_e) { /* cosmetic */ }
}

// ---------------------------------------------------------------------------
// Side-panel push channel (v3 resilience): the panel keeps a long-lived port
// named "ap-port" open. The SW pushes TAB_UPDATED + reminder events through
// it; on SW sleep/reconnect the panel reconnects (its business). The classic
// chrome.runtime.sendMessage broadcast stays as a fallback for older panels.
// ---------------------------------------------------------------------------

const panelPorts = new Set();

try {
  chrome.runtime.onConnect?.addListener?.((port) => {
    if (!port || port.name !== 'ap-port') return;
    panelPorts.add(port);
    try {
      port.onDisconnect?.addListener?.(() => panelPorts.delete(port));
    } catch (_e) { /* port already gone */ }
  });
} catch (_e) { /* runtime.onConnect unavailable */ }

/** Push an event to the panel: port first, sendMessage fallback second. */
function broadcastToPanel(payload) {
  for (const port of panelPorts) {
    try {
      port.postMessage(payload);
    } catch (_e) {
      panelPorts.delete(port); // dead port — drop it
    }
  }
  try {
    const p = chrome.runtime.sendMessage(payload);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch (_e) { /* no receiver — panel closed */ }
}

/** Broadcast {type:"TAB_UPDATED"} to the panel (may be closed — ignore errors). */
async function broadcastTabUpdate(tabId, knownTab) {
  try {
    const tab = knownTab || (tabId != null ? await chrome.tabs.get(tabId).catch(() => null) : null);
    const payload = {
      type: 'TAB_UPDATED',
      tabId,
      url: (tab && (tab.url || tab.pendingUrl)) || '',
      job: (tabId != null && tabJobs.get(tabId)) || null,
      form: (tabId != null && tabForms.get(tabId)) || null
    };
    broadcastToPanel(payload);
  } catch (_e) { /* never break the SW for a broadcast */ }
}

/**
 * Scan a JD defensively: scanJD must never break detection, so any throw
 * degrades to null (the history entry simply has no scan data).
 */
function scanJdSafe(jdText, jdJsonLd) {
  try {
    return scanJD(String(jdText || ''), jdJsonLd || undefined);
  } catch (_e) {
    return null;
  }
}

/**
 * Store a detected JD as the tab's job context and persist it to history.
 * Called for content-script JD_DETECTED notifications and ANALYZE_PAGE_REQ
 * scan results alike. v3: the JD scan (must-haves/red flags) and the
 * JSON-LD X-Ray payload travel with the tab context AND the history entry;
 * triggered dealbreakers additionally raise a SHOW_BANNER to the page.
 */
async function handleJdDetected(jd, tabId) {
  try {
    if (!jd) return;
    await tabContextsReady; // never persist before hydration has run
    await storageSet({ lastJD: jd }); // v1 compat
    const rawScan = scanJdSafe(jd.text, jd.jdJsonLd);
    const jdJsonLd = jd.jdJsonLd || null;
    // v3 seam: the scan carried by TAB_UPDATED / GET_TAB_CONTEXT / history is
    // the SAME shape as the TAILOR response's jdScan — scanJD output spread
    // with a `dealbreakers` key (the triggered-rule array). The Dashboard
    // alert chip and the Tailor scan strip both read scan.dealbreakers.
    let triggered = [];
    try {
      const settings = await getSettings();
      const rules = settings.dealbreakers || DEFAULT_SETTINGS.dealbreakers;
      triggered = (checkDealbreakers(rawScan, rules) || {}).triggered || [];
    } catch (_e) { /* scanner is enrichment only */ }
    const scan = rawScan ? { ...rawScan, dealbreakers: triggered } : null;
    if (tabId != null) {
      tabJobs.set(tabId, {
        jd,
        applyUrl: jd.applyUrl || null,
        sourceUrl: jd.url || '',
        site: jd.site || 'generic',
        detectedAt: Date.now(),
        sessionId: null,
        scan,
        jdJsonLd
      });
      persistTabContexts(); // v3.0.1: survive SW sleep (job page → form page)
    }
    await persistJobHistory(jd, { scan, jdJsonLd });
    await updateBadgeForTab(tabId);
    await broadcastTabUpdate(tabId, null);

    // Dealbreaker banner (best-effort — never blocks the flow above).
    try {
      if (triggered.length && tabId != null) {
        chrome.tabs.sendMessage(tabId, { type: 'SHOW_BANNER', triggered }).catch(() => {});
      }
    } catch (_e) { /* banner is enrichment only */ }
  } catch (_e) { /* persistence must never break detection */ }
}

// ---------------------------------------------------------------------------
// Visited-job history (storage.local "jobHistory")
// ---------------------------------------------------------------------------

const HISTORY_CAP = 200;
const HISTORY_JD_CHARS = 20000;

/** Strip the hash and utm_* params so revisits dedupe against first visits. */
function normalizeHistoryUrl(raw) {
  try {
    const u = new URL(String(raw));
    u.hash = '';
    for (const key of Array.from(u.searchParams.keys())) {
      if (/^utm_/i.test(key)) u.searchParams.delete(key);
    }
    return u.href;
  } catch (_e) {
    return String(raw || '');
  }
}

/**
 * Persist every detected job page (dedupe by normalized url, cap 200).
 * v3: new entries also store the JD scan result and the JSON-LD X-Ray payload.
 */
async function persistJobHistory(jd, extras) {
  if (!jd || !jd.url) return;
  const norm = normalizeHistoryUrl(jd.url);
  if (!norm) return;

  const { jobHistory } = await storageGet('jobHistory');
  const list = jobHistory || [];
  const now = new Date().toISOString();
  const idx = list.findIndex((j) => j && j.url === norm);

  if (idx !== -1) {
    // Revisit: update lastSeen/visits/applyUrl only.
    const existing = list[idx];
    existing.lastSeen = now;
    existing.visits = (existing.visits || 1) + 1;
    if (jd.applyUrl) existing.applyUrl = jd.applyUrl;
    if (extras && extras.scan) existing.scan = extras.scan;
    if (extras && extras.jdJsonLd) existing.jdJsonLd = extras.jdJsonLd;
    if (jd.jdJsonLd) existing.jdJsonLd = jd.jdJsonLd;
  } else {
    const jdText = String(jd.text || '').slice(0, HISTORY_JD_CHARS);
    list.unshift({
      id: 'h' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      url: norm,
      applyUrl: jd.applyUrl || null,
      title: jd.title || '',
      company: jd.company || '',
      site: jd.site || 'generic',
      jdText,
      jdAnalysis: analyzeJD(jdText),
      firstSeen: now,
      lastSeen: now,
      visits: 1,
      scan: (extras && extras.scan) || null,
      jdJsonLd: (extras && extras.jdJsonLd) || jd.jdJsonLd || null
    });
  }

  // Newest first; drop the oldest by lastSeen beyond the cap.
  list.sort((a, b) => new Date(b.lastSeen || 0) - new Date(a.lastSeen || 0));
  if (list.length > HISTORY_CAP) list.length = HISTORY_CAP;
  await storageSet({ jobHistory: list });
}

// ---------------------------------------------------------------------------
// PII redaction (v3) — used for ANY console output from this worker, so a
// log line never leaks a full email/phone. Passwords are never logged at all.
// ---------------------------------------------------------------------------

/** "aisha@gmail.com" → "a***@***.com" */
function redactEmail(s) {
  return String(s || '').replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, (m) => {
    const at = m.indexOf('@');
    if (at <= 0) return m;
    const tld = m.slice(m.lastIndexOf('.') + 1);
    return `${m[0]}***@***.${tld}`;
  });
}

/** "+91 98765 43210" → "+91 *******210" (keeps country code + last 3 digits) */
function redactPhone(s) {
  return String(s || '').replace(/\+?\d[\d\s().-]{6,}\d/g, (m) => {
    const digits = m.replace(/\D/g, '');
    if (digits.length < 5) return m;
    const cc = m.trim().startsWith('+') ? '+' + digits.slice(0, 2) : '';
    const tail = digits.slice(-3);
    const stars = '*'.repeat(Math.max(1, digits.length - (cc ? 5 : 3)));
    return `${cc} ${stars}${tail}`.trim();
  });
}

/** Redact every known PII pattern from a string before logging it. */
function redactPII(s) {
  return redactPhone(redactEmail(s));
}

// ---------------------------------------------------------------------------
// Domain pause (v3): user-paused hosts are skipped by page analysis, auto-
// fill, resume injection, harvest AND content-script injection (defense in
// depth — the content scripts exit on their own too).
// ---------------------------------------------------------------------------

/** host === d or host ends with "."+d (subdomains included). */
function isHostPaused(url, pausedDomains) {
  if (!Array.isArray(pausedDomains) || !pausedDomains.length) return false;
  let host = '';
  try {
    host = new URL(String(url || '')).hostname.toLowerCase();
  } catch (_e) {
    return false;
  }
  if (!host) return false;
  return pausedDomains.some((d) => {
    const dom = String(d || '').toLowerCase().trim();
    if (!dom) return false;
    return host === dom || host.endsWith('.' + dom);
  });
}

/** Lowercase hostname of a tab/page URL, '' when unparseable. */
function hostOf(url) {
  try {
    return new URL(String(url || '')).hostname.toLowerCase();
  } catch (_e) {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Resume variants (v3): variants[id] = {id, name, profile}. The `master`
// variant mirrors the classic `profile` storage key (kept in sync by
// writeProfile below); the active variant is what TAILOR/auto-fill use.
// ---------------------------------------------------------------------------

const SEED_VARIANTS = [
  ['master', 'Master'],
  ['backend', 'Backend'],
  ['appsec', 'AppSec'],
  ['fullstack', 'Full-Stack']
];

/** First-run seed: copy the master profile into the 3 preset variants. */
async function ensureVariantsSeeded() {
  const { variants, profile } = await storageGet(['variants', 'profile']);
  if (variants && Object.keys(variants).length) return;
  const master = profile ? normalizeProfile(profile) : normalizeProfile({});
  const all = { master: { id: 'master', name: 'Master', profile: master } };
  for (const [id, name] of SEED_VARIANTS.slice(1)) {
    all[id] = { id, name, profile: normalizeProfile(JSON.parse(JSON.stringify(master))) };
  }
  await storageSet({ variants: all });
}

/** Write the master resume: `profile` and variants.master stay mirrored. */
async function writeProfile(profile) {
  const { variants } = await storageGet('variants');
  const all = variants || {};
  all.master = { id: 'master', name: (all.master && all.master.name) || 'Master', profile };
  await storageSet({ profile, variants: all });
}

/** The resume the user is currently editing: active variant, else master. */
async function getActiveProfile() {
  const [{ variants, profile }, settings] = await Promise.all([
    storageGet(['variants', 'profile']),
    getSettings()
  ]);
  const all = variants || {};
  const activeId = settings.activeVariantId || 'master';
  if (all[activeId] && all[activeId].profile) return normalizeProfile(all[activeId].profile);
  if (profile) return normalizeProfile(profile);
  return null;
}

// ---------------------------------------------------------------------------
// Q&A bank (v3): known + custom answers shared between auto-fill and the
// panel. Entries are normalized through core/qa-bank.js and capped at 200.
// ---------------------------------------------------------------------------

const QA_BANK_CAP = 200;

/** Upsert one entry (by id or normalized key). Returns {id} or {error}. */
async function upsertQaEntry(raw) {
  const label = String((raw && raw.label) || '').trim();
  const answer = String((raw && raw.answer) || '').trim();
  if (!label || !answer) return { error: 'Question and answer are both required.' };

  let norm = null;
  try {
    norm = normalizeQuestion(label);
  } catch (_e) {
    norm = null;
  }
  const key = (norm && norm.key) ||
    'custom_' + label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  const finalLabel = (norm && norm.label) || label;

  const { qaBank } = await storageGet('qaBank');
  let list = Array.isArray(qaBank) ? qaBank.slice() : [];
  const now = new Date().toISOString();
  let existing = raw.id ? list.find((e) => e && e.id === raw.id) : null;
  if (!existing) existing = list.find((e) => e && e.key === key);

  if (existing) {
    existing.label = finalLabel;
    existing.answer = answer;
    existing.updatedAt = now;
    existing.usageCount = existing.usageCount || 0;
    await storageSet({ qaBank: list });
    return { id: existing.id };
  }

  const entry = {
    id: 'q' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    key,
    label: finalLabel,
    answer,
    updatedAt: now,
    usageCount: 0
  };
  list.push(entry);
  if (list.length > QA_BANK_CAP) list = list.slice(list.length - QA_BANK_CAP); // drop oldest
  await storageSet({ qaBank: list });
  return { id: entry.id };
}

// ---------------------------------------------------------------------------
// Vault (v3): AES-GCM(PBKDF2) encrypted credentials. The passphrase lives
// ONLY in this module-level variable — SW sleep = locked; the panel unlocks
// again on demand. The stored shape is {salt, iv, ct} (see core/crypto.js).
// ---------------------------------------------------------------------------

let vaultPassphrase = null; // module-level: lost on SW sleep → locked
let vaultData = null;        // decrypted {credentials:[...]} while unlocked

/** Re-encrypt the in-memory vault data with the held passphrase. */
async function persistVault() {
  const payload = await encryptJson(vaultData, vaultPassphrase);
  await storageSet({ vault: payload });
}

// ---------------------------------------------------------------------------
// Backup / restore / CSV / auto-snapshots (v3)
// ---------------------------------------------------------------------------

/** Full dump for GET_BACKUP + snapshots. NEVER includes settings.aiKey. */
async function buildBackupDump() {
  const { profile, variants, applications, tailorSessions, jobHistory, qaBank, recipes } =
    await storageGet(['profile', 'variants', 'applications', 'tailorSessions', 'jobHistory', 'qaBank', 'recipes']);
  const settings = await getSettings();
  const { aiKey: _neverExported, ...safeSettings } = settings; // the key never leaves the profile
  return {
    profile: profile || null,
    variants: variants || {},
    applications: applications || [],
    tailorSessions: tailorSessions || {},
    jobHistory: jobHistory || [],
    qaBank: qaBank || [],
    recipes: recipes || {},
    settings: safeSettings,
    exportedAt: new Date().toISOString(),
    version: 3
  };
}

/** RFC4180: quote a field when it contains a comma, quote, CR or LF. */
function csvEscape(v) {
  const s = String(v == null ? '' : v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/**
 * Auto-snapshot: called after every SAVE_APPLICATION. When the counter
 * reaches settings.snapshotEvery, the full backup is downloaded — encrypted
 * with the vault key when the vault is unlocked, else as a "_plain" JSON
 * with a warning notification. The counter then resets.
 */
async function maybeSnapshot() {
  try {
    const settings = await getSettings();
    const every = Number(settings.snapshotEvery) > 0 ? Number(settings.snapshotEvery) : 25;
    const { snapshotCount } = await storageGet('snapshotCount');
    const count = (snapshotCount || 0) + 1;
    if (count < every) {
      await storageSet({ snapshotCount: count });
      return;
    }
    await storageSet({ snapshotCount: 0 });

    const dump = await buildBackupDump();
    const stamp = new Date().toISOString().slice(0, 10);
    let json;
    let filename;
    if (vaultPassphrase && vaultData) {
      const encrypted = await encryptJson(dump, vaultPassphrase);
      json = JSON.stringify(encrypted);
      filename = `applypilot-snapshot-${stamp}.json`;
    } else {
      json = JSON.stringify(dump);
      filename = `applypilot-snapshot-${stamp}_plain.json`;
      showBasicNotification(
        'ap-snapshot-warning',
        'ApplyPilot snapshot',
        'Snapshot saved WITHOUT vault encryption (the vault is locked). Store it carefully.'
      );
    }
    const url = bytesToUrl(new TextEncoder().encode(json), 'application/json');
    await chrome.downloads.download({ url, filename, saveAs: false });
  } catch (_e) {
    /* a failed snapshot must never break SAVE_APPLICATION */
  }
}

// ---------------------------------------------------------------------------
// Reminders (v3): a 30-minute alarm scans applications for due follow-ups,
// deadlines and interview-prep check-ins (createdAt + 3 days with no logged
// interview rounds). Each kind fires at most once per application
// (tracked in app.remindersSent).
// ---------------------------------------------------------------------------

const REMINDER_ALARM = 'ap-reminder-tick';
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;

/** Feature-detected basic notification (icon48). */
function showBasicNotification(notifId, title, message) {
  try {
    if (!chrome.notifications || typeof chrome.notifications.create !== 'function') return;
    const iconUrl = typeof chrome.runtime.getURL === 'function'
      ? chrome.runtime.getURL('assets/icon48.png')
      : 'assets/icon48.png';
    const p = chrome.notifications.create(notifId, { type: 'basic', iconUrl, title, message });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch (_e) { /* notifications optional */ }
}

function reminderCopy(kind, app) {
  const what = app.title || 'your application';
  const where = app.company ? ` at ${app.company}` : '';
  if (kind === 'follow-up') return `Time to follow up on ${what}${where}.`;
  if (kind === 'deadline') return `Deadline is due: ${what}${where}.`;
  return `Check in and prep for ${what}${where} — no interview rounds logged yet.`;
}

/** One reminder: notification (app id in the notification id) + panel push. */
function fireReminder(app, kind, at) {
  showBasicNotification(
    `ap-reminder-${app.id}-${kind}`,
    'ApplyPilot reminder',
    reminderCopy(kind, app)
  );
  broadcastToPanel({
    type: 'REMINDER',
    kind,
    appId: app.id,
    company: app.company || '',
    title: app.title || '',
    at
  });
  try {
    console.log('[ApplyPilot] reminder:', redactPII(`${kind} — ${app.title || ''} at ${app.company || ''}`));
  } catch (_e) { /* logging must never throw */ }
}

/** Alarm body: find due-but-unsent reminders across all applications. */
async function processReminders() {
  const { applications } = await storageGet('applications');
  const list = applications || [];
  const now = Date.now();
  let changed = false;
  for (const app of list) {
    if (!app || !app.id) continue;
    const sent = Array.isArray(app.remindersSent) ? app.remindersSent.slice() : [];
    const sentKinds = new Set(sent.map((r) => r && r.kind));

    const due = [];
    if (app.followUpAt && Date.parse(app.followUpAt) <= now) due.push('follow-up');
    if (app.deadlineAt && Date.parse(app.deadlineAt) <= now) due.push('deadline');
    const rounds = Array.isArray(app.interviewRounds) ? app.interviewRounds : [];
    const created = Date.parse(app.createdAt || app.date || '');
    if (!rounds.length && created && (now - created) >= THREE_DAYS_MS) due.push('interview-prep');

    for (const kind of due) {
      if (sentKinds.has(kind)) continue;
      const at = new Date().toISOString();
      sent.push({ at, kind });
      sentKinds.add(kind);
      changed = true;
      fireReminder(app, kind, at);
    }
    if (due.length) app.remindersSent = sent;
  }
  if (changed) await storageSet({ applications: list });
}

// ---------------------------------------------------------------------------
// Companion bridge (v3): an optional local helper app. Fire-and-forget JSON
// POSTs — NEVER any aiKey or vault contents — that fail silently.
// ---------------------------------------------------------------------------

async function postCompanion(settings, payload) {
  const url = settings && settings.companionUrl;
  if (!url) return;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (_e) { /* companion optional — silent fail */ }
}

// ---------------------------------------------------------------------------
// Recipes (v3 teach mode): recorded macros merged per domain, deduped by
// selector, capped at 50 entries per domain.
// ---------------------------------------------------------------------------

async function mergeRecipe(recipe) {
  if (!recipe || !Array.isArray(recipe.entries) || !recipe.entries.length) return null;
  const domain = String(recipe.domain || '').toLowerCase();
  if (!domain) return null;

  const { recipes } = await storageGet('recipes');
  const all = recipes || {};
  const cur = all[domain] || { entries: [], updatedAt: new Date().toISOString() };
  const seen = new Set(cur.entries.map((e) => e && e.selector).filter(Boolean));
  let added = 0;
  for (const e of recipe.entries) {
    if (!e || !e.selector || seen.has(e.selector)) continue;
    cur.entries.push(e); // append; dedupe by selector
    seen.add(e.selector);
    added += 1;
  }
  if (!added && cur.updatedAt) {
    return domain; // nothing new — still confirm the domain to the caller
  }
  cur.entries = cur.entries.slice(-50); // cap 50/domain (keep newest)
  cur.updatedAt = new Date().toISOString();
  all[domain] = cur;
  await storageSet({ recipes: all });
  return domain;
}

/** Recipes recorded for a host ("" → empty recipe book). */
async function recipesForHost(host) {
  if (!host) return {};
  const { recipes } = await storageGet('recipes');
  return (recipes && recipes[host]) || {};
}

// ---------------------------------------------------------------------------
// Optional AI tailoring (OpenAI-compatible chat/completions)
// ---------------------------------------------------------------------------
// v3: the multi-pass pipeline (sanitizer → extractor → rewriter → critic,
// each with a 30s timeout and a per-pass local fallback) lives in
// ./llm-pipeline.js; chatCompletion is imported from there. Only the
// 1-line connectivity probe for the Settings tab stays here.

/** 1-line connectivity probe for the Settings tab. Reports model + latency. */
async function aiTestConnection(settings) {
  const result = await chatCompletion(settings, [
    { role: 'user', content: 'Reply with exactly: ok' }
  ], { maxTokens: 16 });
  return {
    ok: result.ok,
    model: settings.aiModel || '',
    latencyMs: result.latencyMs,
    message: result.ok ? 'AI endpoint responded.' : (result.error || 'AI endpoint did not respond.')
  };
}

/** Re-apply non-dismissed edits of a session onto the original resume. */
function reapplyEdits(originalProfile, edits) {
  const tailored = normalizeProfile(JSON.parse(JSON.stringify(originalProfile)));
  for (const edit of edits) {
    if (edit.status === 'dismissed') continue;
    applyEdit(tailored, edit);
  }
  return tailored;
}

/**
 * Every text the candidate has actually written (bullets, skills, summary,
 * projects, certifications) — the corpus grounding checks metrics against.
 */
function profileTexts(profile) {
  const texts = [];
  if (!profile) return texts;
  if (profile.summary) texts.push(profile.summary);
  for (const s of profile.skills || []) texts.push(String(s));
  for (const e of profile.experience || []) {
    for (const b of e.bullets || []) texts.push(b.text);
  }
  for (const p of profile.projects || []) texts.push(p.description || p.name || '');
  for (const c of profile.certifications || []) texts.push(c.name || '');
  return texts;
}

// ---------------------------------------------------------------------------
// Download / export helpers
// ---------------------------------------------------------------------------

/** Build a fetchable URL from bytes: blob URL preferred, data URL fallback. */
function bytesToUrl(bytes, mime) {
  if (typeof URL.createObjectURL === 'function') {
    return URL.createObjectURL(new Blob([bytes], { type: mime }));
  }
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

function sanitizeFileToken(s) {
  return String(s || '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'resume';
}

/** Chunked base64 (0x8000 per String.fromCharCode batch — avoids stack overflow). */
function bytesToBase64(bytes) {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/**
 * First_Last_Company_Role.docx — name words are title-cased from the
 * profile, company+role come from the tab's job context / session / history,
 * every token is sanitized to [A-Za-z0-9_-] with runs collapsed. Falls back
 * to Tailored_Resume when nothing usable is known.
 */
function buildResumeFilename(profile, job) {
  const clean = (s) => String(s || '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^_+|_+$/g, '');
  const nameWords = String((profile && profile.basics && profile.basics.name) || '')
    .trim().split(/\s+/)
    .filter(Boolean)
    .map((w) => clean(w))
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());

  const parts = [...nameWords];
  const company = clean(job && job.company);
  const role = clean((job && (job.title || job.role)) || '');
  if (company) parts.push(company);
  if (role) parts.push(role);
  if (!parts.length) return 'Tailored_Resume.docx';
  return parts.join('_') + '.docx';
}

// ---------------------------------------------------------------------------
// Page analysis (with lazy content-script injection)
// ---------------------------------------------------------------------------

const CONTENT_FILES = ['content/job-detector.js', 'content/auto-fill.js', 'content/field-overlay.js'];

async function injectContentScripts(tabId) {
  for (const file of CONTENT_FILES) {
    await chrome.scripting.executeScript({ target: { tabId }, files: [file] });
  }
}

async function analyzeActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return { error: 'No active tab.' };
  if (!/^https?:/i.test(tab.url || '')) {
    return { error: 'ApplyPilot can only analyze http(s) pages, not browser-internal pages.' };
  }
  // v3: paused domains are never analyzed (and never injected into, below).
  const settings = await getSettings();
  if (isHostPaused(tab.url, settings.pausedDomains)) {
    return { error: 'This domain is paused in ApplyPilot settings.' };
  }

  const ask = () => chrome.tabs.sendMessage(tab.id, { type: 'JD_SCAN_REQ' });
  let result;
  try {
    result = await ask();
  } catch (_e) {
    // Content script not injected yet (page loaded before install, etc.).
    try {
      await injectContentScripts(tab.id);
      result = await ask();
    } catch (_e2) {
      return { error: 'Could not reach this page. Reload it and try again.' };
    }
  }
  result = result || { type: 'JD_NONE' };
  // On-demand scans feed the same tab-context state machine as passive ones.
  const localJd = result.type === 'JD_DETECTED' && result.jd && result.jd.text
    ? result.jd
    : null;
  const localTitle = String(localJd && localJd.title || '').trim();
  const genericTitle = /^(careers?|jobs?|job openings?|open positions?|opportunities|join us|work with us)(?:\s*[|—-].*)?$/i;
  if (localJd && localTitle && !genericTitle.test(localTitle)) {
    await handleJdDetected(localJd, tab.id);
    return result;
  }

  // AI page reading is only triggered by an explicit Analyze action. Passive
  // page visits stay local and never send page contents to the configured API.
  let page;
  try {
    const injections = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => {
        const roots = Array.from(document.querySelectorAll('main, article, [role="main"]'));
        const textOf = (element) => String(element && (element.innerText || element.textContent) || '').trim();
        const root = roots
          .map((element) => ({ element, text: textOf(element) }))
          .filter((candidate) => candidate.text.length > 250)
          .sort((a, b) => b.text.length - a.text.length)[0];
        const heading = document.querySelector('h1');
        return {
          title: document.title || '',
          heading: textOf(heading).replace(/\s+/g, ' ').slice(0, 300),
          text: (root ? root.text : textOf(document.body)).slice(0, 20000),
          url: location.href
        };
      }
    });
    page = (injections || [])
      .map((injection) => injection && injection.result)
      .filter((candidate) => candidate && typeof candidate.text === 'string' && candidate.text.length > 250)
      .sort((a, b) => b.text.length - a.text.length)[0];
  } catch (_e) {
    return { type: 'JD_NONE', error: 'Could not read this page for AI detection.' };
  }

  const aiResult = await detectJobFromPage(settings, page || {}, (stage, detail) => {
    broadcastToPanel({ type: 'AI_PROGRESS', task: 'detection', stage, detail, tabId: tab.id });
  });
  if (aiResult.jd) {
    await handleJdDetected(aiResult.jd, tab.id);
    return { type: 'JD_DETECTED', jd: aiResult.jd, detectionMethod: 'ai' };
  }
  if (localJd) {
    await handleJdDetected(localJd, tab.id);
    return { ...result, aiError: aiResult.error };
  }
  return {
    type: 'JD_NONE',
    aiError: aiResult.error || 'AI did not identify a job posting on this page.'
  };
}

// ---------------------------------------------------------------------------
// Fit score
// ---------------------------------------------------------------------------

function fitScore(profile, jdText) {
  const analysis = analyzeJD(jdText);
  const own = new Set(profile.skills.map((s) => s.toLowerCase()));
  const matched = [];
  const gaps = [];
  for (const skill of analysis.skills) {
    if (own.has(skill.toLowerCase())) matched.push(skill);
    else gaps.push(skill);
  }
  const total = matched.length + gaps.length;
  return {
    fit: total ? Math.round((matched.length / total) * 100) : 0,
    matched,
    gaps
  };
}

// ---------------------------------------------------------------------------
// Message router
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// v3.1 guided flow state: per-tab aggregated field snapshots + submit times.
// Maps survive until the SW sleeps; the panel re-polls GUIDE_GET_FIELDS on
// focus and the content scripts re-report on every change, so a cold SW
// heals itself within one interaction.
// ---------------------------------------------------------------------------

const guideFields = new Map(); // tabId -> { fields:[], captcha:[], at }
const guideSubmits = new Map(); // tabId -> ts of last submit click

/** Merge a frame's snapshot into the tab's aggregate + push to the panel. */
function handleGuideFieldsChanged(msg, sender) {
  try {
    const tabId = sender && sender.tab ? sender.tab.id : null;
    if (tabId == null) return;
    const frameId = (sender && sender.frameId) || 0;
    const prev = guideFields.get(tabId) || { frames: {}, captcha: [] };
    prev.frames = prev.frames || {};
    prev.frames[frameId] = Array.isArray(msg.fields) ? msg.fields : [];
    const captcha = Array.isArray(msg.captcha) ? msg.captcha : [];
    if (msg.frameTop) prev.captcha = captcha; // top frame owns the CAPTCHA view
    const fields = [];
    Object.keys(prev.frames).forEach((fid) => {
      fields.push(...prev.frames[fid]);
    });
    prev.fields = fields;
    prev.at = Date.now();
    guideFields.set(tabId, { fields: prev.fields, captcha: prev.captcha, at: prev.at });
    // keep the raw frames bookkeeping off the wire
    const snap = guideFields.get(tabId);
    broadcastToPanel({
      type: 'GUIDE_FIELDS_UPDATED',
      tabId,
      fields: snap.fields,
      captcha: snap.captcha
    });
  } catch (_e) { /* never break the SW for a broadcast */ }
}

// Drop guide caches when a tab goes away or navigates (fresh page = fresh form).
chrome.tabs.onRemoved?.addListener?.((tabId) => {
  guideFields.delete(tabId);
  guideSubmits.delete(tabId);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // ---- Notification messages (content script -> SW, no response expected) ----
  switch (msg && msg.type) {
    case 'JD_DETECTED': {
      // Store per-tab context (survives same-tab navigation) + history entry.
      handleJdDetected(msg.jd || null, sender && sender.tab ? sender.tab.id : null);
      return false; // handled asynchronously, no response
    }
    case 'JD_NONE': {
      // A page without a JD does NOT clear the tab's stored job context
      // (that is the whole point: job page → application form). Only
      // recompute the badge from the stored state.
      updateBadgeForTab(sender && sender.tab ? sender.tab.id : null);
      return false;
    }
    case 'FORM_DETECTED': {
      const formTabId = sender && sender.tab ? sender.tab.id : null;
      if (formTabId != null && msg.fieldCount) {
        tabForms.set(formTabId, { fieldCount: Number(msg.fieldCount) || 0, at: Date.now() });
        persistTabContexts(); // v3.0.1: form state survives SW sleep too
        updateBadgeForTab(formTabId); // JD badge takes precedence
        broadcastTabUpdate(formTabId, null);
      }
      return false;
    }
    case 'AUTOFILL_PROGRESS':
    case 'AUTOFILL_DONE':
    case 'AUTOFILL_BLOCKED':
      // Relay to the popup (if open) so it can show live progress.
      try {
        chrome.runtime.sendMessage(msg).catch(() => {});
      } catch (_e) { /* popup closed — ignore */ }
      return false;
    case 'GUIDE_FIELDS_CHANGED': {
      // v3.1 guided flow: a frame's field snapshot — aggregate per tab and
      // push GUIDE_FIELDS_UPDATED to the side panel.
      handleGuideFieldsChanged(msg, sender);
      return false;
    }
    case 'GUIDE_SUBMIT_CLICKED': {
      const sTabId = sender && sender.tab ? sender.tab.id : null;
      if (sTabId != null) {
        guideSubmits.set(sTabId, Date.now());
        try {
          broadcastToPanel({ type: 'GUIDE_SUBMIT_CLICKED', tabId: sTabId });
        } catch (_e) { /* panel closed */ }
      }
      return false;
    }
    case 'GUIDE_APPLIED': {
      const aTabId = sender && sender.tab ? sender.tab.id : null;
      try {
        broadcastToPanel({ type: 'GUIDE_APPLIED', tabId: aTabId });
      } catch (_e) { /* panel closed */ }
      return false;
    }
    case 'TEACH_RECORDED': {
      // v3 teach mode: merge the recorded recipe per domain, then tell the
      // panel (RECIPE_SAVED) so it can refresh its recipe list.
      const recipe = msg.recipe || null;
      mergeRecipe(recipe)
        .then((domain) => {
          if (domain) {
            try {
              broadcastToPanel({ type: 'RECIPE_SAVED', domain });
            } catch (_e) { /* panel closed */ }
          }
        })
        .catch(() => {});
      return false; // handled asynchronously, no response
    }
    case 'FORM_FIELD_CORRECTED': {
      // v3 form memory: the user corrected a field — surface it to the panel
      // (the in-page Save button sends SAVE_QA_ENTRY_FROM_FIELD separately).
      try {
        broadcastToPanel(msg);
      } catch (_e) { /* panel closed */ }
      return false;
    }
    default:
      break;
  }

  // ---- Request/response messages (UI -> SW) ---------------------------------
  handleMessage(msg, sender)
    .then((resp) => sendResponse(resp ?? { ok: true }))
    .catch((err) => sendResponse({ error: String(err && err.message ? err.message : err) }));
  return true; // async response
});

async function handleMessage(msg, sender) {
  switch (msg && msg.type) {
    // ---------------- Contract messages ----------------
    case 'GET_STATE': {
      const [{ profile, applications }, settings] = await Promise.all([
        storageGet(['profile', 'applications']),
        getSettings()
      ]);
      const quotaState = await getQuotaState(settings);
      return {
        profile: profile || null,
        applications: applications || [],
        settings,
        quotaUsed: quotaState.used
      };
    }

    case 'SAVE_PROFILE': {
      // v3: the `profile` key and the master variant stay mirrored.
      await writeProfile(normalizeProfile(msg.profile));
      return { ok: true };
    }

    case 'SAVE_SETTINGS': {
      const current = await getSettings();
      await storageSet({ settings: { ...current, ...(msg.settings || {}) } });
      return { ok: true };
    }

    case 'ANALYZE_JD': {
      return analyzeJD(String(msg.jdText || ''));
    }

    case 'TAILOR': {
      const settings = await getSettings();
      const quotaState = await getQuotaState(settings);
      const limit = settings.quotaLimit;
      if (limit !== Infinity && quotaState.used >= limit) {
        return { error: 'Weekly free tailoring quota used up (free plan resets every Monday).' };
      }

      // v3 source resume: explicit variantId > active variant > master.
      const { variants, profile: storedProfile } = await storageGet(['variants', 'profile']);
      const allVariants = variants || {};
      const variantId =
        (msg.variantId && allVariants[msg.variantId] && msg.variantId) ||
        (allVariants[settings.activeVariantId] && settings.activeVariantId) ||
        null;
      let profile = null;
      if (variantId) profile = normalizeProfile(allVariants[variantId].profile);
      else if (storedProfile) profile = normalizeProfile(storedProfile);
      if (!profile) return { error: 'No resume saved yet. Import your resume first.' };

      const jdText = String(msg.jdText || '');
      const analysis = analyzeJD(jdText);

      // v3: multi-pass LLM pipeline (extractor → rewriter → critic), each
      // pass falling back locally on failure — sanitizeJDForLLM protects
      // every JD that goes to the wire (see ./llm-pipeline.js).
      const { edits, passes, engine } = await runTailorPipeline({
        settings,
        profile,
        jdText,
        onProgress: (stage, detail) => {
          broadcastToPanel({ type: 'AI_PROGRESS', task: 'tailor', stage, detail });
        }
      });

      // v3.1 guided flow: "Max fit" OFF = light keyword alignment only
      // (add-keyword / summary edits); ON = deep bullet rewrites too.
      let pipelineEdits = edits;
      if (msg.maxFit === false && Array.isArray(edits)) {
        pipelineEdits = edits.filter((ed) => ed && (ed.type === 'add-keyword' || ed.type === 'summary'));
      }

      // Grounding on BOTH engines: source chips + needs-verification flags.
      let grounded = pipelineEdits;
      try {
        grounded = addSources(edits, profile) || edits;
      } catch (_e) { /* grounding is enrichment, never fatal */ }
      const originals = profileTexts(profile);
      for (const e of grounded) {
        try {
          e.needsVerification = needsVerification(e.newText, [e.oldText, ...originals]);
        } catch (_e2) {
          e.needsVerification = false;
        }
      }

      const tailoredResume = reapplyEdits(profile, grounded);

      // v3 JD scan + dealbreaker alerts (scanner failures degrade gracefully).
      let scan;
      try {
        scan = scanJD(jdText);
      } catch (_e) {
        scan = { mustHaves: [], niceToHaves: [], redFlags: [] };
      }
      let dealbreakerAlerts = [];
      try {
        dealbreakerAlerts = (checkDealbreakers(scan, settings.dealbreakers || DEFAULT_SETTINGS.dealbreakers) || {}).triggered || [];
      } catch (_e) { /* rules are optional enrichment */ }
      const jdScan = { ...scan, dealbreakers: dealbreakerAlerts };

      const sessionId = 's' + Date.now();
      const { tailorSessions } = await storageGet('tailorSessions');
      const sessions = tailorSessions || {};
      sessions[sessionId] = {
        id: sessionId,
        jobTitle: analysis.title,
        company: analysis.company,
        url: '',
        jdText,
        jdAnalysis: analysis,
        originalResume: profile,
        edits: grounded,
        tailoredResume,
        createdAt: new Date().toISOString(),
        quotaWeek: quotaState.week,
        variantId: variantId || 'master'
      };
      await storageSet({ tailorSessions: sessions });
      await incrementQuota();

      return { sessionId, edits: grounded, tailoredResume, passes, engine, jdScan };
    }

    case 'SET_EDIT_STATUS': {
      const { tailorSessions } = await storageGet('tailorSessions');
      const session = (tailorSessions || {})[msg.sessionId];
      if (!session) return { error: 'Unknown session.' };
      const edit = session.edits.find((e) => e.id === msg.editId);
      if (!edit) return { error: 'Unknown edit.' };
      edit.status = ['pending', 'kept', 'dismissed'].includes(msg.status) ? msg.status : edit.status;
      session.tailoredResume = reapplyEdits(session.originalResume, session.edits);
      await storageSet({ tailorSessions: tailorSessions });
      return { tailoredResume: session.tailoredResume };
    }

    case 'SCORE_ATS': {
      const { profile } = await storageGet('profile');
      if (!profile) return { error: 'No resume saved yet.' };
      return scoreATS(profile);
    }

    case 'APPLY_EDIT_FIX': {
      const { profile } = await storageGet('profile');
      if (!profile) return { error: 'No resume saved yet.' };
      const { issues } = scoreATS(profile);
      const issue = issues.find((i) => i.id === msg.fixId);
      if (!issue || !issue.fix) return { error: 'Unknown fix.' };
      const fixed = normalizeProfile(issue.fix.apply(profile));
      await writeProfile(fixed); // v3: keep variants.master mirrored
      return { score: scoreATS(fixed).score };
    }

    case 'SAVE_APPLICATION': {
      const { applications, jobHistory } = await storageGet(['applications', 'jobHistory']);
      const list = applications || [];
      const raw = msg.app || {};
      const app = {
        id: raw.id || 'a' + Date.now(),
        sessionId: raw.sessionId || '',
        company: raw.company || '',
        title: raw.title || '',
        url: raw.url || '',
        date: raw.date || new Date().toISOString().slice(0, 10),
        status: raw.status || 'saved',
        // v3 tracker fields (defaults keep old entries shape-compatible).
        createdAt: raw.createdAt || new Date().toISOString(),
        contacts: Array.isArray(raw.contacts) ? raw.contacts : [],
        interviewRounds: Array.isArray(raw.interviewRounds) ? raw.interviewRounds : [],
        remindersSent: Array.isArray(raw.remindersSent) ? raw.remindersSent : [],
        notes: raw.notes || ''
      };
      if (raw.followUpAt) app.followUpAt = raw.followUpAt;
      if (raw.deadlineAt) app.deadlineAt = raw.deadlineAt;

      // v3 dedup warning: the panel asks "Already applied via X on DATE —
      // save anyway?" using this response; saving is never blocked.
      let duplicate = null;
      try {
        const dup = findDuplicate(app, list, jobHistory || []);
        if (dup && dup.matchType) duplicate = { matchType: dup.matchType, match: dup.match };
      } catch (_e) { /* dedup is advisory only */ }

      list.push(app);
      await storageSet({ applications: list });

      // v3: auto-snapshot counter + companion bridge (both best-effort).
      await maybeSnapshot();
      postCompanion(await getSettings(), {
        type: 'application_saved',
        app: { company: app.company, title: app.title, status: app.status, date: app.date, url: app.url }
      });

      return { ok: true, duplicate };
    }

    case 'UPDATE_APPLICATION': {
      const { applications } = await storageGet('applications');
      const list = applications || [];
      const idx = list.findIndex((a) => a.id === msg.id);
      if (idx === -1) return { error: 'Unknown application.' };
      list[idx] = { ...list[idx], ...(msg.patch || {}) };
      await storageSet({ applications: list });
      return { ok: true };
    }

    case 'ANALYZE_PAGE_REQ': {
      return analyzeActiveTab();
    }

    case 'AUTOFILL_START': {
      const settings = await getSettings();
      if (settings.autoFillEnabled === false) {
        return { error: 'Auto-fill is disabled in settings.' };
      }
      const { tailorSessions, qaBank } = await storageGet(['tailorSessions', 'qaBank']);
      const session = msg.sessionId ? (tailorSessions || {})[msg.sessionId] : null;
      // v3: without a session the ACTIVE VARIANT resume is used.
      const resume = session ? session.tailoredResume : await getActiveProfile();
      if (!resume) return { error: 'No resume saved yet. Import your resume first.' };

      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id) return { error: 'No active tab.' };
      if (!/^https?:/i.test(tab.url || '')) {
        return { error: 'Auto-fill only works on http(s) pages.' };
      }
      // v3: paused domains are never auto-filled.
      if (isHostPaused(tab.url, settings.pausedDomains)) {
        return { error: 'This domain is paused in ApplyPilot settings.' };
      }

      // Attach the tab's job context (may be null — auto-fill never guesses).
      // v3.0.1: resolves through the session-persisted contexts so the JD
      // detected on the job page still applies on the external form page.
      const jobContext = (await getJobContextForTab(tab.id, tab.url)) || null;
      if (jobContext) {
        jobContext.sessionId = msg.sessionId || null;
        persistTabContexts(); // sessionId mutation must survive SW sleep
      }
      // v3: teach-mode recipes for this host + the Q&A bank snapshot ride along.
      const recipes = await recipesForHost(hostOf(tab.url));
      const payload = {
        type: 'AUTOFILL_RUN',
        profile: resume,
        sessionId: msg.sessionId || '',
        jobContext,
        recipes,
        qaBank: Array.isArray(qaBank) ? qaBank : []
      };

      try {
        return await chrome.tabs.sendMessage(tab.id, payload);
      } catch (_e) {
        try {
          await injectContentScripts(tab.id);
          return await chrome.tabs.sendMessage(tab.id, payload);
        } catch (_e2) {
          return { error: 'Could not reach this page. Reload it and try again.' };
        }
      }
    }

    case 'FIT_SCORE': {
      // v3.1: msg.profile (a tailored resume from a session) lets the guided
      // flow compute the projected score — computed locally, nothing leaves
      // the browser.
      const resume = msg.profile || (await storageGet('profile')).profile;
      if (!resume) return { error: 'No resume saved yet.' };
      return fitScore(normalizeProfile(resume), String(msg.jdText || ''));
    }

    // ---------------- Contract additions ----------------
    case 'IMPORT_RESUME_TEXT': {
      const parsed = parseResumeText(String(msg.text || ''));
      const { profile: existingRaw } = await storageGet('profile');
      const existing = existingRaw ? normalizeProfile(existingRaw) : null;

      let merged;
      if (existing) {
        // Merge: parsed values win where non-empty, existing fills the gaps.
        merged = normalizeProfile({
          basics: {
            name: parsed.basics.name || existing.basics.name,
            email: parsed.basics.email || existing.basics.email,
            phone: parsed.basics.phone || existing.basics.phone,
            location: parsed.basics.location || existing.basics.location,
            links: parsed.basics.links.length ? parsed.basics.links : existing.basics.links
          },
          summary: parsed.summary || existing.summary,
          skills: Array.from(new Set([...existing.skills, ...parsed.skills])),
          experience: parsed.experience.length ? parsed.experience : existing.experience,
          education: parsed.education.length ? parsed.education : existing.education,
          projects: parsed.projects.length ? parsed.projects : existing.projects,
          certifications: parsed.certifications.length ? parsed.certifications : existing.certifications
        });
      } else {
        merged = parsed;
      }
      await writeProfile(merged); // v3: keep variants.master mirrored
      return { ok: true, profile: merged };
    }

    case 'EXPORT_DOCX': {
      const { profile, tailorSessions } = await storageGet(['profile', 'tailorSessions']);
      const session = msg.sessionId ? (tailorSessions || {})[msg.sessionId] : null;
      const resume = session ? session.tailoredResume : profile;
      if (!resume) return { error: 'No resume to export.' };

      const bytes = buildDocx(normalizeProfile(resume));
      const name = sanitizeFileToken(resume.basics?.name);
      const job = sanitizeFileToken(session?.jobTitle || 'resume');
      const url = bytesToUrl(bytes, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      await chrome.downloads.download({
        url,
        filename: `ApplyPilot_${name}_${job}.docx`,
        saveAs: true
      });
      return { ok: true };
    }

    case 'EXPORT_PDF': {
      const [{ profile, tailorSessions }, settings] = await Promise.all([
        storageGet(['profile', 'tailorSessions']),
        getSettings()
      ]);
      const session = msg.sessionId ? (tailorSessions || {})[msg.sessionId] : null;
      const resume = session ? session.tailoredResume : profile;
      if (!resume) return { error: 'No resume to export.' };

      const html = buildPrintHtml(normalizeProfile(resume), settings.defaultTemplate || 'clean');
      const url = bytesToUrl(new TextEncoder().encode(html), 'text/html');
      await chrome.tabs.create({ url });
      return { ok: true };
    }

    case 'GET_DIFF': {
      const { tailorSessions } = await storageGet('tailorSessions');
      const session = (tailorSessions || {})[msg.sessionId];
      if (!session) return { error: 'Unknown session.' };
      return {
        diff: diffResumes(session.originalResume, session.tailoredResume)
      };
    }

    case 'AI_TEST': {
      const settings = await getSettings();
      if (!settings.aiEndpoint) {
        return {
          ok: false,
          model: settings.aiModel || '',
          latencyMs: 0,
          message: 'No AI endpoint configured.'
        };
      }
      if (!settings.aiKey && !isLocalAiEndpoint(settings.aiEndpoint)) {
        return {
          ok: false,
          model: settings.aiModel || '',
          latencyMs: 0,
          message: 'An API key is required for remote AI endpoints.'
        };
      }
      return aiTestConnection(settings);
    }

    case 'PROJECTION': {
      const { profile } = await storageGet('profile');
      if (!profile) return { error: 'No resume saved yet.' };
      return { score: projectedScore(profile, msg.issueIds || []) };
    }

    // ---------------- v3: harvest all open tabs (§Service worker 2) ----------
    case 'HARVEST_TABS': {
      const settings = await getSettings();
      const profile = await getActiveProfile();
      if (!profile) return { error: 'No resume saved yet. Import your resume first.' };

      const { applications, jobHistory } = await storageGet(['applications', 'jobHistory']);
      let tabs = [];
      try {
        tabs = await chrome.tabs.query({});
      } catch (_e) {
        return { error: 'Could not enumerate tabs.' };
      }

      // http(s) only, skip paused hosts, skip the panel's own extension page.
      // Capped at 30; scanned sequentially with a small delay and WITHOUT
      // ever focusing a tab (no chrome.tabs.update/activate anywhere here).
      const candidates = tabs
        .filter((t) => t && t.id != null && /^https?:/i.test(t.url || ''))
        .filter((t) => !isHostPaused(t.url, settings.pausedDomains))
        .slice(0, 30);

      const results = [];
      const failed = [];
      for (const tab of candidates) {
        const url = tab.url || '';
        let result = null;
        try {
          result = await chrome.tabs.sendMessage(tab.id, { type: 'JD_SCAN_REQ' });
        } catch (_e) {
          // Content script not injected yet — lazy-inject then retry once.
          try {
            await injectContentScripts(tab.id);
            result = await chrome.tabs.sendMessage(tab.id, { type: 'JD_SCAN_REQ' });
          } catch (_e2) {
            failed.push({ tabId: tab.id, reason: 'unreachable (reload the tab?)' });
            continue;
          }
        }
        result = result || { type: 'JD_NONE' };
        if (result.type !== 'JD_DETECTED' || !result.jd || !result.jd.text) {
          failed.push({ tabId: tab.id, reason: 'no job description found' });
          continue;
        }

        const jd = result.jd;
        const analysis = analyzeJD(jd.text || '');
        const { fit, gaps } = fitScore(profile, jd.text || '');
        let duplicateOf = null;
        try {
          const dup = findDuplicate(
            { url: jd.url || url, company: jd.company, title: jd.title },
            applications || [],
            jobHistory || []
          );
          if (dup && dup.matchType) duplicateOf = { matchType: dup.matchType, match: dup.match };
        } catch (_e) { /* advisory only */ }
        const scan = scanJdSafe(jd.text, jd.jdJsonLd);

        // Merge into the visited-jobs history (existing persistence path).
        await persistJobHistory(jd, { scan, jdJsonLd: jd.jdJsonLd || null });

        results.push({
          tabId: tab.id,
          url: jd.url || url,
          title: jd.title || analysis.title || '',
          company: jd.company || analysis.company || '',
          jd,
          analysis,
          fit,
          gaps,
          duplicateOf,
          scan
        });
        await new Promise((r) => setTimeout(r, 120)); // sequential, gentle
      }
      results.sort((a, b) => (b.fit || 0) - (a.fit || 0)); // ranked by fit desc

      // Companion bridge: minimal summary, no aiKey, no vault — fire-and-forget.
      postCompanion(settings, {
        type: 'harvest_done',
        results: results.map((r) => ({ title: r.title, company: r.company, url: r.url, fit: r.fit }))
      });

      return { results, failed };
    }

    // ---------------- v3: variants (§6) ---------------------------------------
    case 'GET_VARIANTS': {
      const settings = await getSettings();
      const { variants } = await storageGet('variants');
      const list = Object.values(variants || {})
        .filter(Boolean)
        .map((v) => ({
          id: v.id,
          name: v.name || v.id,
          hasProfile: Boolean(
            v.profile &&
            (((v.profile.skills || []).length) ||
             ((v.profile.experience || []).length) ||
             (v.profile.basics && v.profile.basics.name))
          )
        }))
        .sort((a, b) => (a.id === 'master' ? -1 : b.id === 'master' ? 1 : 0));
      return { variants: list, activeVariantId: settings.activeVariantId || 'master' };
    }

    case 'SAVE_VARIANT': {
      if (!msg.id || typeof msg.id !== 'string') return { error: 'Variant id required.' };
      const { variants } = await storageGet('variants');
      const all = variants || {};
      const existing = all[msg.id];
      const name = String(msg.name || (existing && existing.name) || msg.id);
      const profile = msg.profile ? normalizeProfile(msg.profile) : (existing && existing.profile) || null;
      if (!profile) return { error: 'Variant profile required.' };
      all[msg.id] = { id: msg.id, name, profile };
      if (msg.id === 'master') {
        // master mirrors the classic `profile` key.
        await storageSet({ variants: all, profile });
      } else {
        await storageSet({ variants: all });
      }
      return { ok: true };
    }

    case 'DELETE_VARIANT': {
      if (msg.id === 'master') return { error: 'The master variant cannot be deleted.' };
      const { variants } = await storageGet('variants');
      const all = variants || {};
      if (!all[msg.id]) return { error: 'Unknown variant.' };
      delete all[msg.id];
      const patch = { variants: all };
      const settings = await getSettings();
      if ((settings.activeVariantId || 'master') === msg.id) {
        patch.settings = { ...settings, activeVariantId: 'master' };
      }
      await storageSet(patch);
      return { ok: true };
    }

    case 'SET_ACTIVE_VARIANT': {
      const { variants } = await storageGet('variants');
      const all = variants || {};
      if (!all[msg.id]) return { error: 'Unknown variant.' };
      const settings = await getSettings();
      const patch = { settings: { ...settings, activeVariantId: msg.id } };
      if (msg.id === 'master' && all.master && all.master.profile) {
        // Master ↔ `profile` mirror stays exact when switching back to it.
        patch.profile = all.master.profile;
      }
      await storageSet(patch);
      return { ok: true };
    }

    // ---------------- v3: Q&A bank (§7) --------------------------------------
    case 'GET_QA_BANK': {
      const { qaBank } = await storageGet('qaBank');
      return { entries: Array.isArray(qaBank) ? qaBank : [] };
    }

    case 'SAVE_QA_ENTRY':
    case 'SAVE_QA_ENTRY_FROM_FIELD': {
      // From the field: {label, value}; from the panel: {entry:{label,answer}}.
      const raw = msg.type === 'SAVE_QA_ENTRY_FROM_FIELD'
        ? { label: msg.label, answer: msg.value }
        : (msg.entry || {});
      const saved = await upsertQaEntry(raw);
      return saved.error ? saved : { ok: true, id: saved.id };
    }

    case 'DELETE_QA_ENTRY': {
      const { qaBank } = await storageGet('qaBank');
      const list = (Array.isArray(qaBank) ? qaBank : []).filter((e) => e && e.id !== msg.id);
      await storageSet({ qaBank: list });
      return { ok: true };
    }

    // ---------------- v3: vault (§4) ------------------------------------------
    case 'VAULT_STATUS': {
      const { vault } = await storageGet('vault');
      return {
        initialized: Boolean(vault),
        unlocked: Boolean(vaultPassphrase && vaultData),
        credentials: (vaultPassphrase && vaultData && Array.isArray(vaultData.credentials))
          ? vaultData.credentials
          : []
      };
    }

    case 'VAULT_INIT': {
      const { vault } = await storageGet('vault');
      if (vault) return { ok: false, error: 'Vault already initialized.' };
      const passphrase = String(msg.passphrase || '');
      if (!passphrase) return { ok: false, error: 'Passphrase required.' };
      try {
        vaultData = { credentials: [] };
        vaultPassphrase = passphrase;
        await persistVault();
        return { ok: true };
      } catch (_e) {
        vaultPassphrase = null;
        vaultData = null;
        return { ok: false, error: 'Vault initialization failed.' };
      }
    }

    case 'VAULT_UNLOCK': {
      const { vault } = await storageGet('vault');
      if (!vault) return { ok: false, error: 'Vault is not initialized.' };
      try {
        vaultData = await decryptJson(vault, String(msg.passphrase || ''));
        vaultPassphrase = String(msg.passphrase || '');
        return { ok: true, credentials: (vaultData && vaultData.credentials) || [] };
      } catch (_e) {
        vaultPassphrase = null; // wrong passphrase → stays locked
        vaultData = null;
        return { ok: false, error: 'Wrong passphrase.' };
      }
    }

    case 'VAULT_LOCK': {
      // SW sleep also locks; the panel re-unlocks with the passphrase.
      vaultPassphrase = null;
      vaultData = null;
      return { ok: true };
    }

    case 'VAULT_ADD_CRED': {
      if (!vaultPassphrase || !vaultData) return { ok: false, error: 'Vault is locked.' };
      const cred = msg.cred || {};
      const entry = {
        id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        site: String(cred.site || ''),
        url: String(cred.url || ''),
        emailAlias: String(cred.emailAlias || ''),
        password: String(cred.password || ''),
        securityAnswers: Array.isArray(cred.securityAnswers) ? cred.securityAnswers : [],
        createdAt: new Date().toISOString()
      };
      vaultData.credentials = [...(vaultData.credentials || []), entry];
      try {
        await persistVault();
      } catch (_e) {
        return { ok: false, error: 'Vault write failed.' };
      }
      return { ok: true, id: entry.id };
    }

    case 'VAULT_DELETE_CRED': {
      if (!vaultPassphrase || !vaultData) return { ok: false, error: 'Vault is locked.' };
      vaultData.credentials = (vaultData.credentials || []).filter((c) => c && c.id !== msg.id);
      try {
        await persistVault();
      } catch (_e) {
        return { ok: false, error: 'Vault write failed.' };
      }
      return { ok: true };
    }

    // ---------------- v3: credential generation (signup helper) ----------------
    case 'GEN_CREDENTIALS': {
      const company = String(msg.company || '');
      // Alias from the active variant's email; fall back to the master email.
      const activeP = await getActiveProfile();
      let email = (activeP && activeP.basics && activeP.basics.email) || '';
      if (!email) {
        const { profile: master } = await storageGet('profile');
        email = (master && master.basics && master.basics.email) || '';
      }
      if (!email) return { ok: false, error: 'No email in your resume — add one before generating aliases.' };

      let emailAlias;
      let password;
      try {
        emailAlias = generateAlias(email, company);
        password = generatePassword();
      } catch (_e) {
        return { ok: false, error: 'Credential generation failed.' };
      }

      // Auto-store when the vault happens to be unlocked (never blocks).
      let stored = false;
      let id = null;
      if (vaultPassphrase && vaultData) {
        try {
          const res = await handleMessage({ type: 'VAULT_ADD_CRED', cred: { site: company, emailAlias, password } }, sender);
          if (res && res.ok) {
            stored = true;
            id = res.id;
          }
        } catch (_e) { /* auto-store is best-effort */ }
      }
      return { ok: true, emailAlias, password, stored, id };
    }

    // ---------------- v3: backup / restore / CSV (§5) -------------------------
    case 'GET_BACKUP': {
      return buildBackupDump();
    }

    case 'RESTORE_BACKUP': {
      let dump = msg.json;
      if (typeof dump === 'string') {
        try {
          dump = JSON.parse(dump);
        } catch (_e) {
          return { ok: false, errors: ['Invalid JSON.'] };
        }
      }
      if (!dump || typeof dump !== 'object' || Array.isArray(dump)) {
        return { ok: false, errors: ['Backup must be a JSON object.'] };
      }

      const counts = {};
      const errors = [];
      const skip = (key, why) => errors.push(`${key} skipped: ${why}`);

      // profile (singleton — restored when plausible)
      try {
        if (dump.profile && typeof dump.profile === 'object' && dump.profile.basics) {
          await writeProfile(normalizeProfile(dump.profile));
          counts.profile = 1;
        } else if ('profile' in dump && dump.profile != null) {
          skip('profile', 'not a resume object');
        }
      } catch (_e) {
        skip('profile', 'invalid shape');
      }

      // variants — merge by id, existing local entries win
      try {
        if (dump.variants && typeof dump.variants === 'object' && !Array.isArray(dump.variants)) {
          const { variants } = await storageGet('variants');
          const all = variants || {};
          let added = 0;
          for (const [id, v] of Object.entries(dump.variants)) {
            if (!id || !v || typeof v !== 'object' || !v.profile) continue;
            if (all[id]) continue;
            all[id] = { id, name: v.name || id, profile: normalizeProfile(v.profile) };
            added += 1;
          }
          await storageSet({ variants: all });
          counts.variants = added;
        } else if (dump.variants != null) {
          skip('variants', 'expected an object map');
        }
      } catch (_e) {
        skip('variants', 'invalid shape');
      }

      // applications — merge by id, add only missing
      try {
        if (Array.isArray(dump.applications)) {
          const { applications } = await storageGet('applications');
          const list = applications || [];
          const have = new Set(list.map((a) => a && a.id));
          let added = 0;
          for (const a of dump.applications) {
            if (!a || typeof a !== 'object' || !a.id || have.has(a.id)) continue;
            list.push(a);
            have.add(a.id);
            added += 1;
          }
          await storageSet({ applications: list });
          counts.applications = added;
        } else if (dump.applications != null) {
          skip('applications', 'expected an array');
        }
      } catch (_e) {
        skip('applications', 'invalid shape');
      }

      // tailorSessions — merge by sessionId, add only missing
      try {
        if (dump.tailorSessions && typeof dump.tailorSessions === 'object' && !Array.isArray(dump.tailorSessions)) {
          const { tailorSessions } = await storageGet('tailorSessions');
          const sessions = tailorSessions || {};
          let added = 0;
          for (const [sid, s] of Object.entries(dump.tailorSessions)) {
            if (!sid || !s || typeof s !== 'object' || sessions[sid]) continue;
            sessions[sid] = s;
            added += 1;
          }
          await storageSet({ tailorSessions: sessions });
          counts.tailorSessions = added;
        } else if (dump.tailorSessions != null) {
          skip('tailorSessions', 'expected an object map');
        }
      } catch (_e) {
        skip('tailorSessions', 'invalid shape');
      }

      // jobHistory — merge by normalized url, add only missing, cap 200
      try {
        if (Array.isArray(dump.jobHistory)) {
          const { jobHistory } = await storageGet('jobHistory');
          const list = jobHistory || [];
          const have = new Set(list.map((j) => j && j.url).filter(Boolean));
          let added = 0;
          for (const j of dump.jobHistory) {
            if (!j || typeof j !== 'object' || !j.url) continue;
            const norm = normalizeHistoryUrl(j.url);
            if (!norm || have.has(norm)) continue;
            list.push({ ...j, url: norm });
            have.add(norm);
            added += 1;
          }
          list.sort((a, b) => new Date(b.lastSeen || 0) - new Date(a.lastSeen || 0));
          if (list.length > HISTORY_CAP) list.length = HISTORY_CAP;
          await storageSet({ jobHistory: list });
          counts.jobHistory = added;
        } else if (dump.jobHistory != null) {
          skip('jobHistory', 'expected an array');
        }
      } catch (_e) {
        skip('jobHistory', 'invalid shape');
      }

      // qaBank — merge by key, add only missing, cap 200
      try {
        if (Array.isArray(dump.qaBank)) {
          const { qaBank } = await storageGet('qaBank');
          const list = Array.isArray(qaBank) ? qaBank : [];
          const have = new Set(list.map((e) => e && e.key).filter(Boolean));
          let added = 0;
          for (const e of dump.qaBank) {
            if (!e || typeof e !== 'object' || !e.key || !e.answer || have.has(e.key)) continue;
            list.push(e);
            have.add(e.key);
            added += 1;
          }
          const capped = list.slice(Math.max(0, list.length - QA_BANK_CAP));
          await storageSet({ qaBank: capped });
          counts.qaBank = added;
        } else if (dump.qaBank != null) {
          skip('qaBank', 'expected an array');
        }
      } catch (_e) {
        skip('qaBank', 'invalid shape');
      }

      // recipes — union entries per domain, dedupe by selector, cap 50/domain
      try {
        if (dump.recipes && typeof dump.recipes === 'object' && !Array.isArray(dump.recipes)) {
          const { recipes } = await storageGet('recipes');
          const all = recipes || {};
          let added = 0;
          for (const [domain, r] of Object.entries(dump.recipes)) {
            if (!domain || !r || !Array.isArray(r.entries)) continue;
            const cur = all[domain] || { entries: [], updatedAt: new Date().toISOString() };
            const seen = new Set(cur.entries.map((e) => e && e.selector).filter(Boolean));
            for (const e of r.entries) {
              if (!e || !e.selector || seen.has(e.selector)) continue;
              cur.entries.push(e);
              seen.add(e.selector);
              added += 1;
            }
            cur.entries = cur.entries.slice(-50);
            cur.updatedAt = new Date().toISOString();
            all[domain] = cur;
          }
          await storageSet({ recipes: all });
          counts.recipes = added;
        } else if (dump.recipes != null) {
          skip('recipes', 'expected an object map');
        }
      } catch (_e) {
        skip('recipes', 'invalid shape');
      }

      // settings — safe keys only; a backup NEVER overwrites the aiKey.
      try {
        if (dump.settings && typeof dump.settings === 'object' && !Array.isArray(dump.settings)) {
          const { aiKey: _fromBackup, ...safe } = dump.settings;
          const current = await getSettings();
          await storageSet({ settings: { ...current, ...safe } });
          counts.settings = Object.keys(safe).length;
        } else if (dump.settings != null) {
          skip('settings', 'expected an object');
        }
      } catch (_e) {
        skip('settings', 'invalid shape');
      }

      return { ok: true, counts, errors };
    }

    case 'EXPORT_CSV': {
      const { applications } = await storageGet('applications');
      const header = ['company', 'title', 'status', 'date', 'url', 'followUpAt', 'deadlineAt'];
      const rows = [header];
      for (const a of applications || []) {
        if (!a) continue;
        rows.push([
          a.company || '', a.title || '', a.status || '', a.date || '',
          a.url || '', a.followUpAt || '', a.deadlineAt || ''
        ]);
      }
      // RFC4180: CRLF line endings, fields quoted when needed.
      const csv = rows.map((r) => r.map(csvEscape).join(',')).join('\r\n') + '\r\n';
      return { csv };
    }

    // ---------------- v3: prep pack / highlight / inject (§ new messages) ----
    case 'GET_PREP_PACK': {
      const { profile: master, tailorSessions, jobHistory } =
        await storageGet(['profile', 'tailorSessions', 'jobHistory']);
      const active = await getActiveProfile();
      let jd = null;
      let analysis = null;
      let base = active || master;
      if (msg.sessionId) {
        const session = (tailorSessions || {})[msg.sessionId];
        if (!session) return { error: 'Unknown session.' };
        jd = { title: session.jobTitle, company: session.company, text: session.jdText };
        analysis = session.jdAnalysis;
        base = session.tailoredResume || session.originalResume || base;
      } else if (msg.historyId) {
        const entry = (jobHistory || []).find((j) => j && j.id === msg.historyId);
        if (!entry) return { error: 'Unknown history entry.' };
        jd = { title: entry.title, company: entry.company, text: entry.jdText };
        analysis = entry.jdAnalysis || analyzeJD(entry.jdText || '');
      } else {
        return { error: 'sessionId or historyId required.' };
      }
      if (!base) return { error: 'No resume saved yet.' };
      try {
        return buildPrepPack(normalizeProfile(base), jd, analysis);
      } catch (_e) {
        return { error: 'Prep pack build failed.' };
      }
    }

    case 'HIGHLIGHT': {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id) return { ok: false, error: 'No active tab.' };
      let matched = [];
      let missing = [];
      if (msg.sessionId) {
        const { tailorSessions } = await storageGet('tailorSessions');
        const session = (tailorSessions || {})[msg.sessionId];
        if (!session) return { error: 'Unknown session.' };
        // matched/missing JD phrases vs the kept+pending tailored resume.
        const resumeText = serializeResumeText(session.tailoredResume || session.originalResume || {}).toLowerCase();
        for (const kw of ((session.jdAnalysis && session.jdAnalysis.keywords) || [])) {
          const term = String(kw.term || '').toLowerCase();
          if (!term) continue;
          (resumeText.includes(term) ? matched : missing).push(kw.term);
        }
      }
      const payload = {
        type: 'HIGHLIGHT_JD',
        matched,
        missing,
        clear: !msg.sessionId // null/empty session = clear the highlights
      };
      try {
        await chrome.tabs.sendMessage(tab.id, payload);
      } catch (_e) {
        try {
          await injectContentScripts(tab.id);
          await chrome.tabs.sendMessage(tab.id, payload);
        } catch (_e2) { /* page unreachable — highlights are best-effort */ }
      }
      return { ok: true, matched, missing };
    }

    case 'GENERATE_AND_INJECT': {
      if (msg.format && msg.format !== 'docx') {
        return { ok: false, error: 'Only docx generation is supported.' };
      }
      const settings = await getSettings();
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id) return { ok: false, error: 'No active tab.' };
      const tabUrl = tab.url || '';
      if (!/^https?:/i.test(tabUrl)) {
        return { ok: false, error: 'Resume injection only works on http(s) pages.' };
      }
      // v3: paused domains never receive injected files.
      if (isHostPaused(tabUrl, settings.pausedDomains)) {
        return { ok: false, error: 'This domain is paused in ApplyPilot settings.' };
      }

      const { tailorSessions, jobHistory } = await storageGet(['tailorSessions', 'jobHistory']);
      const session = msg.sessionId ? (tailorSessions || {})[msg.sessionId] : null;
      const resume = session ? session.tailoredResume : await getActiveProfile();
      if (!resume) return { ok: false, error: 'No resume to attach.' };
      const normalized = normalizeProfile(resume);
      const bytes = buildDocx(normalized);

      // Filename: job context (active tab) → session → matching history entry.
      const ctx = tabJobs.get(tab.id) || null;
      let job = (ctx && ctx.jd) || null;
      if (!job && session) job = { company: session.company, title: session.jobTitle };
      if (!job) {
        const norm = normalizeHistoryUrl(tabUrl);
        const entry = (jobHistory || []).find(
          (j) => j && (j.url === norm || (j.applyUrl && normalizeHistoryUrl(j.applyUrl) === norm))
        );
        if (entry) job = { company: entry.company, title: entry.title };
      }
      const filename = buildResumeFilename(normalized, job);

      const base64 = bytesToBase64(bytes);
      const payload = {
        base64,
        filename,
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      };
      // No frameId → ALL frames receive it; the first frame to answer ok wins
      // (chrome collects responses for us), the others are ignored.
      let resp = null;
      try {
        resp = await chrome.tabs.sendMessage(tab.id, { type: 'INJECT_RESUME_FILE', payload });
      } catch (_e) {
        try {
          await injectContentScripts(tab.id);
          resp = await chrome.tabs.sendMessage(tab.id, { type: 'INJECT_RESUME_FILE', payload });
        } catch (_e2) {
          return { ok: false, filename, error: 'Could not reach this page — check cross-origin iframes.' };
        }
      }
      resp = resp || {};
      if (resp.ok) {
        return { ok: true, filename, injectedInto: resp.injectedInto || '', totalInputs: resp.totalInputs || 0 };
      }
      return { ok: false, filename, error: resp.error || 'File injection failed — check cross-origin iframes.' };
    }

    // ---------------- v3: teach mode relay (§8 recipes) -----------------------
    case 'RECORD_TOGGLE': {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id) return { ok: false, error: 'No active tab.' };
      if (!/^https?:/i.test(tab.url || '')) {
        return { ok: false, error: 'Recording only works on http(s) pages.' };
      }
      const settings = await getSettings();
      if (isHostPaused(tab.url, settings.pausedDomains)) {
        return { ok: false, error: 'This domain is paused in ApplyPilot settings.' };
      }
      const payload = { type: msg.on ? 'RECORD_START' : 'RECORD_STOP' };
      try {
        return await chrome.tabs.sendMessage(tab.id, payload);
      } catch (_e) {
        try {
          await injectContentScripts(tab.id);
          return await chrome.tabs.sendMessage(tab.id, payload);
        } catch (_e2) {
          return { ok: false, error: 'Could not reach this page. Reload it and try again.' };
        }
      }
    }

    // ---------------- v3: companion bridge (§8) --------------------------------
    case 'COMPANION_TEST': {
      const settings = await getSettings();
      const url = msg.url || settings.companionUrl;
      if (!url) return { ok: false, message: 'No companion URL configured.' };
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ping: true }),
          signal: controller.signal
        });
        return { ok: resp.ok, message: resp.ok ? 'Companion responded.' : `HTTP ${resp.status}` };
      } catch (e) {
        return { ok: false, message: `No response from companion (${String(e && e.message ? e.message : e)}).` };
      } finally {
        clearTimeout(timeout);
      }
    }

    // ---------------- v3: AI draft for open-ended form questions ---------------
    case 'AI_DRAFT': {
      const settings = await getSettings();
      const { qaBank } = await storageGet('qaBank');
      const bank = Array.isArray(qaBank) ? qaBank : [];
      const profile = await getActiveProfile();
      const tabId = sender && sender.tab ? sender.tab.id : null;
      const tabJob = (tabId != null && tabJobs.get(tabId)) || null;
      const jdText = (tabJob && tabJob.jd && tabJob.jd.text) || '';
      const question = String(msg.question || msg.fieldLabel || '');

      // LLM path — JD sanitized first (prompt-injection defense), header set.
      if (settings.aiEndpoint && (settings.aiKey || isLocalAiEndpoint(settings.aiEndpoint))) {
        let sanitized = '';
        try {
          sanitized = sanitizeJDForLLM(jdText);
        } catch (_e) {
          sanitized = '';
        }
        const qaSnippet = bank.slice(0, 10).map((e) => `${e.label}: ${e.answer}`).join('\n');
        try {
          // buildDraftAnswerPrompt embeds INJECTION_HEADER + the <jd> block.
          const prompt = buildDraftAnswerPrompt(
            question, JSON.stringify(profile || {}), sanitized, qaSnippet
          );
          const result = await chatCompletion(settings, [
            { role: 'user', content: prompt }
          ], { maxTokens: 800 });
          if (result.ok && result.content && result.content.trim()) {
            return { text: result.content.trim(), source: 'llm' };
          }
        } catch (_e) { /* fall through to the template */ }
      }

      // Template fallback: a saved Q&A answer when we have one, else a short
      // grounded line from the profile (the content script styles it as
      // NEEDS REVIEW either way).
      let known = null;
      try {
        known = matchQABank(question, bank);
      } catch (_e) {
        known = null;
      }
      const text = (known && known.answer) ||
        (profile && profile.summary
          ? profile.summary
          : 'Draft answer — edit before submitting.');
      return { text, source: 'template' };
    }

    // ---------------- UI addition (settings: "clear all data") ----------------
    case 'CLEAR_DATA': {
      await chrome.storage.local.clear();
      await storageSet({
        settings: DEFAULT_SETTINGS,
        applications: [],
        quota: { week: isoWeekKey(), used: 0 },
        snapshotCount: 0,
        variants: {}
      });
      tabJobs.clear();
      tabForms.clear();
      panelPorts.clear();
      vaultPassphrase = null; // wipe the in-memory vault key too
      vaultData = null;
      setBadge('');
      return { ok: true };
    }

    // ---------------- v2: visited-job history (§3) ----------------
    // ---------------- v3.1: guided flow relay ----------------
    case 'GUIDE_GET_FIELDS': {
      const tab = await getActiveTab();
      if (!tab || tab.id == null) return { fields: [], captcha: [] };
      const snap = guideFields.get(tab.id) || null;
      if (!snap) return { fields: [], captcha: [] };
      return {
        fields: snap.fields,
        captcha: snap.captcha,
        at: snap.at
      };
    }

    case 'GUIDE_SCROLL': {
      const sTab = await getActiveTab();
      if (!sTab || sTab.id == null) return { error: 'No active tab.' };
      const payload = {
        type: 'GUIDE_SCROLL',
        mode: msg.mode === 'submit' ? 'submit' : 'field',
        fieldKey: String(msg.fieldKey || ''),
        label: String(msg.label || '')
      };
      try {
        await chrome.tabs.sendMessage(sTab.id, payload);
        return { ok: true };
      } catch (_e) {
        try {
          await injectContentScripts(sTab.id);
          await chrome.tabs.sendMessage(sTab.id, payload);
          return { ok: true };
        } catch (_e2) {
          return { error: 'Could not reach this page. Reload it and try again.' };
        }
      }
    }

    case 'OPEN_URL': {
      // v3.1 guided flow "Up next" queue.
      const url = String(msg.url || '');
      if (!/^https?:/i.test(url)) return { error: 'Not a valid URL.' };
      await chrome.tabs.create({ url });
      return { ok: true };
    }

    case 'GET_HISTORY': {
      const { jobHistory } = await storageGet('jobHistory');
      return { jobs: jobHistory || [] };
    }

    case 'DELETE_HISTORY_ITEM': {
      const { jobHistory } = await storageGet('jobHistory');
      const list = jobHistory || [];
      const idx = list.findIndex((j) => j && j.id === msg.id);
      const removed = idx !== -1 ? list.splice(idx, 1)[0] : null;
      await storageSet({ jobHistory: list });
      if (removed) {
        // Also drop any tab context pointing at the removed job's URL.
        for (const [id, ctx] of tabJobs) {
          if (ctx && normalizeHistoryUrl(ctx.jd?.url || ctx.sourceUrl || '') === removed.url) {
            tabJobs.delete(id);
            updateBadgeForTab(id);
            broadcastTabUpdate(id, null);
          }
        }
      }
      return { ok: true };
    }

    case 'CLEAR_HISTORY': {
      await storageSet({ jobHistory: [] });
      return { ok: true };
    }

    // ---------------- v2: per-tab context (§2 / §4) ----------------
    case 'GET_TAB_CONTEXT': {
      const tab = await getActiveTab();
      if (!tab || tab.id == null) {
        return { tabId: null, url: '', job: null, form: null, sessionId: null };
      }
      // v3.0.1: same resilient resolution as AUTOFILL_START — the panel
      // keeps showing the JD through the job page → form page navigation.
      const job = (await getJobContextForTab(tab.id, tab.url || tab.pendingUrl || '')) || null;
      const form = tabForms.get(tab.id) || null;
      return {
        tabId: tab.id,
        url: tab.url || tab.pendingUrl || '',
        job,
        form,
        sessionId: job ? (job.sessionId || null) : null
      };
    }

    case 'CLEAR_TAB_CONTEXT':
    case 'TAB_CONTEXT_REMOVED': {
      const tab = await getActiveTab();
      if (tab && tab.id != null) {
        tabJobs.delete(tab.id);
        persistTabContexts();
        await updateBadgeForTab(tab.id);
        await broadcastTabUpdate(tab.id, tab);
      }
      return { ok: true };
    }

    default:
      return { error: `Unknown message type: ${msg && msg.type}` };
  }
}

// ---------------------------------------------------------------------------
// Keyboard command: "Analyze this page"
// ---------------------------------------------------------------------------

chrome.commands?.onCommand?.addListener?.(async (command) => {
  if (command === 'analyze-page') {
    const result = await analyzeActiveTab(); // stores tab context + history
    // Tell the panel if it happens to be open.
    try {
      chrome.runtime.sendMessage({ type: 'PAGE_ANALYZED', result }).catch(() => {});
    } catch (_e) { /* panel closed — ignore */ }
    return;
  }
  if (command === 'command-palette') {
    // v3: open the side panel (the command IS the user gesture sidePanel.open
    // needs) and tell the panel to show its palette overlay.
    openSidePanelForActiveTab();
    broadcastToPanel({ type: 'OPEN_PALETTE' });
  }
});

// ---------------------------------------------------------------------------
// Tab lifecycle: context inheritance, badge recompute, TAB_UPDATED broadcasts
// (§2). The side panel stays open across tab switches, so it learns about the
// active tab through broadcasts instead of holding stale state.
// ---------------------------------------------------------------------------

try {
  chrome.tabs.onCreated?.addListener?.((tab) => {
    tabContextsReady.then(() => {
      try {
        if (tab && tab.id != null && tab.openerTabId != null && tabJobs.has(tab.openerTabId)) {
          const parent = tabJobs.get(tab.openerTabId);
          // Inherit a COPY (Workday flows often open the application in a new tab).
          tabJobs.set(tab.id, {
            jd: parent.jd ? { ...parent.jd } : null,
            applyUrl: parent.applyUrl || null,
            sourceUrl: parent.sourceUrl || '',
            site: parent.site || 'generic',
            detectedAt: parent.detectedAt || Date.now(),
            sessionId: null,
            scan: parent.scan || null,           // v3: JD scan rides along
            jdJsonLd: parent.jdJsonLd || null    // v3: JSON-LD X-Ray payload
          });
          persistTabContexts();
        }
      } catch (_e) { /* never break on tab events */ }
    }).catch(() => {});
  });
} catch (_e) { /* tabs API unavailable */ }

try {
  chrome.tabs.onActivated?.addListener?.((info) => {
    try {
      setBadge(badgeFor(info.tabId));
    } catch (_e) { /* cosmetic */ }
    // Re-apply once hydrated contexts are in — the badge may have been
    // computed against empty Maps in the first instants of a SW wake.
    tabContextsReady.then(() => {
      try { setBadge(badgeFor(info.tabId)); } catch (_e) { /* cosmetic */ }
    }).catch(() => {});
    broadcastTabUpdate(info.tabId, null);
  });
} catch (_e) { /* tabs API unavailable */ }

try {
  chrome.tabs.onUpdated?.addListener?.((tabId, changeInfo, tab) => {
    // Only meaningful page transitions (not favicon/title noise).
    if (!changeInfo || (changeInfo.status !== 'complete' && changeInfo.url == null)) return;
    // Recompute the badge for the active tab (global badge shows it).
    getActiveTab().then((active) => {
      if (active && active.id === tabId) setBadge(badgeFor(tabId));
    }).catch(() => {});
    broadcastTabUpdate(tabId, tab);
  });
} catch (_e) { /* tabs API unavailable */ }

try {
  chrome.tabs.onRemoved?.addListener?.((tabId) => {
    tabJobs.delete(tabId);
    tabForms.delete(tabId);
    persistTabContexts(); // keep the session mirror in sync
  });
} catch (_e) { /* tabs API unavailable */ }

// ---------------------------------------------------------------------------
// Side panel: the toolbar icon opens the panel (v1 used a popup). Feature-
// detected — sidePanel landed in Chrome 114 (our minimum is 111).
// ---------------------------------------------------------------------------

function enableSidePanelOnActionClick() {
  try {
    const result = chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true });
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch (_e) { /* sidePanel unavailable on older Chrome */ }
}

/** Open the side panel for the active tab (needs a user gesture context). */
function openSidePanelForActiveTab() {
  getActiveTab().then((tab) => {
    try {
      if (tab && tab.id != null && chrome.sidePanel && typeof chrome.sidePanel.open === 'function') {
        const p = chrome.sidePanel.open({ tabId: tab.id });
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    } catch (_e) { /* sidePanel unavailable */ }
  }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Reminders alarm (v3): re-created on every SW startup — alarms do survive
// service-worker restarts, but re-creating is cheap and defensive.
// ---------------------------------------------------------------------------

function ensureReminderAlarm() {
  try {
    const p = chrome.alarms?.create?.(REMINDER_ALARM, { delayInMinutes: 30, periodInMinutes: 30 });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch (_e) { /* alarms unavailable */ }
}

try {
  chrome.alarms?.onAlarm?.addListener?.((alarm) => {
    if (alarm && alarm.name === REMINDER_ALARM) {
      processReminders().catch(() => {});
    }
  });
} catch (_e) { /* alarms unavailable */ }

// Reminder notification click IS a user gesture → the panel may be opened.
try {
  chrome.notifications?.onClicked?.addListener?.((notifId) => {
    if (!String(notifId || '').startsWith('ap-reminder')) return;
    openSidePanelForActiveTab();
  });
} catch (_e) { /* notifications unavailable */ }

// Runs on every service-worker start (browser launch, update, event wake)…
enableSidePanelOnActionClick();
// …and the startup migration backfills LLM defaults for existing installs
// (v1 shipped an empty endpoint/key) without overwriting user values.
migrateSettings().catch(() => {});
// v3 startup: seed the variant presets (idempotent) + re-create the reminder
// alarm. SW sleep locks the vault again by design (module-level key resets).
ensureVariantsSeeded().catch(() => {});
ensureReminderAlarm();

// ---------------------------------------------------------------------------
// Install: seed defaults
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(async () => {
  enableSidePanelOnActionClick();
  const { settings, applications, quota, snapshotCount } =
    await storageGet(['settings', 'applications', 'quota', 'snapshotCount']);
  const patch = {};
  if (!settings) patch.settings = DEFAULT_SETTINGS;
  if (!applications) patch.applications = [];
  if (!quota) patch.quota = { week: isoWeekKey(), used: 0 };
  if (snapshotCount == null) patch.snapshotCount = 0;
  if (Object.keys(patch).length) await storageSet(patch);
  await ensureVariantsSeeded().catch(() => {});
  ensureReminderAlarm();
  setBadge('');
});
