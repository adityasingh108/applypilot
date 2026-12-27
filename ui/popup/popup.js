/* ============================================================================
   CONTRACT ADDITIONS (UI→SW messages implemented by this UI):
   IMPORT_RESUME_TEXT, EXPORT_DOCX, EXPORT_PDF, GET_DIFF, AI_TEST, PROJECTION
   plus the v2 messages:
   GET_TAB_CONTEXT, GET_HISTORY, DELETE_HISTORY_ITEM, CLEAR_HISTORY,
   CLEAR_TAB_CONTEXT
   plus the v3 messages:
   GET_VARIANTS, SAVE_VARIANT, DELETE_VARIANT, SET_ACTIVE_VARIANT,
   GET_PREP_PACK, GET_QA_BANK, SAVE_QA_ENTRY, DELETE_QA_ENTRY,
   HARVEST_TABS, GENERATE_AND_INJECT, HIGHLIGHT, RECORD_TOGGLE,
   VAULT_STATUS, VAULT_INIT, VAULT_UNLOCK, VAULT_LOCK, VAULT_ADD_CRED,
   VAULT_DELETE_CRED, GET_BACKUP, RESTORE_BACKUP, EXPORT_CSV, COMPANION_TEST

   Shapes used by this UI (the SW agent is being told to implement these):
     {type:"ANALYZE_PAGE_REQ"}                 -> {type:"JD_DETECTED", jd,
                                                  detectionMethod?} or
                                                  {type:"JD_NONE", aiError?,
                                                   error?}
        (local detection first; AI reads page text only after this user action)
     {type:"IMPORT_RESUME_TEXT", text}        -> resp {ok, profile}   (heuristic
        parse happens in core via SW; UI shows confirm before overwriting)
     {type:"EXPORT_DOCX", sessionId?}         -> resp {ok}            (sessionId
        optional: with it the tailored resume is exported, else current profile)
     {type:"EXPORT_PDF", sessionId?}          -> resp {ok}            (same rule)
     {type:"GET_DIFF", sessionId}             -> resp {diff:[{kind:'same'|'changed'|'added',
                                                  original?, tailored?, text?}]}
     {type:"AI_TEST"}                         -> resp {ok, message?}  (checks the
        optional AI endpoint/key/model from settings)
     {type:"PROJECTION", issueIds:[...]}      -> resp {score}         (projected
        ATS score if the listed issues are fixed)
     {type:"GET_TAB_CONTEXT"}                 -> resp {tabId, url, job, form,
                                                  sessionId} for the ACTIVE tab
                                                  (job = jobContext|null,
                                                  form = {fieldCount, at}|null)
     {type:"GET_HISTORY"}                     -> resp {jobs:[{id, url, applyUrl,
                                                  title, company, site, jdText,
                                                  jdAnalysis, firstSeen, lastSeen,
                                                  visits, scan?, jdJsonLd?}]}
     {type:"DELETE_HISTORY_ITEM", id}         -> resp {ok}
     {type:"CLEAR_HISTORY"}                    -> resp {ok}
     {type:"CLEAR_TAB_CONTEXT"}               -> resp {ok}
     --- v3 ---
     {type:"GET_VARIANTS"}                    -> resp {variants:[{id,name,hasProfile}],
                                                  activeVariantId}
     {type:"SAVE_VARIANT", id, name, profile} -> resp {ok}
     {type:"DELETE_VARIANT", id}              -> resp {ok} (master undeletable)
     {type:"SET_ACTIVE_VARIANT", id}          -> resp {ok} (the active variant's
                                                  profile is what GET_STATE serves)
     {type:"GET_PREP_PACK", sessionId|historyId} -> resp prep pack
        {starStories:[{title,situation,task,action,result,sourceBulletId,expId}],
         technicalQuestions:[], behavioralQuestions:[], recruiterNote,
         connectionNote(<=300 chars), grounded:true}
     {type:"GET_QA_BANK"}                     -> resp {entries:[{id,key,label,answer,
                                                  updatedAt,usageCount}]}
     {type:"SAVE_QA_ENTRY", entry}            -> resp {ok}
     {type:"DELETE_QA_ENTRY", id}              -> resp {ok}
     {type:"HARVEST_TABS"}                    -> resp {results:[{tabId,url,title,jd,
                                                  analysis,fit,gaps,duplicateOf,scan}],
                                                  failed:[{tabId,reason}]}
     {type:"GENERATE_AND_INJECT", sessionId?, format:"docx"}
                                              -> resp {ok, filename, injectedInto,
                                                  totalInputs, error?}
     {type:"HIGHLIGHT", sessionId|null}        -> resp {ok} (null clears highlights)
     {type:"RECORD_TOGGLE", on}               -> resp {ok}
     {type:"VAULT_STATUS"}                    -> resp {initialized, unlocked, credentials}
     {type:"VAULT_INIT", passphrase}         -> resp {ok}
     {type:"VAULT_UNLOCK", passphrase}        -> resp {ok, credentials}
     {type:"VAULT_LOCK"}                      -> resp {ok}
     {type:"VAULT_ADD_CRED", cred}            -> resp {ok, id} (requires unlocked)
     {type:"VAULT_DELETE_CRED", id}            -> resp {ok}
     {type:"GET_BACKUP"}                      -> resp full dump {profile, variants,
                                                  applications, tailorSessions,
                                                  jobHistory, qaBank, settings,
                                                  recipes, exportedAt, version}
     {type:"RESTORE_BACKUP", json}             -> resp {ok, counts:{...}, errors:[...]}
     {type:"EXPORT_CSV"}                      -> resp {csv}
     {type:"COMPANION_TEST"}                  -> resp {ok, message}
     TAILOR resp now also carries: {passes:{extractor,rewriter,critic}, jdScan,
        engine}; edits carry {source, needsVerification?, criticNote?}
     SAVE_APPLICATION resp may carry {duplicate:{matchType, match}} — the UI
        re-sends with force:true after the user confirms.

   Inbound SW broadcasts handled by this UI:
     {type:"TAB_UPDATED", tabId, url, job, form} -> stored on ctx.activeTab;
        if the Dashboard is visible its context card refreshes (v2 contract §4).
        v3: job now also carries `scan` (jd-scanner + dealbreaker result).
     {type:"OPEN_PALETTE"}   -> opens the command palette (Ctrl+Shift+K command)
     {type:"RECIPE_SAVED"}   -> teach-mode recipe saved toast

   Everything else is exactly the v1 message API from EXTENSION_CONTRACT.md.
   ============================================================================ */

import { refreshDashboardContext } from './dashboard.js';
import { renderTrackerTab } from './tracker-tab.js';
import { renderHistoryTab } from './history-tab.js';
import { renderSettingsTab } from './settings-tab.js';
import { renderGuideFlow, refreshGuideFlow, handleGuideBroadcast } from './guide-flow.js';
import { renderProfileHub, setActiveSub } from './profile-hub.js';
import { initPalette, openPalette, closePalette } from './palette.js';

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

const DEFAULT_SETTINGS = {
  aiEndpoint: '',
  aiKey: '',
  aiModel: '',
  autoFillEnabled: true,
  defaultTemplate: 'clean',
  quotaLimit: 3,
  // v3 additions (SW stores these on the same settings object)
  activeVariantId: 'master',
  pausedDomains: [],
  dealbreakers: {
    minYoe: null,
    maxYoe: null,
    requireRemoteOk: false,
    targetCities: [],
    bannedStack: [],
    maxNoticeDays: null,
  },
  dailyGoal: 15,
  companionUrl: '',
  snapshotEvery: 25,
};

const TABS = [
  {
    id: 'guide',
    label: 'Home',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5L12 3l9 7.5"/><path d="M5 9.5V21h5v-6h4v6h5V9.5"/></svg>',
    render: renderGuideFlow,
  },
  {
    id: 'profile',
    label: 'Profile',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.5-6.5 8-6.5s8 2.5 8 6.5"/></svg>',
    render: renderProfileHub,
  },
  {
    id: 'tracker',
    label: 'Tracker',
    icon: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="4" width="4.5" height="16" rx="1.5"/><rect x="9.8" y="4" width="4.5" height="10" rx="1.5"/><rect x="16.5" y="4" width="4.5" height="13" rx="1.5"/></svg>',
    render: renderTrackerTab,
  },
  {
    id: 'history',
    label: 'History',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>',
    render: renderHistoryTab,
  },
  {
    id: 'settings',
    label: 'Settings',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="7" x2="20" y2="7"/><circle cx="9" cy="7" r="2.4"/><line x1="4" y1="15" x2="20" y2="15"/><circle cx="15" cy="15" r="2.4"/></svg>',
    render: renderSettingsTab,
  },
];

/* Legacy rail ids (pre-v3.1) map into the Profile hub so existing
   navigate('resume' | 'tailor' | 'ats' | 'jobs' | 'prep' | 'builder' |
   'dashboard') calls from other tabs and the command palette keep working. */
const HUB_SUBTABS = {
  dashboard: 'overview', resume: 'resume', tailor: 'tailor', ats: 'ats',
  jobs: 'jobs', prep: 'prep', builder: 'builder', overview: 'overview'
};

/* ------------------------------------------------------------------ */
/* Shared helpers (passed to every tab via ctx)                        */
/* ------------------------------------------------------------------ */

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function uid(prefix) {
  return (prefix || 'id') + '-' + Math.random().toString(36).slice(2, 9);
}

/**
 * chrome.runtime.sendMessage wrapper. Always resolves or rejects with an
 * Error — never leaves the callback hanging (checks lastError / no response /
 * explicit {error} payload from the SW).
 */
function sendMessage(message) {
  return new Promise((resolve, reject) => {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
      reject(new Error('Extension background service is not available (are you running outside Chrome?)'));
      return;
    }
    try {
      chrome.runtime.sendMessage(message, (resp) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (resp == null) {
          reject(new Error('No response from the background service worker'));
          return;
        }
        if (resp.error) {
          reject(new Error(String(resp.error)));
          return;
        }
        resolve(resp);
      });
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

let toastCounter = 0;

function toast(message, kind = 'info', ms = 3500) {
  const host = document.getElementById('toasts');
  if (!host) return;
  const el = document.createElement('div');
  const id = 'toast-' + (++toastCounter);
  el.id = id;
  el.className = 'toast toast-' + kind;
  const mark = kind === 'success' ? '\u2705' : kind === 'error' ? '\u26A0\uFE0F' : '\u2139\uFE0F';
  el.innerHTML =
    '<span>' + mark + '</span><span>' + escapeHtml(message) + '</span>' +
    '<button class="toast-close" aria-label="Dismiss">\u00D7</button>';
  el.querySelector('.toast-close').addEventListener('click', () => el.remove());
  host.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

function closeModal() {
  const root = document.getElementById('modal-root');
  if (root) root.innerHTML = '';
}

/**
 * showModal({title, bodyHTML, actions:[{label, kind, onClick}]}) — generic
 * modal. Every action closes the modal; onClick() runs after close.
 */
function showModal({ title, bodyHTML, actions = [] }) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  root.innerHTML = '';

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML =
    '<div class="modal" role="dialog" aria-modal="true">' +
    '  <h3 class="modal-title">' + escapeHtml(title || '') + '</h3>' +
    '  <div class="modal-body">' + (bodyHTML || '') + '</div>' +
    '  <div class="modal-actions"></div>' +
    '</div>';

  const actionsHost = backdrop.querySelector('.modal-actions');
  if (actions.length === 0) {
    const ok = document.createElement('button');
    ok.className = 'btn btn-primary btn-sm';
    ok.textContent = 'OK';
    ok.addEventListener('click', closeModal);
    actionsHost.appendChild(ok);
  }
  actions.forEach((a) => {
    const btn = document.createElement('button');
    btn.className = 'btn btn-sm ' + (a.kind === 'primary' ? 'btn-primary' : a.kind === 'danger' ? 'btn-danger' : 'btn-outline');
    btn.textContent = a.label;
    btn.addEventListener('click', () => {
      closeModal();
      if (typeof a.onClick === 'function') a.onClick();
    });
    actionsHost.appendChild(btn);
  });

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeModal();
  });
  root.appendChild(backdrop);
}

/** Promise-based confirm dialog. Resolves true/false. */
function confirmDialog({ title, messageHTML, confirmLabel = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    showModal({
      title,
      bodyHTML: messageHTML,
      actions: [
        { label: 'Cancel', kind: 'outline', onClick: () => resolve(false) },
        {
          label: confirmLabel,
          kind: danger ? 'danger' : 'primary',
          onClick: () => resolve(true),
        },
      ],
    });
  });
}

/** Busy state for a button while a promise is pending (spinner + disable). */
function setBusy(btn, promise) {
  if (!btn) return promise;
  const prev = btn.innerHTML;
  btn.classList.add('is-busy');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner ' + (btn.classList.contains('btn-primary') ? '' : 'spinner-dark') + '"></span>';
  return Promise.resolve(promise)
    .catch((e) => Promise.reject(e))
    .finally(() => {
      btn.classList.remove('is-busy');
      btn.disabled = false;
      btn.innerHTML = prev;
    });
}

/* ------------------------------------------------------------------ */
/* State + refresh                                                     */
/* ------------------------------------------------------------------ */

let state = {
  profile: null,          // resume model or null
  applications: [],       // [{id, sessionId, company, title, url, date, status}]
  settings: { ...DEFAULT_SETTINGS },
  quotaUsed: 0,
};

async function refreshState({ silent = true } = {}) {
  try {
    const resp = await sendMessage({ type: 'GET_STATE' });
    state = {
      profile: resp.profile || null,
      applications: Array.isArray(resp.applications) ? resp.applications : [],
      settings: { ...DEFAULT_SETTINGS, ...(resp.settings || {}) },
      quotaUsed: Number.isFinite(resp.quotaUsed) ? resp.quotaUsed : 0,
      // v3 optional extras (older SWs simply leave them undefined)
      snapshotCount: Number.isFinite(resp.snapshotCount) ? resp.snapshotCount : null,
      lastSnapshotAt: resp.lastSnapshotAt || null,
      tailorSessions: resp.tailorSessions || null,
    };
  } catch (e) {
    if (!silent) toast('Could not load state: ' + e.message, 'error');
  }
  ctx.state = state;
  return state;
}

/* ------------------------------------------------------------------ */
/* Cross-tab prefill (e.g. Dashboard "Tailor to this job" -> Tailor)   */
/* ------------------------------------------------------------------ */

let prefill = null; // { tab, ...payload } — consumed by the target tab on render

/* ------------------------------------------------------------------ */
/* Active-tab context (v2 §2/§4)                                       */
/* The side panel persists across browser-tab switches, so it must      */
/* track which tab the user is looking at and refresh reactively.      */
/* ------------------------------------------------------------------ */

let activeTabId = 'guide'; // which panel tab is currently rendered

let tabContext = {
  tabId: null,
  url: '',
  job: null,   // jobContext {jd, applyUrl, sourceUrl, site, detectedAt, sessionId} | null
  form: null,  // {fieldCount, at} | null
  sessionId: null,
};

/** Ask the SW for the active tab's context (GET_TAB_CONTEXT) and refresh the
 *  dashboard context card if the dashboard is visible. Silent on failure. */
async function refreshTabContext() {
  try {
    const resp = await sendMessage({ type: 'GET_TAB_CONTEXT' });
    tabContext = {
      tabId: resp.tabId != null ? resp.tabId : null,
      url: resp.url || '',
      job: resp.job || null,
      form: resp.form || null,
      sessionId: (resp.job && resp.job.sessionId) || resp.sessionId || null,
    };
  } catch (_) {
    /* Older SW / outside Chrome: keep whatever context we have; every
       consumer degrades to its "no job detected" empty state. */
  }
  refreshDashboardIfVisible();
  return tabContext;
}

/** Re-render the dashboard's live context card — only if it is on screen. */
function refreshDashboardIfVisible() {
  if (activeTabId === 'guide') {
    try {
      refreshGuideFlow(ctx); // Home (guided flow) live context hook
    } catch (_) { /* mid-render — the next full render catches up */ }
    return;
  }
  if (activeTabId !== 'profile') return;
  const view = document.getElementById('view');
  if (!view) return;
  try {
    refreshDashboardContext(view, ctx); // exported hook from dashboard.js
  } catch (_) {
    /* Dashboard not mounted / mid-render — the next full render catches up. */
  }
}

/* ------------------------------------------------------------------ */
/* Structured profile preview (used by Tailor tab results pane)        */
/* ------------------------------------------------------------------ */

function profilePreviewHtml(profile) {
  if (!profile) return '<div class="empty"><span class="empty-emoji">\uD83D\uDCC4</span><div class="empty-title">No resume loaded</div><div class="empty-sub">Load a profile in the Resume tab first.</div></div>';
  const e = escapeHtml;
  const b = profile.basics || {};
  const contact = [b.email, b.phone, b.location].filter(Boolean).map(e).join(' \u00B7 ');
  const links = (b.links || []).map((l) => e(l.label || l.url || '')).filter(Boolean).join(' \u00B7 ');
  let html = '<div class="preview-pane">';
  html += '<p class="preview-name">' + e(b.name || 'Your resume') + '</p>';
  if (contact) html += '<div class="preview-contact">' + contact + '</div>';
  if (links) html += '<div class="preview-contact">' + links + '</div>';
  if (profile.summary) {
    html += '<div class="preview-sec">Summary</div><div class="preview-plain">' + e(profile.summary) + '</div>';
  }
  if (profile.skills && profile.skills.length) {
    html += '<div class="preview-sec">Skills</div><div class="chips">' +
      profile.skills.slice(0, 18).map((s) => '<span class="chip chip-plain">' + e(s) + '</span>').join('') +
      '</div>';
  }
  if (profile.experience && profile.experience.length) {
    html += '<div class="preview-sec">Experience</div>';
    profile.experience.forEach((xp) => {
      html += '<p class="preview-role">' + e(xp.role || '') + (xp.company ? ' \u2014 ' + e(xp.company) : '') + '</p>';
      const meta = [xp.location, xp.start, xp.end].filter(Boolean).map(e).join(' \u00B7 ');
      if (meta) html += '<div class="preview-meta">' + meta + '</div>';
      if (xp.bullets && xp.bullets.length) {
        html += '<ul class="preview-list">' + xp.bullets.map((bu) => '<li>' + e(bu.text || '') + '</li>').join('') + '</ul>';
      }
    });
  }
  if (profile.education && profile.education.length) {
    html += '<div class="preview-sec">Education</div>';
    profile.education.forEach((ed) => {
      html += '<p class="preview-role">' + e(ed.school || '') + '</p>';
      const meta = [ed.degree, ed.field, ed.start, ed.end].filter(Boolean).map(e).join(' \u00B7 ');
      if (meta) html += '<div class="preview-meta">' + meta + '</div>';
    });
  }
  if (profile.projects && profile.projects.length) {
    html += '<div class="preview-sec">Projects</div><ul class="preview-list">' +
      profile.projects.map((p) => '<li><b>' + e(p.name || '') + '</b> \u2014 ' + e(p.description || '') + '</li>').join('') +
      '</ul>';
  }
  if (profile.certifications && profile.certifications.length) {
    html += '<div class="preview-sec">Certifications</div><ul class="preview-list">' +
      profile.certifications.map((c) => '<li>' + e(c.name || '') + (c.issuer ? ' \u2014 ' + e(c.issuer) : '') + (c.year ? ' (' + e(c.year) + ')' : '') + '</li>').join('') +
      '</ul>';
  }
  html += '</div>';
  return html;
}

/* ------------------------------------------------------------------ */
/* Router                                                              */
/* ------------------------------------------------------------------ */

const ctx = {
  sendMessage,       // (message) -> Promise (error-handled)
  toast,              // (message, kind, ms)
  state,              // {profile, applications, settings, quotaUsed} (refreshed in place)
  navigate,           // (tabId) render another tab
  refresh: refreshState,
  showModal,
  closeModal,
  confirmDialog,
  escapeHtml,
  uid,
  setBusy,
  profilePreviewHtml,
  openPalette,      // () -> open the command palette (also Ctrl+Shift+K)
  closePalette,
  get prefill() { return prefill; },
  set prefill(v) { prefill = v; },
  get activeTab() { return tabContext; }, // {tabId, url, job, form, sessionId}
  refreshTabContext,
};

function renderRail(activeId) {
  const rail = document.getElementById('rail');
  if (!rail) return;
  rail.innerHTML = '';

  const brand = document.createElement('div');
  brand.className = 'rail-brand';
  brand.innerHTML = '<span class="brand-mark">\u2708</span>';
  brand.title = 'ApplyPilot \u2014 your AI job-application copilot';
  rail.appendChild(brand);

  TABS.forEach((tab) => {
    const btn = document.createElement('button');
    btn.className = 'rail-btn' + (tab.id === activeId ? ' active' : '');
    btn.dataset.tab = tab.id;
    btn.title = tab.label;
    btn.setAttribute('aria-label', tab.label);
    btn.innerHTML = tab.icon + '<span class="rail-label">' + tab.label + '</span>';
    btn.addEventListener('click', () => navigate(tab.id));
    rail.appendChild(btn);
  });

  /* v3: ⌘K rail footer button — opens the command palette. */
  const spacer = document.createElement('div');
  spacer.className = 'rail-spacer';
  rail.appendChild(spacer);
  const kBtn = document.createElement('button');
  kBtn.className = 'rail-kbtn';
  kBtn.id = 'rail-palette';
  kBtn.title = 'Command palette (Ctrl+Shift+K)';
  kBtn.setAttribute('aria-label', 'Command palette');
  kBtn.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="7" y1="10" x2="13" y2="10"/><line x1="16" y1="10" x2="17" y2="10"/></svg>' +
    '<span class="rail-label">Ctrl K</span>';
  kBtn.addEventListener('click', () => openPalette());
  rail.appendChild(kBtn);
}

function navigate(tabId) {
  let id = tabId;
  // Legacy tab ids route into the Profile hub (v3.1 top-bar restructure).
  if (HUB_SUBTABS[id] && !TABS.some((t) => t.id === id)) {
    setActiveSub(HUB_SUBTABS[id]);
    id = 'profile';
  } else if (HUB_SUBTABS[id]) {
    setActiveSub(HUB_SUBTABS[id]);
    id = 'profile';
  }
  const tab = TABS.find((t) => t.id === id) || TABS[0];
  activeTabId = tab.id;
  renderRail(tab.id);

  const view = document.getElementById('view');
  if (!view) return;
  view.innerHTML = '<div class="loading-view">Loading\u2026</div>';
  try {
    tab.render(view, ctx);
  } catch (e) {
    view.innerHTML =
      '<div class="empty"><span class="empty-emoji">\u26A0\uFE0F</span>' +
      '<div class="empty-title">Something went wrong</div>' +
      '<div class="empty-sub">' + escapeHtml(e.message || String(e)) + '</div>' +
      '<button class="btn btn-outline btn-sm" id="ap-retry">Try again</button></div>';
    const retry = view.querySelector('#ap-retry');
    if (retry) retry.addEventListener('click', () => navigate(tab.id));
  }
  // Landing on Home always re-syncs the live tab context (the panel may
  // have been sitting on another section while the user browsed).
  if (tab.id === 'guide') refreshTabContext();
}

/* ------------------------------------------------------------------ */
/* Live auto-fill progress (relayed by the service worker)             */
/* ------------------------------------------------------------------ */

// The content script broadcasts AUTOFILL_* via chrome.runtime.sendMessage,
// which reaches the popup directly AND is re-sent by the SW. Ignore the
// direct content-script copies (sender.tab set) so toasts are not doubled.
if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((msg, sender) => {
    // v3.1: guided-flow events arrive both directly from content scripts
    // (sender.tab set) and relayed by the SW — route them first, then fall
    // through to the classic no-tab handling below.
    try {
      if (msg && typeof msg === 'object' &&
          (msg.type === 'GUIDE_FIELDS_UPDATED' || msg.type === 'GUIDE_SUBMIT_CLICKED' ||
           msg.type === 'GUIDE_APPLIED' || msg.type === 'AUTOFILL_DONE' ||
           msg.type === 'AUTOFILL_BLOCKED' || msg.type === 'AI_PROGRESS')) {
        handleGuideBroadcast(msg, sender);
      }
    } catch (_) { /* guide flow must never break the panel */ }
    if (!msg || typeof msg !== 'object' || (sender && sender.tab)) return;
    switch (msg.type) {
      case 'AI_PROGRESS':
        window.dispatchEvent(new CustomEvent('applypilot-ai-progress', { detail: msg }));
        break;
      case 'AUTOFILL_PROGRESS':
        toast('Auto-fill ' + msg.step + '/' + msg.total + ': ' + (msg.detail || ''), 'info', 1600);
        break;
      case 'AUTOFILL_DONE':
        toast('Auto-fill finished \u2014 review everything, then submit yourself.', 'success', 6000);
        break;
      case 'AUTOFILL_BLOCKED':
        toast('Auto-fill stopped: ' + (msg.reason || 'unknown reason'), 'error', 5000);
        break;
      case 'TAB_UPDATED':
        // v2 §4: SW broadcast whenever the active tab (or its context) changes.
        tabContext = {
          tabId: msg.tabId != null ? msg.tabId : tabContext.tabId,
          url: msg.url || '',
          job: msg.job || null,
          form: msg.form || null,
          sessionId: (msg.job && msg.job.sessionId) || null,
        };
        refreshDashboardIfVisible();
        break;
      case 'OPEN_PALETTE':
        // v3: chrome command "command-palette" (Ctrl+Shift+K) — SW opens the
        // side panel and broadcasts; the panel shows the palette.
        openPalette();
        break;
      case 'RECIPE_SAVED':
        // v3: teach-mode recipe stored by the SW.
        toast('Recipe saved for this site \u2014 auto-fill will replay it next time.', 'success');
        break;
      default:
        break;
    }
  });
}

// The side panel persists across browser-tab switches: when the user returns
// focus to the panel, re-ask the SW for the active tab's context so the
// dashboard never shows stale info (v2 §4).
window.addEventListener('focus', () => {
  refreshTabContext();
});

/* ------------------------------------------------------------------ */
/* Init                                                                */
/* ------------------------------------------------------------------ */

async function init() {
  renderRail('guide');
  navigate('guide');
  // v3: command palette — Ctrl+Shift+K listener + actions over these tabs.
  initPalette(ctx, TABS);
  try {
    await refreshState({ silent: true });
  } catch (e) {
    toast('Could not reach the background service: ' + e.message, 'error');
    return;
  }
  // Startup context load (v2): active tab {tabId, url, job, form, sessionId}.
  // Silent on failure — an older SW simply keeps the "no job" empty state.
  refreshTabContext();
  // Re-render the dashboard once real state has arrived (silent failure is
  // fine outside Chrome — tabs still render with defaults and every action
  // reports a friendly error via toast).
  if (!chromeRuntimeAvailable()) {
    toast('Running outside Chrome \u2014 data shown is a local preview.', 'info');
  } else {
    navigate('guide');
  }
}

function chromeRuntimeAvailable() {
  return typeof chrome !== 'undefined' && !!(chrome.runtime && chrome.runtime.sendMessage);
}

init();
