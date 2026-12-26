// ApplyPilot — content/field-overlay.js (v3.1 "Tailor & Apply")
//
// On-page floating overlay for the guided flow. Runs in EVERY frame
// (manifest registers it all_frames) so embedded ATS forms (Lever,
// Greenhouse, Workday, Ashby, SmartRecruiters …) are covered wherever
// they actually live.
//
// Responsibilities:
//   1. Field scanning  — collects visible form fields + labels + fill
//      state and reports them to the service worker
//      (GUIDE_FIELDS_CHANGED). The SW aggregates frames and pushes
//      GUIDE_FIELDS_UPDATED to the side panel, so panel states 4/5
//      ("To check" / "Ready to send") are driven by the real DOM.
//   2. Floating badges — green "Filled", "Attaching resume…" / "Attached",
//      amber "To check · <label>", "Submit here". All badges live inside
//      an isolated Shadow DOM so hostile page CSS cannot break them.
//   3. Watchers        — live input/change listeners (user edits sync the
//      panel instantly), a submit watcher (GUIDE_SUBMIT_CLICKED) and a
//      post-submit confirmation watcher that recognizes the usual
//      "application submitted / thank you for applying" copy
//      (GUIDE_APPLIED).
//
// MV3-clean: no inline scripts, no eval, no remote code. The page is never
// modified — badges sit in an overlay root and temporary focus rings use a
// box-shadow wrapper element, never page CSS.

(() => {
  'use strict';

  if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
  if (window.__applypilotFieldOverlay) return;
  window.__applypilotFieldOverlay = true;

  const IS_TOP_FRAME = window === window.top;

  // -------------------------------------------------------------------------
  // Paused domains — mirror of auto-fill.js policy: nothing runs on a host
  // the user paused, listeners are only armed after settings confirm.
  // -------------------------------------------------------------------------

  let armed = false;
  let pausedDomains = [];

  function isPausedHost() {
    const host = location.hostname;
    return pausedDomains.some((d) => {
      const domain = String(d || '').trim().toLowerCase();
      return !!domain && (host === domain || host.endsWith('.' + domain));
    });
  }

  function loadSettingsThenArm() {
    try {
      chrome.storage.local.get(['settings'], ({ settings } = {}) => {
        try {
          pausedDomains = (settings && settings.pausedDomains) || [];
          if (isPausedHost()) return;
          armed = true;
          armAll();
        } catch (_e) { /* never break the page */ }
      });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes.settings) return;
        const next = changes.settings.newValue || {};
        pausedDomains = next.pausedDomains || [];
      });
    } catch (_e) { /* chrome.* unavailable — stay dormant */ }
  }

  // -------------------------------------------------------------------------
  // Field model
  // -------------------------------------------------------------------------

  const FILLABLE_SELECTOR = [
    'input:not([type="hidden"]):not([type="button"]):not([type="submit"])',
    'input[type="submit"]', // excluded by visibility/kind filter below
    'textarea',
    'select'
  ].join(',');

  const EXCLUDED_TYPES = new Set([
    'hidden', 'button', 'submit', 'reset', 'image', 'search'
  ]);

  /** Visible and big enough to matter. */
  function isVisible(el) {
    if (!el || !el.getClientRects || el.getClientRects().length === 0) return false;
    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 4 && rect.height > 4;
  }

  function isFileResume(el) {
    if (!el || el.tagName !== 'INPUT' || el.type !== 'file') return false;
    const accept = String(el.accept || '').toLowerCase();
    return !accept || /pdf|doc|docx|rtf|odt|text\/|file/.test(accept);
  }

  /** Human label for a field, best effort across ATS builders. */
  function labelFor(el) {
    try {
      if (el.getAttribute('aria-labelledby')) {
        const parts = el.getAttribute('aria-labelledby')
          .split(/\s+/)
          .map((id) => document.getElementById(id))
          .filter(Boolean)
          .map((n) => n.textContent.trim());
        if (parts.length) return parts.join(' ').slice(0, 90);
      }
      if (el.id) {
        const lab = document.querySelector('label[for="' + cssEscape(el.id) + '"]');
        if (lab && lab.textContent.trim()) return lab.textContent.trim().slice(0, 90);
      }
      const aria = el.getAttribute('aria-label');
      if (aria && aria.trim()) return aria.trim().slice(0, 90);
      if (el.placeholder && el.placeholder.trim()) return el.placeholder.trim().slice(0, 90);
      // Closest labelled container (Lever/Greenhouse/Ashby/Workday markup).
      const wrap = el.closest(
        'label, .field, .form-field, .form-group, .application-question, ' +
        '[data-testid*="field" i], [class*="question" i], [class*="field" i], li, div'
      );
      if (wrap) {
        const head = wrap.querySelector('h1,h2,h3,h4,h5,h6,label,b,strong,legend,p');
        const text = head ? head.textContent : wrap.textContent;
        const clean = String(text || '').replace(/\s+/g, ' ').trim();
        if (clean && clean.length <= 220 && clean !== (el.value || '')) {
          return clean.slice(0, 90);
        }
      }
    } catch (_e) { /* best effort only */ }
    return 'Question';
  }

  function cssEscape(value) {
    if (window.CSS && CSS.escape) return CSS.escape(value);
    return String(value).replace(/["\\\]]/g, '\\$&');
  }

  /** Radio/checkbox groups collapse into one logical question. */
  function groupKey(el) {
    const type = (el.getAttribute('type') || '').toLowerCase();
    if ((type === 'radio' || type === 'checkbox') && el.name) {
      return 'group:' + type + ':' + el.name;
    }
    return null;
  }

  function stableKey(el) {
    const g = groupKey(el);
    if (g) return g;
    const tag = el.tagName.toLowerCase();
    const name = el.name ? ':' + el.name : '';
    if (!el.__apFieldKey) {
      el.__apFieldKey = 'f' + Math.random().toString(36).slice(2, 9);
    }
    return tag + name + ':' + el.__apFieldKey;
  }

  function kindOf(el) {
    if (el.tagName === 'SELECT') return 'select';
    if (el.tagName === 'TEXTAREA') return 'textarea';
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type === 'radio') return 'radio';
    if (type === 'checkbox') return 'checkbox';
    if (type === 'file') return 'file';
    if (type === 'email') return 'email';
    if (type === 'tel') return 'tel';
    if (type === 'number') return 'number';
    if (type === 'password') return 'password';
    return 'text';
  }

  function requiredOf(el) {
    return el.required || el.getAttribute('aria-required') === 'true';
  }

  function valueOf(el) {
    const kind = kindOf(el);
    if (kind === 'password') return '••••••';
    if (kind === 'file') return el.files && el.files.length ? 'attached' : '';
    if (kind === 'radio' || kind === 'checkbox') {
      return el.checked ? (el.value === 'on' ? 'checked' : el.value) : '';
    }
    const v = String(el.value || '').trim();
    return v.length > 80 ? v.slice(0, 77) + '…' : v;
  }

  function filledOf(el) {
    const kind = kindOf(el);
    if (kind === 'file') return !!(el.files && el.files.length);
    if (kind === 'radio' || kind === 'checkbox') return el.checked;
    return String(el.value || '').trim() !== '';
  }

  // key → { el, label, kind, required, filledBy: 'user'|'auto'|null }
  const knownFields = new Map();

  function eachFillable(cb) {
    let nodes;
    try {
      nodes = document.querySelectorAll(FILLABLE_SELECTOR);
    } catch (_e) { return; }
    const seenGroups = new Set();
    for (const el of nodes) {
      if (!isVisible(el)) continue;
      const tag = el.tagName.toLowerCase();
      if (tag === 'input') {
        const type = (el.getAttribute('type') || 'text').toLowerCase();
        if (EXCLUDED_TYPES.has(type)) continue;
      }
      if (el.disabled || el.readOnly) continue;
      const g = groupKey(el);
      if (g) {
        if (seenGroups.has(g)) continue;
        seenGroups.add(g);
      }
      cb(el);
    }
  }

  // -------------------------------------------------------------------------
  // CAPTCHA detection (reCAPTCHA / hCaptcha / Cloudflare Turnstile)
  // -------------------------------------------------------------------------

  function captchaWidgets() {
    const sels = [
      'iframe[src*="recaptcha"]', 'iframe[src*="hcaptcha"]', 'iframe[src*="turnstile"]',
      '.g-recaptcha', '.h-captcha', '.cf-turnstile', '[data-sitekey]'
    ];
    const found = new Set();
    for (const sel of sels) {
      try {
        document.querySelectorAll(sel).forEach((n) => {
          if (isVisible(n)) found.add(n.className ? n.className : sel);
        });
      } catch (_e) { /* never break */ }
    }
    return Array.from(found).slice(0, 4);
  }

  // -------------------------------------------------------------------------
  // Reporting to the service worker (aggregated there, pushed to the panel)
  // -------------------------------------------------------------------------

  function scanFields() {
    const fields = [];
    knownFields.clear();
    eachFillable((el) => {
      const key = stableKey(el);
      const kind = kindOf(el);
      const filled = filledOf(el);
      const prev = el.__apFilledBy || null;
      knownFields.set(key, el);
      if (!filled) el.__apFilledBy = null;
      fields.push({
        key,
        label: labelFor(el),
        kind,
        required: requiredOf(el),
        filled,
        value: filled ? valueOf(el) : '',
        filledBy: filled ? (prev || 'user') : null,
        section: sectionOf(el),
        options: kind === 'select' ? selectOptions(el) : [],
        frame: IS_TOP_FRAME ? 'top' : 'iframe'
      });
    });
    return { fields, captcha: captchaWidgets() };
  }

  function sectionOf(el) {
    try {
      const wrap = el.closest(
        'fieldset, section, [class*="section" i], [data-testid*="section" i]'
      );
      if (wrap) {
        const head = wrap.querySelector('h1,h2,h3,h4,legend');
        if (head) return head.textContent.replace(/\s+/g, ' ').trim().slice(0, 60);
      }
    } catch (_e) { /* best effort */ }
    return '';
  }

  function selectOptions(el) {
    const opts = [];
    for (const o of el.options || []) {
      if (o.value) opts.push(String(o.textContent || o.value).trim().slice(0, 40));
      if (opts.length >= 6) break;
    }
    return opts;
  }

  let reportTimer = null;
  function scheduleReport(delay = 400) {
    if (reportTimer) clearTimeout(reportTimer);
    reportTimer = setTimeout(() => {
      reportTimer = null;
      reportNow();
    }, delay);
  }

  function reportNow() {
    if (!armed) return;
    try {
      const { fields, captcha } = scanFields();
      chrome.runtime.sendMessage({
        type: 'GUIDE_FIELDS_CHANGED',
        frameTop: IS_TOP_FRAME,
        fields,
        captcha
      }).catch(() => {});
    } catch (_e) { /* never break the page */ }
  }

  // -------------------------------------------------------------------------
  // Shadow DOM overlay + floating badges
  // -------------------------------------------------------------------------

  let overlayRoot = null; // shadow root

  function overlay() {
    if (overlayRoot) return overlayRoot;
    try {
      const host = document.createElement('div');
      host.className = '__ap-field-overlay-host';
      host.setAttribute('data-ap-overlay', '1');
      host.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483646;';
      const root = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = OVERLAY_CSS;
      root.appendChild(style);
      const layer = document.createElement('div');
      layer.className = 'ap-layer';
      layer.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:0;pointer-events:none;';
      root.appendChild(layer);
      (document.body || document.documentElement).appendChild(host);
      overlayRoot = root;

      let raf = 0;
      const reposition = () => {
        raf = 0;
        for (const b of layer.children) {
          if (b.__apTarget) positionBadge(b, b.__apTarget);
        }
      };
      window.addEventListener('scroll', () => {
        if (!raf) raf = requestAnimationFrame(reposition);
      }, { capture: true, passive: true });
      window.addEventListener('resize', () => {
        if (!raf) raf = requestAnimationFrame(reposition);
      }, { capture: true, passive: true });
    } catch (_e) {
      overlayRoot = { __stub: true };
    }
    return overlayRoot;
  }

  function positionBadge(badge, target) {
    let rect;
    try { rect = target.getBoundingClientRect(); } catch (_e) { return; }
    const bw = badge.offsetWidth || 110;
    let x = rect.right - Math.min(bw, rect.width) - 6;
    if (x + bw > window.innerWidth - 8) x = window.innerWidth - bw - 8;
    if (x < 8) x = Math.max(8, rect.left);
    const y = rect.top - 26;
    badge.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y < 6 ? rect.bottom + 4 : y) + 'px)';
  }

  /**
   * Show a floating badge anchored to `target`.
   * kind: 'ok' (green) | 'busy' (blue) | 'warn' (amber) | 'attach' (green, persistent)
   */
  function showBadge(target, text, kind, { ttl = 1600, id = null } = {}) {
    const root = overlay();
    if (!root || root.__stub || !target) return null;
    const layer = root.querySelector('.ap-layer');
    if (!layer) return null;
    const existing = id ? layer.querySelector('[data-ap-id="' + id + '"]') : null;
    if (existing) existing.remove();
    const badge = document.createElement('div');
    badge.className = 'ap-badge ap-' + kind;
    if (id) badge.dataset.apId = id;
    badge.textContent = text;
    badge.__apTarget = target;
    layer.appendChild(badge);
    positionBadge(badge, target);
    if (ttl > 0) {
      setTimeout(() => {
        try { badge.remove(); } catch (_e) { /* gone already */ }
      }, ttl);
    }
    return badge;
  }

  /** Temporary highlight ring around an element (amber "take me there"). */
  function focusRing(target) {
    const root = overlay();
    if (!root || root.__stub || !target) return;
    const layer = root.querySelector('.ap-layer');
    if (!layer) return;
    const ring = document.createElement('div');
    ring.className = 'ap-ring';
    ring.__apTarget = target;
    layer.appendChild(ring);
    const place = () => {
      const rect = target.getBoundingClientRect();
      ring.style.transform = 'translate(' + Math.round(rect.left - 4) + 'px,' + Math.round(rect.top - 4) + 'px)';
      ring.style.width = Math.round(rect.width + 8) + 'px';
      ring.style.height = Math.round(rect.height + 8) + 'px';
    };
    place();
    setTimeout(place, 350); // re-measure after smooth scroll settles
    setTimeout(() => {
      try { ring.remove(); } catch (_e) { /* gone */ }
    }, 3600);
  }

  const OVERLAY_CSS = [
    '.ap-layer { position:fixed; top:0; left:0; pointer-events:none; font-family:-apple-system,"Segoe UI",Roboto,Arial,sans-serif; }',
    '.ap-badge { position:absolute; top:0; left:0; transform:translate(-9999px,-9999px);',
    '  padding:4px 10px; border-radius:999px; font:600 11px/1.35 -apple-system,"Segoe UI",Roboto,Arial,sans-serif;',
    '  color:#fff; white-space:nowrap; box-shadow:0 2px 8px rgba(15,23,42,.28);',
    '  pointer-events:none; animation:ap-pop .18s ease-out; }',
    '.ap-ok { background:#16a34a; }',
    '.ap-busy { background:#2563eb; }',
    '.ap-warn { background:#d97706; }',
    '.ap-attach { background:#16a34a; }',
    '.ap-submit { background:#0f172a; border:1px solid #334155; padding:6px 14px; font-size:12px; }',
    '.ap-ring { position:absolute; top:0; left:0; border:2px solid #d97706; border-radius:8px;',
    '  box-shadow:0 0 0 4px rgba(217,119,6,.25); animation:ap-pulse 1.1s ease-in-out infinite; pointer-events:none; }',
    '@keyframes ap-pop { from { opacity:0; transform:scale(.85) } to { opacity:1 } }',
    '@keyframes ap-pulse { 0%,100% { opacity:1 } 50% { opacity:.45 } }'
  ].join('\n');

  // -------------------------------------------------------------------------
  // Live fill listeners (capture phase: see synthetic events from auto-fill
  // AND trusted user typing — the flag `isTrusted` tells them apart).
  // -------------------------------------------------------------------------

  let autofillRunning = false;
  let autofillRunningSince = 0;

  function onFillEvent(evt) {
    if (!armed) return;
    const el = evt.target;
    if (!el || el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && el.tagName !== 'SELECT') return;
    const g = groupKey(el);
    const key = stableKey(el);
    if (!knownFields.has(key) && !g) {
      scheduleReport(600); // new field appeared
    }
    if (!filledOf(el) && !el.checked) { el.__apFilledBy = null; scheduleReport(250); return; }
    const byUser = evt.isTrusted === true;
    el.__apFilledBy = byUser ? 'user' : 'auto';
    // Green "Filled" flash (only on empty→filled transitions, not every keystroke).
    const wasFlashy = el.__apLastFlash || 0;
    if (!byUser || Date.now() - wasFlashy > 2500) {
      el.__apLastFlash = Date.now();
      if (kindOf(el) === 'file') {
        showBadge(el, el.files && el.files.length ? 'Attached' : 'Attaching resume…', 'attach', { ttl: 2600, id: 'attach' });
      } else {
        showBadge(el, 'Filled', 'ok', { ttl: 1400 });
      }
    }
    scheduleReport(250);
  }

  // -------------------------------------------------------------------------
  // Submit + confirmation watchers
  // -------------------------------------------------------------------------

  let lastSubmitSent = 0;

  function looksLikeSubmit(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'form') return true;
    if (tag === 'input' && (el.type || '').toLowerCase() === 'submit') return true;
    if (tag !== 'button' && tag !== 'a' && tag !== 'div' && tag !== 'span') return false;
    const text = String(el.textContent || el.value || el.getAttribute('aria-label') || '')
      .replace(/\s+/g, ' ').trim().toLowerCase();
    if (!text) return false;
    return /^(submit|apply|send|submit application|apply now|submit application)\b/.test(text) ||
      /\b(submit|apply)\b.*\b(application|now|now)?\b/.test(text) && text.length < 30;
  }

  function onMaybeSubmit(evt) {
    if (!armed) return;
    if (!looksLikeSubmit(evt.target)) return;
    if (Date.now() - lastSubmitSent < 2500) return;
    lastSubmitSent = Date.now();
    try {
      chrome.runtime.sendMessage({
        type: 'GUIDE_SUBMIT_CLICKED',
        frameTop: IS_TOP_FRAME
      }).catch(() => {});
    } catch (_e) { /* never break */ }
  }

  const CONFIRM_RE = /application (has been |was )?(submitted|received|sent)|thank(s| you) for (your )?apply(ing)?|we('ve| have) received your application|successfully (submitted|applied)|your application is (complete|in)/i;

  let confirmSent = false;
  let confirmTimer = null;

  function checkConfirmation() {
    if (!armed || confirmSent) return;
    try {
      const text = (document.body ? document.body.innerText : '').slice(0, 20000);
      if (CONFIRM_RE.test(text)) {
        confirmSent = true;
        chrome.runtime.sendMessage({
          type: 'GUIDE_APPLIED',
          frameTop: IS_TOP_FRAME
        }).catch(() => {});
      }
    } catch (_e) { /* never break */ }
  }

  // -------------------------------------------------------------------------
  // Incoming messages
  // -------------------------------------------------------------------------

  function onRuntimeMessage(msg, _sender, sendResponse) {
    if (!msg || typeof msg !== 'object') return false;
    switch (msg.type) {
      case 'GUIDE_SCAN_REQ': {
        try { sendResponse(scanFields()); } catch (_e) { sendResponse({ fields: [], captcha: [] }); }
        return false;
      }
      case 'GUIDE_SCROLL': {
        if (msg.mode === 'submit') {
          scrollToSubmit();
        } else if (msg.mode === 'field' && msg.fieldKey) {
          const el = knownFields.get(msg.fieldKey) || findFieldAgain(msg.fieldKey);
          if (el) {
            try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_e) { /* best effort */ }
            focusRing(el);
            showBadge(el, 'To check · ' + (msg.label || labelFor(el)), 'warn', { ttl: 4200 });
          }
        }
        return false;
      }
      case 'AUTOFILL_RUN': {
        autofillRunning = true;
        autofillRunningSince = Date.now();
        // "Attaching resume…" on the first file input, until change fires.
        eachFillable((el) => {
          if (isFileResume(el)) {
            showBadge(el, 'Attaching resume…', 'busy', { ttl: 6000, id: 'attach' });
          }
        });
        scheduleReport(300);
        return false; // auto-fill.js in this frame must still see it
      }
      default:
        return false;
    }
  }

  function findFieldAgain(key) {
    // Elements can be re-rendered by SPA wizards: rescan for a matching key.
    let found = null;
    eachFillable((el) => {
      if (found) return;
      if (stableKey(el) === key) found = el;
    });
    return found;
  }

  function scrollToSubmit() {
    const candidates = document.querySelectorAll(
      'button, input[type="submit"], [role="button"], a[class*="submit" i]'
    );
    let best = null;
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      if (looksLikeSubmit(el)) { best = el; break; }
      if (!best) best = null;
    }
    if (!best) {
      for (const el of candidates) {
        if (isVisible(el)) { best = el; break; }
      }
    }
    if (best) {
      try { best.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_e) { /* ok */ }
      focusRing(best);
      showBadge(best, 'Submit here', 'submit', { ttl: 6000 });
    }
  }

  // -------------------------------------------------------------------------
  // Arm everything
  // -------------------------------------------------------------------------

  function armAll() {
    overlay();
    document.addEventListener('input', onFillEvent, { capture: true, passive: true });
    document.addEventListener('change', onFillEvent, { capture: true, passive: true });
    document.addEventListener('click', onMaybeSubmit, { capture: true, passive: true });
    document.addEventListener('submit', onMaybeSubmit, { capture: true, passive: true });

    try {
      const formObserver = new MutationObserver(() => {
        scheduleReport(700);
        if (confirmTimer) clearTimeout(confirmTimer);
        confirmTimer = setTimeout(checkConfirmation, 900);
      });
      formObserver.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    } catch (_e) { /* observer unavailable */ }

    chrome.runtime.onMessage.addListener(onRuntimeMessage);

    // Initial scan + confirmation check once the DOM settles.
    scheduleReport(700);
    setTimeout(checkConfirmation, 1200);
  }

  loadSettingsThenArm();
})();
