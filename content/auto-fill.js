// ApplyPilot — content/auto-fill.js
// The auto-apply copilot. Runs in ALL frames (v3): the service worker
// broadcasts {type:"AUTOFILL_RUN", profile, sessionId, jobContext, recipes,
// qaBank} to every frame of the active tab. Each frame fills its own fields;
// the overlay renders ONLY in the top frame (window.top === window guard) and
// non-top frames report progress with {frame:true} for the SW to relay.
// It fills application forms page by page, clicks Next/Continue, and ALWAYS
// stops before the final submit — the user reviews and submits personally.
// Shows a floating overlay log with Pause/Resume/Stop (top frame only).
//
// Safety rules:
//   - Never touches password fields or payment/card fields via the normal
//     dictionary fill. Password fields are ONLY ever filled by the explicit
//     user-triggered "Generate credentials" flow (NEEDS REVIEW, never
//     auto-submitted).
//   - Never guesses on questions it cannot map: logs "Skipped (needs your
//     answer)" and highlights the field for the user.
//   - Resume file inputs are attached via INJECT_RESUME_FILE (DataTransfer
//     injection) — never guessed at silently.
//   - Everything is wrapped so the page never breaks.
//
// v3 additions: shadow-DOM traversal, all-frames cooperation, file injection
// (click-to-select armed mode + dropzone fallback), Q&A-bank answers, form
// memory (learn-from-corrections), AI Draft buttons, teach-mode recorder,
// signup credential generation, PII redaction in every log line.

(() => {
  if (window.__applypilotAutoFill) return;
  window.__applypilotAutoFill = true;

  const IS_TOP_FRAME = (() => {
    try { return window.top === window; } catch (_e) { return false; }
  })();

  const MAX_PAGES = 15;
  const SETTLE_MIN_MS = 500;
  const SETTLE_QUIET_MS = 800;
  const SETTLE_MAX_MS = 5000;
  const PROGRESS_THROTTLE_MS = 300;
  const SUBMIT_RE = /submit|apply now|submit application|send application|submit your application/i;
  const NEXT_RE = /^(next|continue|forward|proceed|next page|next step)\b|^(›|→|>>)$/i;
  const NEVER_FILL_RE = /pass(word)?|cvv|cvc|csc|card ?number|credit ?card|debit ?card|expir(y|ation)|billing|payment|iban|routing number|ssn|social security/i;
  const OPEN_ENDED_RE = /why (do you|want)|describe|tell us about|cover letter/i;
  const DROPZONE_WAIT_MS = 500;
  const PICK_ARM_TIMEOUT_MS = 60000;
  const PICK_INPUT_WAIT_MS = 6000;

  const state = {
    running: false,
    paused: false,
    aborted: false,
    filled: [],
    reviewCount: 0,
    skipped: 0,
    page: 0,
    step: 0,
    planned: 1,
    lastProgressAt: 0,
    profile: null,
    sessionId: '',
    jobContext: null, // { jd, applyUrl, sourceUrl, site, detectedAt, sessionId } | null
    qaBank: [],      // v3: [{key,label,answer}]
    shadowFilled: 0, // v3: fields filled inside shadow roots (this frame)
    iframeFilled: 0  // v3: fills relayed from other frames (top frame only)
  };

  // Elements we filled/skipped this run (form memory arming), the exact
  // values we set (to detect manual CORRECTIONS, not echoes), and fields we
  // already prompted about.
  const memoryFields = new Set();
  const filledValues = new WeakMap();
  const memoryPrompted = new WeakSet();
  // Generated passwords on this page — never rendered anywhere.
  const secrets = new Set();

  // -------------------------------------------------------------------------
  // PII redaction (v3): every overlay log line, progress detail and console
  // output passes through redactPII. Emails → a***@***.com, phones keep only
  // country code + last 3 digits, passwords are never shown at all.
  // -------------------------------------------------------------------------

  function redactPII(s) {
    let out = String(s ?? '');
    try {
      out = out.replace(/([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+)/g, (_m, local, domain) => {
        const parts = String(domain).split('.');
        const tld = parts.length > 1 ? parts[parts.length - 1] : 'com';
        return (local[0] || '*') + '***@***.' + tld;
      });
      out = out.replace(/(\+?\d[\d\s\-().]{6,}\d)/g, (m) => {
        const digits = m.replace(/\D/g, '');
        if (digits.length < 7) return m;
        const cc = m.trim().startsWith('+') ? '+' + digits.slice(0, 2) : digits.slice(0, 2);
        return cc + ' ' + '*'.repeat(Math.max(digits.length - 5, 1)) + digits.slice(-3);
      });
      for (const secret of secrets) {
        if (secret) out = out.split(secret).join('•••••');
      }
    } catch (_e) { /* redaction must never throw */ }
    return out;
  }

  /** Console output with PII redacted. */
  function safeLog(...args) {
    try {
      // eslint-disable-next-line no-console
      console.log(...args.map((a) => (typeof a === 'string' ? redactPII(a) : a)));
    } catch (_e) { /* ignore */ }
  }

  // -------------------------------------------------------------------------
  // Utilities
  // -------------------------------------------------------------------------

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function waitWhilePaused() {
    while (state.paused && !state.aborted) await sleep(150);
  }

  function sendRuntime(msg) {
    try {
      chrome.runtime.sendMessage(msg).catch(() => {});
    } catch (_e) { /* SW unavailable — ignore */ }
  }

  function sendProgress(detail) {
    const now = Date.now();
    if (now - state.lastProgressAt < PROGRESS_THROTTLE_MS) return;
    state.lastProgressAt = now;
    const msg = {
      type: 'AUTOFILL_PROGRESS',
      step: state.step,
      total: Math.max(state.planned, state.step + 1),
      detail: redactPII(String(detail || ''))
    };
    if (!IS_TOP_FRAME) msg.frame = true; // SW relays frame progress to the panel
    sendRuntime(msg);
  }

  /** Set a value on any field the way frameworks expect (native setters + events). */
  function setValue(el, value) {
    try {
      const proto = el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : el instanceof HTMLSelectElement
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(el, value);
      else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    } catch (_e) {
      return false;
    }
  }

  /** Root that owns this element (document or a shadow root). */
  function rootOf(el) {
    try {
      return el.getRootNode ? (el.getRootNode() || document) : document;
    } catch (_e) {
      return document;
    }
  }

  /** All label-ish text associated with an input element, lowercased. */
  function hintFor(el) {
    const parts = [];
    try {
      const root = rootOf(el);
      if (el.name) parts.push(el.name);
      if (el.id) parts.push(el.id);
      if (el.getAttribute) {
        for (const attr of ['placeholder', 'autocomplete', 'aria-label', 'title', 'data-automation-id', 'data-testid']) {
          const v = el.getAttribute(attr);
          if (v) parts.push(v);
        }
      }
      // <label for=id>, wrapping label, aria-labelledby, fieldset legend.
      // Looked up in the element's OWN root (shadow roots included).
      if (el.id) {
        for (const label of root.querySelectorAll(`label[for="${CSS.escape(el.id)}"]`)) {
          parts.push(label.textContent || '');
        }
      }
      const wrap = el.closest('label');
      if (wrap) parts.push(wrap.textContent || '');
      const labelledBy = el.getAttribute?.('aria-labelledby');
      if (labelledBy) {
        for (const id of labelledBy.split(/\s+/)) {
          const ref = root.getElementById ? root.getElementById(id) : document.getElementById(id);
          if (ref) parts.push(ref.textContent || '');
        }
      }
      const legend = el.closest('fieldset')?.querySelector('legend');
      if (legend) parts.push(legend.textContent || '');
      // Preceding heading/label-ish text within the enclosing group.
      const group = el.closest('div,li,section,fieldset');
      if (group) {
        const heading = group.querySelector('label, .label, legend, h1, h2, h3, h4, p, span');
        if (heading && heading.textContent) parts.push(heading.textContent);
      }
    } catch (_e) { /* best effort */ }
    return parts.join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  /** Readable (original-case) label for prompts and logs. */
  function labelOf(el) {
    const candidates = [];
    try {
      if (el.getAttribute) {
        for (const attr of ['aria-label', 'placeholder', 'data-automation-id', 'data-testid']) {
          const v = el.getAttribute(attr);
          if (v) candidates.push(v);
        }
      }
      const root = rootOf(el);
      if (el.id) {
        for (const label of root.querySelectorAll(`label[for="${CSS.escape(el.id)}"]`)) {
          candidates.push(label.textContent || '');
        }
      }
      const wrap = el.closest('label');
      if (wrap) candidates.push(wrap.textContent || '');
      if (el.name) candidates.push(el.name);
      if (el.id) candidates.push(el.id);
    } catch (_e) { /* best effort */ }
    for (const c of candidates) {
      const t = String(c || '').replace(/\s+/g, ' ').trim();
      if (t) return t.slice(0, 80);
    }
    return 'this field';
  }

  function highlight(el) {
    try {
      el.style.outline = '2px solid #f59e0b';
      el.style.outlineOffset = '1px';
    } catch (_e) { /* ignore */ }
  }

  /** NEEDS REVIEW styling; removed by the first manual edit. */
  function needsReviewStyle(el) {
    try {
      el.style.outline = '2px dashed #f59e0b';
      el.style.outlineOffset = '1px';
      el.classList.add('ap-needs-review');
      el.addEventListener('input', () => {
        try {
          el.style.outline = '';
          el.classList.remove('ap-needs-review');
        } catch (_e) { /* ignore */ }
      }, { once: true });
    } catch (_e) { /* ignore */ }
  }

  // -------------------------------------------------------------------------
  // Value derivation from the profile (never invented)
  // -------------------------------------------------------------------------

  function yearsOfExperience(profile) {
    let earliest = null;
    let latest = null;
    for (const e of profile.experience || []) {
      for (const v of [e.start, e.end]) {
        const m = String(v || '').match(/(19|20)\d{2}/);
        if (!m) continue;
        const y = parseInt(m[0], 10);
        if (earliest === null || y < earliest) earliest = y;
        if (latest === null || y > latest) latest = y;
      }
    }
    if (earliest === null) return '';
    const end = Math.max(latest || earliest, new Date().getFullYear());
    const years = end - earliest;
    return years > 0 ? String(years) : '';
  }

  function latestExperience(profile) {
    return (profile.experience || [])[0] || null;
  }

  function linkUrl(profile, labelRe) {
    const link = (profile.basics?.links || []).find((l) => labelRe.test(l.label || '') || labelRe.test(l.url || ''));
    return link ? link.url : '';
  }

  function coverLetterFor(profile) {
    const exp = latestExperience(profile);
    const role = exp?.role || 'professional';
    const skills = (profile.skills || []).slice(0, 3).join(', ');
    const parts = [
      `I am applying for this position because it aligns closely with my background as a ${role}.`
    ];
    if (skills) parts.push(`In my current work I use ${skills} daily, and I am confident those skills transfer well to this role.`);
    parts.push('I would welcome the opportunity to discuss how my experience can contribute to your team.');
    return parts.join(' ');
  }

  function degreeLevelOf(profile) {
    const edu = (profile.education || [])[0];
    const d = `${edu?.degree || ''} ${edu?.field || ''}`.toLowerCase();
    if (/ph\.?d|doctor/.test(d)) return 'phd';
    if (/master/.test(d)) return 'master';
    if (/bachelor|\bb\.?s\.?c?\b|\bb\.?a\.?\b|undergraduate degree/.test(d)) return 'bachelor';
    if (/associate/.test(d)) return 'associate';
    if (/high school|secondary|diploma/.test(d)) return 'high school';
    return edu ? 'bachelor' : ''; // has education but unknown level → don't guess
  }

  /** Site or host name of the job context, else the company — never invented. */
  function jobSourceName(ctx) {
    if (!ctx) return '';
    const hostOf = (raw) => {
      try {
        return new URL(raw).hostname.replace(/^www\./, '');
      } catch (_e) {
        return '';
      }
    };
    if (ctx.site && ctx.site !== 'generic') return ctx.site;
    const host = hostOf(ctx.sourceUrl || ctx.jd?.url || '');
    if (host) return host;
    return ctx.jd?.company || '';
  }

  // -------------------------------------------------------------------------
  // Field dictionary: matcher regexes over the combined hint text.
  // Order matters: more specific defs come first.
  // -------------------------------------------------------------------------

  const FIELD_DEFS = [
    { key: 'firstName', re: /first[ _-]?name|given[ _-]?name|\bfname\b/, value: (p) => (p.basics?.name || '').split(' ')[0] || '' },
    { key: 'lastName', re: /last[ _-]?name|surname|family[ _-]?name|\blname\b/, value: (p) => { const t = (p.basics?.name || '').split(' '); return t.length > 1 ? t[t.length - 1] : ''; } },
    { key: 'fullName', re: /full[ _-]?name|^name$|applicant[ _-]?name|candidate[ _-]?name|your name/, value: (p) => p.basics?.name || '' },
    { key: 'email', re: /e-?mail/, value: (p) => p.basics?.email || '' },
    { key: 'phone', re: /phone|mobile|telephone|contact[ _-]?number|cell[ _-]?number|cellphone/, value: (p) => p.basics?.phone || '' },
    { key: 'linkedin', re: /linked[ _-]?in/, value: (p) => linkUrl(p, /linkedin/i) },
    { key: 'github', re: /git[ _-]?hub/, value: (p) => linkUrl(p, /github/i) },
    { key: 'portfolio', re: /portfolio|personal[ _-]?(site|website|url)|web ?site|home ?page|your url/, value: (p) => linkUrl(p, /portfolio|website/i) },
    { key: 'coverLetter', re: /cover[ _-]?letter|why do you want|why are you interested|why (do|does) (you|this)|motivation|tell us about you/, value: coverLetterFor, multiline: true },
    { key: 'yearsOfExp', re: /years? of (work )?experience|how many years|experience.{0,20}years/, value: yearsOfExperience },
    { key: 'currentCompany', re: /current (company|employer)|company[ _-]?name|most recent (company|employer)|organization|organisation/, value: (p) => latestExperience(p)?.company || '' },
    { key: 'location', re: /location|current city|where do you live|city and (state|country)|your city/, value: (p) => p.basics?.location || '' },
    { key: 'school', re: /school|university|college|institution|campus/, value: (p) => (p.education || [])[0]?.school || '' },
    { key: 'degree', re: /degree|field of study|major|education level|highest (level|qualification)/, value: (p) => (p.education || [])[0]?.degree || '' },
    // v2 additions: filled ONLY from the tab's job context — never guessed
    // when jobContext is null (the value functions return '' in that case).
    { key: 'jobTitle', re: /position applied|job title|which (role|position|job)|what (role|position|job)|role (you'?re? )?(are )?apply|position (you'?re? )?(are )?apply|requisition title|title of the (job|position|role)/, value: (p, ctx) => ctx?.jd?.title || '' },
    { key: 'howDidYouHear', re: /how did you (hear|find|learn)|where did you (find|hear)|referral source|source of (the|this) (job|application|role)/, value: (p, ctx) => { const name = jobSourceName(ctx); return name ? `Found the role on ${name} job listing` : ''; } }
  ];

  /** Question contexts we only answer with an explicit NEEDS REVIEW. */
  const AUTHORIZED_QUESTION_RE = /are you legally authorized|legally authorized to work|authorized to work in/i;
  const SPONSORSHIP_QUESTION_RE = /sponsorship|sponsor|visa|work permit|require now or in the future/i;

  function isFileResumeInput(el) {
    if (!(el instanceof HTMLInputElement) || el.type !== 'file') return false;
    const hint = hintFor(el);
    return /resume|curriculum|cv\b|attachment|upload/.test(hint) || /\.(pdf|docx?)/i.test(el.accept || '');
  }

  // -------------------------------------------------------------------------
  // Q&A bank matching (v3) — matchQABank-style, implemented locally because
  // content scripts are IIFEs and cannot import core/qa-bank.js. Normalized
  // label, case-insensitive substring both ways against entry.key and
  // entry.label.
  // -------------------------------------------------------------------------

  function normalizeLabel(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  function qaMatch(hint, entries) {
    if (!Array.isArray(entries) || !entries.length) return null;
    const norm = normalizeLabel(hint);
    if (norm.length < 3) return null;
    for (const entry of entries) {
      if (!entry) continue;
      for (const key of [entry.key, entry.label]) {
        const k = normalizeLabel(key);
        if (k.length < 3) continue;
        if (norm.includes(k) || k.includes(norm)) return entry;
      }
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Teach-mode recipes (v3): stable selectors + shadow paths
  // -------------------------------------------------------------------------

  function cssAttrValue(v) {
    return String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  /** Stable CSS selector for an element: id > data-automation-id >
   *  data-testid > nth-of-type path (relative to the nearest id'd ancestor,
   *  body, or the enclosing shadow root). */
  function stableSelector(el) {
    try {
      if (el.id) return '#' + CSS.escape(el.id);
      for (const attr of ['data-automation-id', 'data-testid']) {
        const v = el.getAttribute && el.getAttribute(attr);
        if (v) return `${el.tagName.toLowerCase()}[${attr}="${cssAttrValue(v)}"]`;
      }
      const parts = [];
      let node = el;
      while (node && node !== document.body && node !== document.documentElement && node.parentElement) {
        const tag = node.tagName.toLowerCase();
        let idx = 1;
        let sib = node.previousElementSibling;
        while (sib) {
          if (sib.tagName === node.tagName) idx += 1;
          sib = sib.previousElementSibling;
        }
        parts.unshift(`${tag}:nth-of-type(${idx})`);
        node = node.parentElement;
        if (node && node.id) return `#${CSS.escape(node.id)}>` + parts.join('>');
      }
      if (node === document.body) return 'body>' + parts.join('>');
      return parts.join('>') || el.tagName.toLowerCase();
    } catch (_e) {
      return el.tagName ? el.tagName.toLowerCase() : 'unknown';
    }
  }

  /** Host chain (outermost first) for elements inside shadow roots. */
  function shadowPathFor(el) {
    const hosts = [];
    try {
      const path = el.composedPath ? el.composedPath() : [];
      for (const node of path) {
        if (node instanceof ShadowRoot && node.host) hosts.push(stableSelector(node.host));
      }
    } catch (_e) { /* best effort */ }
    return hosts.reverse();
  }

  function resolveRecipeEntry(entry) {
    try {
      let root = document;
      const shadowPath = Array.isArray(entry.shadowPath) ? entry.shadowPath : [];
      for (const seg of shadowPath) {
        const host = root.querySelector(seg);
        if (!host || !host.shadowRoot) return null;
        root = host.shadowRoot;
      }
      return root.querySelector(entry.selector) || null;
    } catch (_e) {
      return null;
    }
  }

  /**
   * Build {el → entry} map (exact selector + shadow-path resolution) plus a
   * label→entry index for the fallback label match.
   */
  function buildRecipeIndexes(recipes) {
    const byEl = new Map();
    const byLabel = new Map();
    if (!recipes || typeof recipes !== 'object') return { byEl, byLabel };
    const host = location.hostname;
    const bare = host.replace(/^www\./, '');
    const key = Object.keys(recipes).find((k) => k === host || k === bare || k.replace(/^www\./, '') === bare);
    const recipe = key ? recipes[key] : null;
    if (!recipe || !Array.isArray(recipe.entries)) return { byEl, byLabel };
    for (const entry of recipe.entries) {
      if (!entry || !entry.selector) continue;
      const el = resolveRecipeEntry(entry);
      if (el) byEl.set(el, entry);
      const label = normalizeLabel(entry.label);
      if (label) byLabel.set(label, entry);
    }
    return { byEl, byLabel };
  }

  // -------------------------------------------------------------------------
  // Shadow-DOM field collection (v3)
  // -------------------------------------------------------------------------

  /** All inputs/selects/textareas in the document AND inside shadow roots. */
  function collectFields() {
    const out = [];
    const walk = (root, shadow) => {
      try {
        for (const el of root.querySelectorAll('input, textarea, select')) out.push({ el, shadow });
        for (const el of root.querySelectorAll('*')) {
          if (el.shadowRoot) walk(el.shadowRoot, true);
        }
      } catch (_e) { /* best effort */ }
    };
    walk(document, false);
    return out;
  }

  function isFillable(el) {
    try {
      if (el instanceof HTMLInputElement) {
        const t = el.type.toLowerCase();
        if (['hidden', 'button', 'submit', 'reset', 'image'].includes(t)) return false;
        if (t === 'password') return false; // never via dictionary fill
        if (t === 'file') return false;     // handled separately
      }
      if (NEVER_FILL_RE.test(hintFor(el))) return false; // payment etc.
      return !el.disabled && el.readOnly !== true && visible(el);
    } catch (_e) {
      return false;
    }
  }

  /** [{el, shadow}] entries that qualify for dictionary filling. */
  function candidateEntries() {
    return collectFields().filter((e) => isFillable(e.el));
  }

  /** v2-compat: just the elements. */
  function candidateFields() {
    return candidateEntries().map((e) => e.el);
  }

  // -------------------------------------------------------------------------
  // Overlay UI (shadow DOM so page styles never clash; content.css injected
  // inside the shadow root from the web-accessible stylesheet). Top frame
  // only — non-top frames get a stub that forwards log lines to the SW as
  // AUTOFILL_PROGRESS with frame:true.
  // -------------------------------------------------------------------------

  let overlay = makeStubOverlay();

  /** Non-top frame "overlay": forwards every line to the SW (frame:true). */
  function makeStubOverlay() {
    return {
      log(text, _kind) {
        sendProgress(text);
      },
      setState(_text, _cls) { /* no UI in frames */ },
      finish() { /* no UI in frames */ }
    };
  }

  async function createOverlay() {
    const old = document.getElementById('applypilot-autofill-host');
    if (old) old.remove();
    const host = document.createElement('div');
    host.id = 'applypilot-autofill-host';
    host.style.cssText = 'position:fixed;z-index:2147483646;bottom:16px;right:16px;margin:0;';
    const root = host.attachShadow({ mode: 'open' });

    // Pull in the shared stylesheet; keep a minimal fallback if unavailable.
    let cssText = `
      .ap-panel{position:fixed;bottom:16px;right:16px;width:320px;background:#fff;border-radius:12px;
        box-shadow:0 8px 30px rgba(15,23,42,.25);font:13px/1.45 system-ui,sans-serif;color:#0f172a;overflow:hidden}
      .ap-head{background:#2563eb;color:#fff;padding:10px 12px;font-weight:600}
      .ap-head small{display:block;font-weight:400;opacity:.85;font-size:11px}
      .ap-log{max-height:180px;overflow-y:auto;padding:8px 12px}
      .ap-line{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px;padding:2px 0;border-bottom:1px solid #f1f5f9}
      .ap-line.ok{color:#15803d}.ap-line.review{color:#b45309;font-weight:600}.ap-line.skip{color:#64748b}
      .ap-line.frame{color:#b45309}
      .ap-state{padding:8px 12px;font-weight:600}
      .ap-state.running{color:#2563eb}.ap-state.paused{color:#b45309}.ap-state.done{color:#15803d}
      .ap-actions{display:flex;gap:8px;padding:0 12px 12px}
      .ap-btn{flex:1;border:0;border-radius:8px;padding:6px 0;font-weight:600;cursor:pointer}
      .ap-btn.primary{background:#2563eb;color:#fff}.ap-btn.ghost{background:#e2e8f0;color:#0f172a}
      .ap-btn.danger{background:#dc2626;color:#fff}
    `;
    try {
      const cssUrl = chrome.runtime.getURL('content/content.css');
      const resp = await fetch(cssUrl);
      if (resp.ok) cssText = await resp.text();
    } catch (_e) { /* fallback styles above */ }

    const style = document.createElement('style');
    style.textContent = cssText;
    root.appendChild(style);

    const panel = document.createElement('div');
    panel.className = 'ap-panel';
    panel.innerHTML = `
      <div class="ap-head">ApplyPilot Auto-fill
        <small class="ap-sub">Never submits — you stay in control</small>
      </div>
      <div class="ap-state running" data-role="state">Scanning page…</div>
      <div class="ap-log" data-role="log"></div>
      <div class="ap-actions">
        <button class="ap-btn primary" data-role="pause">Pause</button>
        <button class="ap-btn danger" data-role="stop">Stop</button>
      </div>
    `;
    root.appendChild(panel);
    document.documentElement.appendChild(host);

    const logEl = panel.querySelector('[data-role=log]');
    const stateEl = panel.querySelector('[data-role=state]');
    const pauseBtn = panel.querySelector('[data-role=pause]');
    const stopBtn = panel.querySelector('[data-role=stop]');

    pauseBtn.addEventListener('click', () => {
      state.paused = !state.paused;
      pauseBtn.textContent = state.paused ? 'Resume' : 'Pause';
      stateEl.textContent = state.paused ? 'Paused' : 'Running';
      stateEl.className = 'ap-state ' + (state.paused ? 'paused' : 'running');
    });
    stopBtn.addEventListener('click', () => {
      state.aborted = true;
      state.paused = false;
      stateEl.textContent = 'Stopped';
      stateEl.className = 'ap-state done';
      pauseBtn.disabled = true;
    });

    overlay = {
      log(text, kind) {
        const line = document.createElement('div');
        line.className = 'ap-line ' + (kind || '');
        line.textContent = redactPII(text); // PII redaction on every line
        logEl.appendChild(line);
        logEl.scrollTop = logEl.scrollHeight;
      },
      setState(text, cls) {
        stateEl.textContent = text;
        stateEl.className = 'ap-state ' + cls;
      },
      finish() {
        pauseBtn.disabled = true;
      }
    };
    return overlay;
  }

  // -------------------------------------------------------------------------
  // Filling logic
  // -------------------------------------------------------------------------

  function visible(el) {
    try {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return false;
      const style = getComputedStyle(el);
      return style.visibility !== 'hidden' && style.display !== 'none';
    } catch (_e) {
      return true;
    }
  }

  /** Pick the field def for an element hint (first match wins). */
  function defFor(hint) {
    return FIELD_DEFS.find((def) => def.re.test(hint)) || null;
  }

  /** Open-ended textarea → AI Draft candidate (v3). */
  function isOpenEnded(el, hint, def) {
    if (!(el instanceof HTMLTextAreaElement)) return false;
    if (OPEN_ENDED_RE.test(hint)) return true;
    return (el.rows || 0) >= 3 && !def;
  }

  /** Answer yes/no radios/selects. Returns {status, label} or null. */
  function answerChoice(el, hint, def, qaEntry) {
    // Q&A bank first (v3): notice/relocation/CTC/work-auth style questions.
    if (qaEntry) {
      const answer = String(qaEntry.answer || '').trim();
      const knockout = AUTHORIZED_QUESTION_RE.test(hint) || SPONSORSHIP_QUESTION_RE.test(hint);
      if (answer) {
        if (el instanceof HTMLSelectElement) {
          const opt = el.options && Array.from(el.options).find((o) => {
            const text = o.textContent.trim().toLowerCase();
            if (text.includes(answer.toLowerCase().slice(0, Math.max(12, answer.length)))) return true;
            const yesNo = answer.trim().slice(0, 3).toLowerCase();
            return (yesNo === 'yes' || yesNo === 'no ') && text.startsWith(yesNo.trim());
          });
          if (opt) {
            el.value = opt.value;
            setValue(el, opt.value);
            return { status: knockout ? 'review' : 'ok', label: `Q&A Brain → ${labelOf(el)}${knockout ? ' (NEEDS REVIEW)' : ''}` };
          }
        } else if (el instanceof HTMLInputElement && el.type === 'radio') {
          const root = rootOf(el);
          const group = el.name
            ? Array.from(root.querySelectorAll(`input[type=radio][name="${CSS.escape(el.name)}"]`))
            : [el];
          const target = group.find((r) => {
            const lab = (r.closest('label')?.textContent || r.value || hintFor(r)).trim().toLowerCase();
            return lab.includes(answer.toLowerCase().slice(0, 12));
          });
          if (target) {
            target.checked = true;
            target.dispatchEvent(new Event('change', { bubbles: true }));
            return { status: knockout ? 'review' : 'ok', label: `Q&A Brain → ${labelOf(el)}${knockout ? ' (NEEDS REVIEW)' : ''}` };
          }
        }
      }
    }

    let value = def ? def.value(state.profile, state.jobContext) : '';
    if (el instanceof HTMLSelectElement) {
      const options = Array.from(el.options);
      if (/authorized to work/.test(hint)) {
        const yes = options.find((o) => /^yes\b/i.test(o.textContent));
        if (yes) { el.value = yes.value; setValue(el, yes.value); return { status: 'review', label: 'Work authorization → Yes (NEEDS REVIEW)' }; }
      }
      const opt = options.find((o) => o.textContent.toLowerCase().includes(String(value).toLowerCase()));
      if (opt && value) { el.value = opt.value; setValue(el, opt.value); return { status: 'ok', label: def.key }; }
      return { status: 'skip' };
    }

    // Radio group: find all inputs with the same name (within this root).
    if (el instanceof HTMLInputElement && el.type === 'radio') {
      const root = rootOf(el);
      const group = el.name
        ? Array.from(root.querySelectorAll(`input[type=radio][name="${CSS.escape(el.name)}"]`))
        : [el];
      const groupHint = group.map(hintFor).join(' ');
      if (AUTHORIZED_QUESTION_RE.test(groupHint)) {
        const yes = group.find((r) => /^yes\b/i.test((r.closest('label')?.textContent || r.value || hintFor(r)).trim()));
        if (yes) {
          yes.checked = true;
          yes.dispatchEvent(new Event('change', { bubbles: true }));
          return { status: 'review', label: 'Work authorization → Yes (NEEDS REVIEW)' };
        }
      }
      if (SPONSORSHIP_QUESTION_RE.test(groupHint)) {
        return { status: 'skip' }; // no profile flag — never guess
      }
      if (def) {
        const value2 = String(def.value(state.profile, state.jobContext) || '').toLowerCase();
        const match = group.find((r) => {
          const lab = (r.closest('label')?.textContent || r.value || hintFor(r)).trim().toLowerCase();
          return value2 && lab.includes(value2.slice(0, Math.min(12, value2.length)));
        });
        if (match) {
          match.checked = true;
          match.dispatchEvent(new Event('change', { bubbles: true }));
          return { status: 'ok', label: def.key };
        }
      }
      return { status: 'skip' };
    }
    return null;
  }

  /** Fill one page. Returns the number of fields filled. */
  async function fillPage(recipeIndexes) {
    const entries = candidateEntries();
    let filledThisPage = 0;
    for (const { el, shadow } of entries) {
      if (state.aborted) break;
      await waitWhilePaused();
      if (state.aborted) break;

      const prefix = shadow ? '[shadow] ' : '';
      const hint = hintFor(el);
      const def = defFor(hint);
      memoryFields.add(el);

      // --- v3: teach-mode recipe FIRST (exact selector, fallback label) ---
      const recipeEntry = recipeIndexes.byEl.get(el) ||
        (hint.length >= 3 ? labelRecipeMatch(recipeIndexes, hint) : null);
      if (recipeEntry && recipeEntry.value != null && String(recipeEntry.value) !== '') {
        if (setValue(el, recipeEntry.value)) {
          filledValues.set(el, String(recipeEntry.value));
          state.filled.push(recipeEntry.label || 'recipe');
          filledThisPage += 1;
          if (shadow) state.shadowFilled += 1;
          overlay.log(`${prefix}[recipe] ${recipeEntry.label || 'field'} → filled`, 'ok');
          state.step += 1;
          sendProgress(recipeEntry.label || 'recipe');
        }
        continue;
      }

      // --- choice questions (radios, selects) ---
      if (el instanceof HTMLSelectElement || (el instanceof HTMLInputElement && el.type === 'radio')) {
        const qaEntry = qaMatch(hint, state.qaBank);
        if (!def && !qaEntry) {
          state.skipped += 1;
          overlay.log('Skipped (needs your answer)', 'skip');
          highlight(el);
          continue;
        }
        const result = answerChoice(el, hint, def, qaEntry);
        if (result && result.status === 'ok') {
          if (qaEntry) filledValues.set(el, String(qaEntry.answer || ''));
          state.filled.push(result.label);
          filledThisPage += 1;
          if (shadow) state.shadowFilled += 1;
          overlay.log(`${prefix}Filling: ${result.label} → filled`, 'ok');
          state.step += 1;
          sendProgress(result.label);
        } else if (result && result.status === 'review') {
          state.reviewCount += 1;
          overlay.log(`${prefix}Filling: ${result.label}`, 'review');
          state.step += 1;
          sendProgress(result.label.toLowerCase().includes('review') ? result.label : 'question (needs review)');
        } else {
          state.skipped += 1;
          overlay.log('Skipped (needs your answer)', 'skip');
          highlight(el);
        }
        continue;
      }

      // --- dictionary fill (profile-derived, never invented) ---
      const qaEntry = qaMatch(hint, state.qaBank);
      if (def) {
        const value = def.value(state.profile, state.jobContext);
        if (value) {
          if (setValue(el, value)) {
            filledValues.set(el, String(value));
            state.filled.push(def.key);
            filledThisPage += 1;
            if (shadow) state.shadowFilled += 1;
            overlay.log(`${prefix}Filling: ${def.key} → filled`, 'ok');
            state.step += 1;
            sendProgress(def.key);
            // Open-ended answers (cover letter etc.) also get an AI Draft
            // button so the user can upgrade the template fill.
            if (def.multiline && IS_TOP_FRAME) armAiDraftButton(el, labelOf(el));
          }
          continue;
        }
        if (qaEntry && qaEntry.answer && setValue(el, qaEntry.answer)) {
          filledValues.set(el, String(qaEntry.answer));
          state.filled.push(qaEntry.label || qaEntry.key || 'qa');
          filledThisPage += 1;
          if (shadow) state.shadowFilled += 1;
          overlay.log(`${prefix}Filling: ${qaEntry.label || qaEntry.key} → from Q&A Brain`, 'ok');
          state.step += 1;
          sendProgress(qaEntry.label || qaEntry.key || 'Q&A Brain');
          continue;
        }
        state.skipped += 1;
        overlay.log(`Skipped: ${def.key} not in your profile (needs your answer)`, 'skip');
        highlight(el);
        continue;
      }

      // --- v3: Q&A bank for open text fields (notice, CTC, relocation…) ---
      if (qaEntry && qaEntry.answer) {
        if (setValue(el, qaEntry.answer)) {
          filledValues.set(el, String(qaEntry.answer));
          state.filled.push(qaEntry.label || qaEntry.key || 'qa');
          filledThisPage += 1;
          if (shadow) state.shadowFilled += 1;
          overlay.log(`${prefix}Filling: ${qaEntry.label || qaEntry.key} → from Q&A Brain`, 'ok');
          state.step += 1;
          sendProgress(qaEntry.label || qaEntry.key || 'Q&A Brain');
        }
        continue;
      }

      // Unknown free-text question: never guess; arm an AI Draft button for
      // open-ended textareas (v3).
      if (hint && hint.length > 3) {
        state.skipped += 1;
        overlay.log('Skipped (needs your answer)', 'skip');
        highlight(el);
      }
      if (isOpenEnded(el, hint, def) && IS_TOP_FRAME) {
        armAiDraftButton(el, labelOf(el));
      }
    }

    // Signup form support (v3): 2+ password fields near apply markers.
    armSignupCredentialsIfApplicable();

    // Resume file inputs — attached via INJECT_RESUME_FILE (panel button);
    // still surfaced honestly here.
    const fileInputs = collectFields()
      .map((e) => e.el)
      .filter((el) => el instanceof HTMLInputElement && el.type === 'file')
      .filter(isFileResumeInput);
    for (const fi of fileInputs) {
      overlay.log('Resume upload: click Attach on the review panel', 'review');
      state.reviewCount += 1;
      highlight(fi.closest('label, .upload, div') || fi);
    }
    return filledThisPage;
  }

  /** Recipe fallback: match the field hint against recorded labels. */
  function labelRecipeMatch(recipeIndexes, hint) {
    const norm = normalizeLabel(hint);
    if (!norm || norm.length < 3) return null;
    for (const [label, entry] of recipeIndexes.byLabel) {
      if (label === norm || label.includes(norm) || norm.includes(label)) return entry;
    }
    return null;
  }

  /** Find the primary action button on the page. */
  function findActionButton() {
    const buttons = Array.from(document.querySelectorAll(
      'button, [role="button"], input[type=submit], input[type=button], a[role=button]'
    )).filter((b) => visible(b) && !b.disabled);
    let best = null;
    for (const b of buttons) {
      const label = [
        b.getAttribute('aria-label'),
        b.getAttribute('title'),
        b.getAttribute('value'),
        b.textContent
      ].filter(Boolean).map((s) => s.replace(/\s+/g, ' ').trim()).join(' ');
      if (!label) continue;
      if (SUBMIT_RE.test(label)) return { button: b, kind: 'submit' };
      if (!best && NEXT_RE.test(label)) best = { button: b, kind: 'next' };
    }
    return best;
  }

  /** Wait for the DOM to settle after a click (min delay + mutation quiet). */
  function waitForSettle() {
    return new Promise((resolve) => {
      let timer = null;
      const start = Date.now();
      const done = () => {
        observer.disconnect();
        clearTimeout(timer);
        setTimeout(resolve, SETTLE_MIN_MS - Math.min(SETTLE_MIN_MS, Date.now() - start));
      };
      const observer = new MutationObserver(() => {
        clearTimeout(timer);
        if (Date.now() - start > SETTLE_MAX_MS) return done();
        timer = setTimeout(done, SETTLE_QUIET_MS);
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      timer = setTimeout(done, SETTLE_QUIET_MS);
    });
  }

  // -------------------------------------------------------------------------
  // Trapped-field warning (v3, top frame): iframes we cannot reach from here
  // that look like they contain the application form.
  // -------------------------------------------------------------------------

  function countUnreachableFormFrames() {
    let n = 0;
    try {
      for (const f of document.querySelectorAll('iframe')) {
        const src = f.src || '';
        if (!src) continue;
        let cross = false;
        try {
          if (!f.contentDocument) cross = true; // null → cross-origin
        } catch (_e) {
          cross = true; // threw → cross-origin
        }
        if (!cross) continue;
        if (/apply|application|job|form|workday|greenhouse|lever|icims|taleo|smartrecruiters|jobvite|ashby/i.test(src)) n += 1;
      }
    } catch (_e) { /* best effort */ }
    return n;
  }

  function warnTrappedIframes() {
    if (!IS_TOP_FRAME) return;
    const n = countUnreachableFormFrames();
    if (n > 0) {
      overlay.log(
        `[iframe] ${n} field area${n > 1 ? 's' : ''} detected in cross-origin frames — extension is running in all frames; if nothing fills, the site blocked it`,
        'frame'
      );
    }
    return n;
  }

  // -------------------------------------------------------------------------
  // File injection (v3) — findAllFileInputs → scoreResumeInput →
  // base64ToFile → injectFileIntoInput (+ dropzone fallback, click-to-select
  // armed mode).
  // -------------------------------------------------------------------------

  /** Recursive (shadow-DOM included) finder for file inputs. */
  function findAllFileInputs() {
    const out = [];
    const walk = (root) => {
      try {
        for (const el of root.querySelectorAll('input[type=file]')) out.push(el);
        for (const el of root.querySelectorAll('*')) {
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      } catch (_e) { /* best effort */ }
    };
    walk(document);
    return out;
  }

  /** Heuristic score: +10 resume/cv/curriculum, −15 cover/portfolio/
   *  transcript/photo, +3 accept pdf/doc, +2 enabled. */
  function scoreResumeInput(el) {
    let score = 0;
    try {
      const hint = hintFor(el);
      if (/resume|cv\b|curriculum/.test(hint)) score += 10;
      if (/cover|portfolio|transcript|photo/.test(hint)) score -= 15;
      if (/\.(pdf|docx?)(\b|,|;)/i.test(el.accept || '')) score += 3;
      if (!el.disabled) score += 2;
    } catch (_e) { /* best effort */ }
    return score;
  }

  function base64ToFile(base64, filename, mimeType) {
    const bin = atob(String(base64 || ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], filename || 'resume.docx', { type: mimeType || 'application/octet-stream' });
  }

  function injectFileIntoInput(input, file) {
    const dt = new DataTransfer();
    dt.items.add(file);
    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files');
    if (desc && desc.set) desc.set.call(input, dt.files);
    else input.files = dt.files; // best effort
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    try {
      input.style.outline = '2px solid #15803d';
      input.style.outlineOffset = '1px';
      const box = input.closest('[class*="drop"], [class*="upload"], label, div');
      if (box) box.style.outline = '2px solid #15803d';
    } catch (_e) { /* ignore */ }
    return true;
  }

  function snapshotUploadUi(container) {
    try {
      return `${container.innerText.length}:${container.querySelectorAll('*').length}:${container.className || ''}`;
    } catch (_e) {
      return String(Date.now());
    }
  }

  /** After 500ms with no visible upload-state change, dispatch a synthetic
   *  DragEvent("drop") on the dropzone parent. */
  function scheduleDropzoneFallback(input, file) {
    setTimeout(() => {
      try {
        const container = input.closest('[class*="drop"], [class*="upload"], label, div, section') ||
          input.parentElement || input;
        const before = snapshotUploadUi(container);
        if (snapshotUploadUi(container) !== before) return; // UI reacted — done
        const dt = new DataTransfer();
        dt.items.add(file);
        const target = container.closest('[class*="drop"], [class*="upload"]') ||
          container.parentElement || container;
        let ev;
        try {
          ev = new DragEvent('drop', { bubbles: true, composed: true, dataTransfer: dt });
        } catch (_e) {
          ev = new Event('drop', { bubbles: true, composed: true });
        }
        target.dispatchEvent(ev);
        if (overlay) overlay.log('Upload UI did not react — dispatched synthetic drop on the dropzone', 'review');
      } catch (_e) { /* best effort */ }
    }, DROPZONE_WAIT_MS);
  }

  // Click-to-select armed mode: intercept the next click, wait for the
  // lazily-created <input type=file>, then inject into it.
  let pickArmed = null;

  function disarmClickToSelect(silent) {
    if (!pickArmed) return;
    try { document.removeEventListener('click', pickArmed.handler, true); } catch (_e) { /* ignore */ }
    try { document.removeEventListener('keydown', pickArmed.cancel, true); } catch (_e) { /* ignore */ }
    if (pickArmed.observer) pickArmed.observer.disconnect();
    if (pickArmed.timer) clearTimeout(pickArmed.timer);
    if (pickArmed.scan) clearInterval(pickArmed.scan);
    if (pickArmed.hint && !silent) pickArmed.hint.remove();
    pickArmed = null;
  }

  function armClickToSelect(payload) {
    if (!payload || !payload.base64) return;
    if (pickArmed) disarmClickToSelect(true);
    const file = base64ToFile(payload.base64, payload.filename, payload.mimeType);
    const baseline = new Set(findAllFileInputs());

    const hint = document.createElement('div');
    hint.className = 'ap-pick-hint';
    hint.style.cssText =
      'position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:2147483646;' +
      'background:#0f172a;color:#fff;border-radius:10px;padding:8px 16px;font:600 12.5px/1.4 ' +
      'system-ui,sans-serif;pointer-events:none;box-shadow:0 6px 20px rgba(15,23,42,.35);';
    hint.textContent = 'ApplyPilot: click the page\'s upload control to attach your resume (Esc cancels)';
    document.documentElement.appendChild(hint);

    const tryInject = (input) => {
      injectFileIntoInput(input, file);
      scheduleDropzoneFallback(input, file);
      if (overlay) overlay.log(`Resume injected into lazily-created file input (${labelOf(input)})`, 'ok');
      disarmClickToSelect(true);
    };

    const scanForNewInput = () => {
      for (const input of findAllFileInputs()) {
        if (!baseline.has(input)) return input;
      }
      return null;
    };

    const waitForInput = () => new Promise((resolve) => {
      const observer = new MutationObserver(() => {
        const found = scanForNewInput();
        if (found) { cleanup(); resolve(found); }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      const scan = setInterval(() => {
        const found = scanForNewInput();
        if (found) { cleanup(); resolve(found); }
      }, 300);
      const timer = setTimeout(() => { cleanup(); resolve(null); }, PICK_INPUT_WAIT_MS);
      const cleanup = () => {
        observer.disconnect();
        clearInterval(scan);
        clearTimeout(timer);
      };
    });

    pickArmed = {
      hint,
      observer: null,
      timer: null,
      scan: null,
      cancel: (e) => {
        if (e.key === 'Escape') disarmClickToSelect(false);
      },
      handler: (e) => {
        e.preventDefault();
        e.stopPropagation();
        waitForInput().then((input) => {
          if (input) tryInject(input);
          else if (overlay) overlay.log('No upload input appeared after the click — pick it manually', 'skip');
        }).catch(() => {});
      }
    };
    document.addEventListener('click', pickArmed.handler, true);
    document.addEventListener('keydown', pickArmed.cancel, true);
    pickArmed.timer = setTimeout(() => disarmClickToSelect(false), PICK_ARM_TIMEOUT_MS);
    if (overlay) overlay.log('No file input found — armed click-to-select: click the upload control', 'review');
  }

  /** INJECT_RESUME_FILE responder — runs in ALL frames; SW aggregates. */
  function onInjectResumeFile(msg, sendResponse) {
    try {
      const payload = (msg && msg.payload) || {};
      const inputs = findAllFileInputs();
      if (!inputs.length) {
        if (IS_TOP_FRAME) armClickToSelect(payload); // armed fallback
        sendResponse({
          ok: false,
          error: "No <input type='file'> found on page (check cross-origin iframes)"
        });
        return;
      }
      const best = inputs
        .map((input) => ({ input, score: scoreResumeInput(input) }))
        .sort((a, b) => b.score - a.score)[0];
      if (!best || best.score <= 0) {
        if (IS_TOP_FRAME) armClickToSelect(payload);
        sendResponse({
          ok: false,
          error: "No <input type='file'> found on page (check cross-origin iframes)"
        });
        return;
      }
      const file = base64ToFile(payload.base64, payload.filename, payload.mimeType);
      injectFileIntoInput(best.input, file);
      scheduleDropzoneFallback(best.input, file);
      sendResponse({ ok: true, injectedInto: labelOf(best.input), totalInputs: inputs.length });
    } catch (_e) {
      sendResponse({
        ok: false,
        error: "No <input type='file'> found on page (check cross-origin iframes)"
      });
    }
  }

  // -------------------------------------------------------------------------
  // AI Draft (v3): floating button next to open-ended textareas.
  // -------------------------------------------------------------------------

  function armAiDraftButton(el, label) {
    if (!el || el.__apAiDraft) return;
    try { el.__apAiDraft = true; } catch (_e) { return; }
    try {
      const rect = el.getBoundingClientRect();
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ap-ai-draft';
      btn.style.cssText =
        'position:absolute;z-index:2147483644;border:0;border-radius:8px;background:#2563eb;' +
        'color:#fff;font:600 11.5px/1 system-ui,sans-serif;padding:5px 9px;cursor:pointer;' +
        'box-shadow:0 3px 10px rgba(37,99,235,.4);';
      btn.textContent = 'AI Draft';
      const left = Math.max(8, Math.min(rect.left + window.scrollX + rect.width - 90, document.documentElement.clientWidth - 100));
      const top = Math.max(8, rect.top + window.scrollY - 30);
      btn.style.left = left + 'px';
      btn.style.top = top + 'px';

      btn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        btn.disabled = true;
        btn.textContent = 'Drafting…';
        const form = el.closest('form');
        const ctx = String((form || document.body || el).innerText || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 500);
        let resp = null;
        try {
          resp = await chrome.runtime.sendMessage({
            type: 'AI_DRAFT',
            fieldLabel: label,
            question: `${label}\n${ctx}`
          });
        } catch (_e2) { /* SW unavailable */ }
        if (resp && resp.text) {
          setValue(el, resp.text);
          needsReviewStyle(el); // NEEDS REVIEW until the user edits
          overlay.log(`[AI draft] ${label} filled from ${resp.source || 'engine'} (NEEDS REVIEW)`, 'review');
          state.reviewCount += 1;
          btn.remove();
        } else {
          overlay.log(`[AI draft] no draft available for "${label}"`, 'skip');
          btn.textContent = 'AI Draft';
          btn.disabled = false;
        }
      });
      document.documentElement.appendChild(btn);
    } catch (_e) { /* never break the page */ }
  }

  // -------------------------------------------------------------------------
  // Signup credentials (v3): 2+ password fields near apply markers → offer
  // "Generate credentials" (alias + strong password). NEEDS REVIEW styling,
  // NEVER auto-submitted. Passwords are never displayed.
  // -------------------------------------------------------------------------

  let signupArmed = false;

  function pageHasApplyMarkers() {
    try {
      const text = (document.body && document.body.innerText ? document.body.innerText : '')
        .slice(0, 30000)
        .toLowerCase();
      return FORM_MARKER_RE.test(text);
    } catch (_e) {
      return false;
    }
  }

  function armSignupCredentialsIfApplicable() {
    if (!IS_TOP_FRAME || signupArmed || state.aborted) return;
    try {
      const pwFields = collectFields()
        .map((e) => e.el)
        .filter((el) => el instanceof HTMLInputElement && el.type === 'password' && !el.disabled && visible(el));
      if (pwFields.length < 2 || !pageHasApplyMarkers()) return;
      signupArmed = true;

      const rect = pwFields[0].getBoundingClientRect();
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ap-ai-draft';
      btn.style.cssText =
        'position:absolute;z-index:2147483644;border:0;border-radius:8px;background:#2563eb;' +
        'color:#fff;font:600 11.5px/1 system-ui,sans-serif;padding:5px 9px;cursor:pointer;' +
        'box-shadow:0 3px 10px rgba(37,99,235,.4);';
      btn.textContent = 'Generate credentials';
      btn.style.left = Math.max(8, rect.left + window.scrollX) + 'px';
      btn.style.top = Math.max(8, rect.top + window.scrollY - 30) + 'px';

      btn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        btn.disabled = true;
        btn.textContent = 'Generating…';
        let resp = null;
        try {
          resp = await chrome.runtime.sendMessage({ type: 'GEN_CREDENTIALS', company: location.hostname });
        } catch (_e2) { /* SW unavailable */ }
        if (!resp || !resp.emailAlias || !resp.password) {
          overlay.log('[credentials] generator unavailable in the service worker', 'skip');
          btn.textContent = 'Generate credentials';
          btn.disabled = false;
          return;
        }
        secrets.add(resp.password); // never rendered anywhere
        // Prefill: password + confirm-password, plus the email if empty.
        for (const pw of pwFields.slice(0, 2)) {
          if (setValue(pw, resp.password)) needsReviewStyle(pw);
        }
        const emailField = candidateEntries().find(({ el }) =>
          el instanceof HTMLInputElement && /e-?mail/.test(hintFor(el)));
        if (emailField && !emailField.el.value) {
          setValue(emailField.el, resp.emailAlias);
          needsReviewStyle(emailField.el);
        }
        overlay.log(`Generated credentials: ${redactPII(resp.emailAlias)} / ••••• — NEEDS REVIEW, never auto-submitted`, 'review');
        state.reviewCount += 1;
        btn.remove();
        showVaultPrompt(resp.emailAlias);
      });
      document.documentElement.appendChild(btn);
      overlay.log('[signup] password fields detected — "Generate credentials" offered', 'skip');
    } catch (_e) { /* never break the page */ }
  }

  function showVaultPrompt(emailAlias) {
    const prompt = document.createElement('div');
    prompt.className = 'ap-mini-prompt';
    prompt.style.cssText =
      'position:fixed;bottom:16px;right:16px;z-index:2147483645;background:#fff;border:1px solid #e2e8f0;' +
      'border-left:4px solid #2563eb;border-radius:10px;box-shadow:0 8px 30px rgba(15,23,42,.25);' +
      'padding:10px 12px;max-width:300px;font:12.5px/1.5 system-ui,sans-serif;color:#0f172a;pointer-events:auto;';
    prompt.innerHTML = '<div>Save to encrypted vault?</div>';
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:6px;margin-top:8px;';
    const mk = (text, primary) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = text;
      b.style.cssText =
        'flex:1;border:0;border-radius:8px;padding:5px 0;font-weight:600;font-size:12px;cursor:pointer;' +
        (primary ? 'background:#2563eb;color:#fff;' : 'background:#e2e8f0;color:#0f172a;');
      return b;
    };
    const save = mk('Save', true);
    const no = mk('No', false);
    actions.append(save, no);
    prompt.appendChild(actions);
    document.documentElement.appendChild(prompt);
    const close = () => prompt.remove();
    save.addEventListener('click', () => {
      sendRuntime({ type: 'GEN_CREDENTIALS_SAVE', company: location.hostname, emailAlias });
      overlay.log('[vault] credential save confirmed — the panel\'s vault stores it when unlocked', 'ok');
      close();
    });
    no.addEventListener('click', close);
    setTimeout(close, 30000);
  }

  // -------------------------------------------------------------------------
  // Form memory (v3): after AUTOFILL_RUN, change listeners on touched +
  // skipped fields; a manual correction offers to save to the Q&A Brain.
  // -------------------------------------------------------------------------

  function showMiniPrompt(label, value) {
    const old = document.getElementById('applypilot-mini-prompt');
    if (old) old.remove();
    const prompt = document.createElement('div');
    prompt.id = 'applypilot-mini-prompt';
    prompt.className = 'ap-mini-prompt';
    prompt.style.cssText =
      'position:fixed;bottom:16px;right:16px;z-index:2147483645;background:#fff;border:1px solid #e2e8f0;' +
      'border-left:4px solid #2563eb;border-radius:10px;box-shadow:0 8px 30px rgba(15,23,42,.25);' +
      'padding:10px 12px;max-width:300px;font:12.5px/1.5 system-ui,sans-serif;color:#0f172a;pointer-events:auto;';
    const text = document.createElement('div');
    text.innerHTML = '';
    const q = document.createElement('span');
    q.append('Save answer for ');
    const b = document.createElement('b');
    b.textContent = `"${String(label).slice(0, 60)}"`;
    q.append(b, ' to Q&A Brain?');
    text.appendChild(q);
    prompt.appendChild(text);

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:6px;margin-top:8px;';
    const mk = (label2, primary) => {
      const btn2 = document.createElement('button');
      btn2.type = 'button';
      btn2.textContent = label2;
      btn2.style.cssText =
        'flex:1;border:0;border-radius:8px;padding:5px 0;font-weight:600;font-size:12px;cursor:pointer;' +
        (primary ? 'background:#2563eb;color:#fff;' : 'background:#e2e8f0;color:#0f172a;');
      return btn2;
    };
    const save = mk('Save', true);
    const no = mk('No', false);
    actions.append(save, no);
    prompt.appendChild(actions);
    document.documentElement.appendChild(prompt);
    const close = () => prompt.remove();
    save.addEventListener('click', () => {
      sendRuntime({ type: 'SAVE_QA_ENTRY_FROM_FIELD', label, value });
      overlay.log(`Saved answer for "${String(label).slice(0, 60)}" to Q&A Brain`, 'ok');
      close();
    });
    no.addEventListener('click', close);
    setTimeout(close, 30000);
  }

  function onMemoryChange(e) {
    const el = e.target;
    if (!el || memoryPrompted.has(el)) return;
    if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)) return;
    if (el instanceof HTMLInputElement && ['password', 'file', 'checkbox', 'radio'].includes(el.type)) return;
    const value = String(el.value || '').trim();
    if (!value) return;
    if (filledValues.get(el) === value) return; // our own fill echoing back
    memoryPrompted.add(el);
    // Notify the SW of the correction immediately; the prompt below lets the
    // user persist it into the Q&A Brain via SAVE_QA_ENTRY_FROM_FIELD.
    sendRuntime({ type: 'FORM_FIELD_CORRECTED', label: labelOf(el), value });
    showMiniPrompt(labelOf(el), value);
  }

  function armFormMemory() {
    for (const el of memoryFields) {
      try {
        if (!el.isConnected) continue;
        if (el instanceof HTMLInputElement && ['password', 'file'].includes(el.type)) continue;
        el.addEventListener('change', onMemoryChange, { once: true });
      } catch (_e) { /* ignore */ }
    }
  }

  // -------------------------------------------------------------------------
  // Teach mode recorder (v3) — top frame only.
  // -------------------------------------------------------------------------

  const teach = { on: false, entries: [], byKey: new Map(), indicator: null };

  function onTeachRecord(el) {
    try {
      if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)) return;
      if (el.type === 'password' || el.type === 'file') return; // never record secrets/paths
      if (el.disabled || !visible(el)) return;
      const selector = stableSelector(el);
      const shadowPath = shadowPathFor(el);
      const key = shadowPath.join('§') + '§' + selector;
      const value = (el.type === 'checkbox' || el.type === 'radio')
        ? (el.checked ? (el.value || 'on') : '')
        : String(el.value || '');
      const entry = {
        selector,
        label: labelOf(el),
        value,
        shadowPath,
        type: el.tagName.toLowerCase() + (el.type ? ':' + el.type : '')
      };
      if (teach.byKey.has(key)) {
        const idx = teach.entries.findIndex((x) => teach.byKey.get(key) === x);
        if (idx !== -1) teach.entries[idx] = entry; // last value wins
      } else {
        teach.entries.push(entry);
      }
      teach.byKey.set(key, entry);
    } catch (_e) { /* never break the page */ }
  }

  function onTeachChange(e) {
    onTeachRecord(e.target);
  }

  function onTeachClick(e) {
    const el = e.target;
    if (el instanceof HTMLInputElement && (el.type === 'radio' || el.type === 'checkbox')) onTeachRecord(el);
  }

  function removeRecordingIndicator() {
    if (teach.indicator) {
      teach.indicator.remove();
      teach.indicator = null;
    }
  }

  function startRecording() {
    if (!IS_TOP_FRAME || teach.on) return false;
    teach.on = true;
    teach.entries = [];
    teach.byKey = new Map();
    document.addEventListener('change', onTeachChange, true);
    document.addEventListener('click', onTeachClick, true);

    const ind = document.createElement('div');
    ind.id = 'applypilot-recording';
    ind.className = 'ap-recording';
    ind.style.cssText =
      'position:fixed;top:16px;right:16px;z-index:2147483646;background:#dc2626;color:#fff;' +
      'border-radius:999px;padding:7px 14px;font:600 12.5px/1 system-ui,sans-serif;display:flex;' +
      'align-items:center;gap:8px;cursor:pointer;box-shadow:0 6px 20px rgba(220,38,38,.4);pointer-events:auto;';
    const dot = document.createElement('span');
    dot.className = 'ap-rec-dot';
    dot.style.cssText = 'width:8px;height:8px;border-radius:50%;background:#fff;display:inline-block;';
    ind.appendChild(dot);
    ind.append('Recording… Stop');
    ind.title = 'Stop ApplyPilot teach-mode recording';
    ind.addEventListener('click', stopRecording);
    document.documentElement.appendChild(ind);
    teach.indicator = ind;
    safeLog('ApplyPilot teach mode: recording started');
    return true;
  }

  function stopRecording() {
    if (!teach.on) return { ok: false, count: 0 };
    teach.on = false;
    document.removeEventListener('change', onTeachChange, true);
    document.removeEventListener('click', onTeachClick, true);
    removeRecordingIndicator();
    const recipe = { domain: location.hostname, entries: teach.entries };
    sendRuntime({ type: 'TEACH_RECORDED', recipe });
    safeLog(`ApplyPilot teach mode: ${teach.entries.length} entr${teach.entries.length === 1 ? 'y' : 'ies'} recorded`);
    return { ok: true, count: teach.entries.length };
  }

  // -------------------------------------------------------------------------
  // Form detection (v2 §2): passive scan on load and after Next clicks. It
  // ONLY notifies the service worker ({type:"FORM_DETECTED", fieldCount}) —
  // it never auto-runs anything (the panel prompts the user).
  // -------------------------------------------------------------------------

  const FORM_MARKER_RE = /\bapply|application|upload|resume|work authorization|how did you hear\b/i;
  const FORM_DETECT_DEBOUNCE_MS = 500;
  const FORM_DETECT_THROTTLE_MS = 2500;
  const FORM_DETECT_RESEND_MS = 60000;

  const formDetect = { lastSignature: '', lastSentAt: 0, timer: null };

  /** Visible text-ish inputs / selects / textareas (radios/checkboxes excluded). */
  function visibleFormFieldCount() {
    let n = 0;
    for (const { el } of collectFields()) {
      if (el instanceof HTMLInputElement) {
        const t = el.type.toLowerCase();
        if (['hidden', 'button', 'submit', 'reset', 'image', 'file', 'password', 'checkbox', 'radio'].includes(t)) continue;
      }
      if (!el.disabled && visible(el)) n += 1;
    }
    return n;
  }

  /**
   * Application-form signature: a <form> (or ≥5 visible inputs/selects) plus
   * marker text. Sent ONCE per page/form layout (signature guard + throttle).
   */
  function detectApplicationForm() {
    try {
      const fieldCount = visibleFormFieldCount();
      if (!fieldCount) return;
      const hasForm = document.querySelector('form') != null;
      if (!hasForm && fieldCount < 5) return;
      const pageText = (document.body && document.body.innerText ? document.body.innerText : '')
        .slice(0, 30000)
        .toLowerCase();
      if (!FORM_MARKER_RE.test(pageText)) return;

      const now = Date.now();
      const signature = `${location.href}|${fieldCount}|${
        candidateFields().map((el) => hintFor(el)).join('§').slice(0, 800)
      }`;
      if (signature === formDetect.lastSignature && now - formDetect.lastSentAt < FORM_DETECT_RESEND_MS) return;
      if (now - formDetect.lastSentAt < FORM_DETECT_THROTTLE_MS) return;

      formDetect.lastSignature = signature;
      formDetect.lastSentAt = now;
      sendRuntime({ type: 'FORM_DETECTED', fieldCount });
    } catch (_e) { /* never break the page */ }
  }

  function scheduleFormDetect() {
    if (formDetect.timer) clearTimeout(formDetect.timer);
    formDetect.timer = setTimeout(detectApplicationForm, FORM_DETECT_DEBOUNCE_MS);
  }

  // -------------------------------------------------------------------------
  // Main run loop
  // -------------------------------------------------------------------------

  async function runAutofill(profile, sessionId, jobContext, recipes, qaBank) {
    state.running = true;
    state.paused = false;
    state.aborted = false;
    state.filled = [];
    state.reviewCount = 0;
    state.skipped = 0;
    state.page = 0;
    state.step = 0;
    state.planned = 6; // rough initial estimate; refined as pages are scanned
    state.profile = profile;
    state.sessionId = sessionId || '';
    state.jobContext = jobContext || null;
    state.qaBank = Array.isArray(qaBank) ? qaBank : [];
    state.shadowFilled = 0;
    state.iframeFilled = 0;
    memoryFields.clear();
    signupArmed = false;

    if (IS_TOP_FRAME) {
      overlay = makeStubOverlay(); // reset in case a previous run left one
      await createOverlay();
    } else {
      overlay = makeStubOverlay(); // frames forward their lines to the SW
    }

    const recipeIndexes = buildRecipeIndexes(recipes);

    overlay.log('ApplyPilot auto-fill started', 'ok');
    if (!IS_TOP_FRAME) overlay.log('[iframe] filling this frame', 'frame');
    if (state.jobContext && state.jobContext.jd) {
      overlay.log(`Job context: ${state.jobContext.jd.title || 'detected role'}${state.jobContext.jd.company ? ' @ ' + state.jobContext.jd.company : ''}`, 'ok');
    } else if (IS_TOP_FRAME) {
      overlay.log('No job context for this tab — role fields left for you', 'skip');
    }
    if (recipeIndexes.byEl.size || recipeIndexes.byLabel.size) {
      overlay.log(`Teach-mode recipe loaded (${recipeIndexes.byEl.size} selector match(es))`, 'ok');
    }

    try {
      let lastFormHash = '';
      let trappedWarned = false;
      for (let page = 1; page <= MAX_PAGES; page++) {
        if (state.aborted) break;
        await waitWhilePaused();
        if (state.aborted) break;

        state.page = page;
        overlay.setState(`Filling page ${page}…`, 'running');

        const hash = candidateFields().map((el) => hintFor(el)).join('|');
        const filledNow = await fillPage(recipeIndexes);
        state.planned = state.filled.length + 4;
        if (IS_TOP_FRAME && !trappedWarned) {
          trappedWarned = true;
          warnTrappedIframes();
        }

        const action = findActionButton();
        const isRepeat = hash === lastFormHash && filledNow === 0;
        lastFormHash = hash;

        if (action && action.kind === 'next' && !isRepeat) {
          overlay.log('Clicking Next…', 'ok');
          state.step += 1;
          sendProgress('next page');
          try {
            action.button.click();
          } catch (_e) { /* ignore */ }
          await waitForSettle();
          detectApplicationForm(); // re-detect the next wizard page (notify only)
          continue;
        }

        // No "Next": either a submit button (STOP) or the form is done.
        if (action && action.kind === 'submit') {
          overlay.setState('All pages filled. Review and submit yourself.', 'done');
          overlay.log('Submit button found — NOT clicked (safety).', 'review');
          if (state.reviewCount > 0) overlay.log('Resume upload / questions marked NEEDS REVIEW above.', 'review');
          logFrameSummary();
          overlay.finish();
          sendRuntime({
            type: 'AUTOFILL_DONE',
            filled: state.filled,
            review: true,
            stopped: state.aborted,
            sessionId: state.sessionId
          });
          state.running = false;
          return;
        }

        // No next, no submit: done (or blocked if we filled nothing at all).
        if (state.filled.length === 0 && state.reviewCount === 0 && state.skipped === 0) {
          const unreachable = IS_TOP_FRAME ? countUnreachableFormFrames() : 0;
          if (unreachable > 0) {
            // The form is probably inside frames this frame cannot reach —
            // the all-frames scripts are filling them; do not report blocked.
            overlay.log('No fillable fields in the top page — waiting on iframe fills.', 'skip');
            logFrameSummary();
            overlay.finish();
            sendRuntime({
              type: 'AUTOFILL_DONE',
              filled: state.filled,
              review: true,
              stopped: false,
              sessionId: state.sessionId
            });
            state.running = false;
            return;
          }
          if (!IS_TOP_FRAME) {
            // Frames without any fields stay silent (ads, embeds): a BLOCKED
            // from every iframe would be noise for the SW.
            state.running = false;
            return;
          }
          overlay.setState('Nothing to fill on this page.', 'paused');
          overlay.log('No fillable fields found.', 'skip');
          overlay.finish();
          sendRuntime({ type: 'AUTOFILL_BLOCKED', reason: 'No recognized application form fields on this page.' });
          state.running = false;
          return;
        }

        overlay.setState('All pages filled. Review and submit yourself.', 'done');
        if (state.reviewCount > 0) overlay.log('Fields marked NEEDS REVIEW need your answer.', 'review');
        logFrameSummary();
        overlay.finish();
        sendRuntime({
          type: 'AUTOFILL_DONE',
          filled: state.filled,
          review: true,
          stopped: false,
          sessionId: state.sessionId
        });
        state.running = false;
        return;
      }

      // Loop exhausted (15 pages) or aborted by the user.
      overlay.setState(state.aborted ? 'Stopped by you. Review before submitting.' : 'Reached the 15-page limit. Review before submitting.', 'done');
      logFrameSummary();
      overlay.finish();
      sendRuntime({
        type: 'AUTOFILL_DONE',
        filled: state.filled,
        review: true,
        stopped: true,
        sessionId: state.sessionId
      });
      state.running = false;
    } finally {
      armFormMemory(); // v3: learn from the user's manual corrections
    }
  }

  /** Summary line for fills that happened outside this frame's DOM tree. */
  function logFrameSummary() {
    if (!IS_TOP_FRAME) return;
    const n = state.shadowFilled + state.iframeFilled;
    if (n > 0) {
      overlay.log(`${n} field${n > 1 ? 's' : ''} filled in iframes/shadow roots`, 'frame');
    }
  }

  // -------------------------------------------------------------------------
  // Message handlers (armed after the paused-domains check)
  // -------------------------------------------------------------------------

  function onRuntimeMessage(msg, _sender, sendResponse) {
    if (!msg) return false;
    switch (msg.type) {
      case 'AUTOFILL_RUN': {
        if (state.running) {
          sendResponse({ ok: false, message: 'Auto-fill is already running on this page.' });
          return false;
        }
        try {
          sendResponse({ ok: true });
          runAutofill(msg.profile, msg.sessionId, msg.jobContext, msg.recipes, msg.qaBank).catch(() => {
            // Last-resort guard: the page must never break.
            sendRuntime({ type: 'AUTOFILL_BLOCKED', reason: 'Unexpected error while filling.' });
            state.running = false;
          });
        } catch (_e) {
          sendResponse({ ok: false, message: 'Could not start auto-fill.' });
        }
        return false;
      }
      case 'INJECT_RESUME_FILE': {
        onInjectResumeFile(msg, sendResponse);
        return false; // synchronous response from every frame
      }
      case 'RECORD_START': {
        sendResponse(startRecording() ? { ok: true } : { ok: false, message: 'Recording is top-frame only.' });
        return false;
      }
      case 'RECORD_STOP': {
        sendResponse(stopRecording());
        return false;
      }
      default:
        return false;
    }
  }

  // Top frame: show relayed iframe progress as [iframe] overlay lines.
  function onRelayedProgress(msg) {
    if (!msg || msg.type !== 'AUTOFILL_PROGRESS' || !msg.frame) return false;
    if (!IS_TOP_FRAME || !overlay) return false;
    try {
      overlay.log('[iframe] ' + redactPII(String(msg.detail || '')), 'frame');
      if (/→ filled|from Q&A Brain/i.test(String(msg.detail || ''))) state.iframeFilled += 1;
    } catch (_e) { /* ignore */ }
    return false;
  }

  // -------------------------------------------------------------------------
  // Paused domains (v3): settings.pausedDomains is read from storage BEFORE
  // any listener is armed — nothing fills or notifies until the settings load
  // confirms this host is active. The cache is then kept fresh via
  // chrome.storage.onChanged; a host that becomes paused is fully disarmed.
  // -------------------------------------------------------------------------

  let pausedDomains = [];
  let armed = false;

  function isPausedHost() {
    const host = location.hostname;
    return pausedDomains.some((d) => {
      const domain = String(d || '').trim().toLowerCase();
      if (!domain) return false;
      return host === domain || host.endsWith('.' + domain);
    });
  }

  function arm() {
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
    chrome.runtime.onMessage.addListener(onRelayedProgress);

    // Passive form detection: initial scan + debounced observer (SPA wizards).
    // Notification only — auto-fill NEVER runs without an explicit AUTOFILL_RUN.
    try {
      const formObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type === 'childList' && m.addedNodes.length > 0) {
            scheduleFormDetect();
            return;
          }
        }
      });
      formObserver.observe(document.documentElement, { childList: true, subtree: true });
      scheduleFormDetect();
    } catch (_e) { /* observer unavailable — initial scan above still runs */ }
  }

  function disarm() {
    try { chrome.runtime.onMessage.removeListener(onRuntimeMessage); } catch (_e) { /* ignore */ }
    try { chrome.runtime.onMessage.removeListener(onRelayedProgress); } catch (_e) { /* ignore */ }
    if (formDetect.timer) clearTimeout(formDetect.timer);
    if (teach.on) stopRecording();
    if (pickArmed) disarmClickToSelect(true);
  }

  function syncPauseState() {
    if (isPausedHost()) {
      if (armed) disarm();
      armed = false;
    } else if (!armed) {
      armed = true;
      arm();
    }
  }

  async function init() {
    try {
      const stored = await chrome.storage.local.get('settings');
      pausedDomains = (stored && stored.settings && Array.isArray(stored.settings.pausedDomains))
        ? stored.settings.pausedDomains.map(String)
        : [];
    } catch (_e) {
      pausedDomains = []; // storage unavailable → assume active (best effort)
    }
    if (isPausedHost()) return; // paused — clean exit, no listeners at all
    syncPauseState();

    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes.settings) return;
        const next = changes.settings.newValue;
        pausedDomains = (next && Array.isArray(next.pausedDomains)) ? next.pausedDomains.map(String) : [];
        syncPauseState();
      });
    } catch (_e) { /* storage events unavailable — cache stays as loaded */ }
  }

  init();
})();
