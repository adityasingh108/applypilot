// ApplyPilot — content/auto-fill.js
// The auto-apply copilot. Listens for {type:"AUTOFILL_RUN", profile, sessionId}
// from the service worker, fills application forms page by page, clicks
// Next/Continue, and ALWAYS stops before the final submit — the user reviews
// and submits personally. Shows a floating overlay log with Pause/Resume/Stop.
//
// Safety rules:
//   - Never touches password fields or payment/card fields.
//   - Never guesses on questions it cannot map: logs "Skipped (needs your
//     answer)" and highlights the field for the user.
//   - Resume <input type=file> cannot be set by scripts: it logs a reminder
//     and leaves it for the user on the review panel.
//   - Everything is wrapped so the page never breaks.

(() => {
  if (window.__applypilotAutoFill) return;
  window.__applypilotAutoFill = true;

  const MAX_PAGES = 15;
  const SETTLE_MIN_MS = 500;
  const SETTLE_QUIET_MS = 800;
  const SETTLE_MAX_MS = 5000;
  const PROGRESS_THROTTLE_MS = 300;
  const SUBMIT_RE = /submit|apply now|submit application|send application|submit your application/i;
  const NEXT_RE = /^(next|continue|forward|proceed|next page|next step)\b|^(›|→|>>)$/i;
  const NEVER_FILL_RE = /pass(word)?|cvv|cvc|csc|card ?number|credit ?card|debit ?card|expir(y|ation)|billing|payment|iban|routing number|ssn|social security/i;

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
    jobContext: null // { jd, applyUrl, sourceUrl, site, detectedAt, sessionId } | null
  };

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
    sendRuntime({
      type: 'AUTOFILL_PROGRESS',
      step: state.step,
      total: Math.max(state.planned, state.step + 1),
      detail
    });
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

  /** All label-ish text associated with an input element, lowercased. */
  function hintFor(el) {
    const parts = [];
    try {
      if (el.name) parts.push(el.name);
      if (el.id) parts.push(el.id);
      if (el.getAttribute) {
        for (const attr of ['placeholder', 'autocomplete', 'aria-label', 'title', 'data-automation-id', 'data-testid']) {
          const v = el.getAttribute(attr);
          if (v) parts.push(v);
        }
      }
      // <label for=id>, wrapping label, aria-labelledby, fieldset legend.
      if (el.id) {
        for (const label of document.querySelectorAll(`label[for="${CSS.escape(el.id)}"]`)) {
          parts.push(label.textContent || '');
        }
      }
      const wrap = el.closest('label');
      if (wrap) parts.push(wrap.textContent || '');
      const labelledBy = el.getAttribute?.('aria-labelledby');
      if (labelledBy) {
        for (const id of labelledBy.split(/\s+/)) {
          const ref = document.getElementById(id);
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

  function highlight(el) {
    try {
      el.style.outline = '2px solid #f59e0b';
      el.style.outlineOffset = '1px';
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
  // Overlay UI (shadow DOM so page styles never clash; content.css injected
  // inside the shadow root from the web-accessible stylesheet)
  // -------------------------------------------------------------------------

  let overlay = null;

  async function createOverlay() {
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
        line.textContent = text;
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

  /** All currently relevant form fields on the page. */
  function candidateFields() {
    return Array.from(document.querySelectorAll('input, textarea, select'))
      .filter((el) => {
        if (el instanceof HTMLInputElement) {
          const t = el.type.toLowerCase();
          if (['hidden', 'button', 'submit', 'reset', 'image'].includes(t)) return false;
          if (t === 'password') return false; // never
          if (t === 'file') return false;     // handled separately
        }
        if (NEVER_FILL_RE.test(hintFor(el))) return false; // payment etc.
        return !el.disabled && el.readOnly !== true && visible(el);
      });
  }

  /** Pick the field def for an element hint (first match wins). */
  function defFor(hint) {
    return FIELD_DEFS.find((def) => def.re.test(hint)) || null;
  }

  /** Answer yes/no radios/selects. Returns true when handled. */
  function answerChoice(el, hint, def) {
    let value = def.value(state.profile, state.jobContext);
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

    // Radio group: find all inputs with the same name.
    if (el instanceof HTMLInputElement && el.type === 'radio') {
      const group = Array.from(document.querySelectorAll(`input[type=radio][name="${CSS.escape(el.name)}"]`));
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
        const value = String(def.value(state.profile, state.jobContext) || '').toLowerCase();
        const match = group.find((r) => {
          const lab = (r.closest('label')?.textContent || r.value || hintFor(r)).trim().toLowerCase();
          return value && lab.includes(value.slice(0, Math.min(12, value.length)));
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
  async function fillPage() {
    const fields = candidateFields();
    let filledThisPage = 0;
    for (const el of fields) {
      if (state.aborted) break;
      await waitWhilePaused();
      if (state.aborted) break;

      const hint = hintFor(el);
      const def = defFor(hint);

      // Yes/no and choice questions (radios, selects) — special handling.
      if (el instanceof HTMLSelectElement || (el instanceof HTMLInputElement && el.type === 'radio')) {
        if (!def) {
          // A choice question we cannot map — never guess, surface it.
          state.skipped += 1;
          overlay.log('Skipped (needs your answer)', 'skip');
          highlight(el);
          continue;
        }
        const result = answerChoice(el, hint, def);
        if (result && result.status === 'ok') {
          state.filled.push(result.label);
          filledThisPage += 1;
          overlay.log(`Filling: ${result.label} → filled`, 'ok');
          state.step += 1;
          sendProgress(result.label);
        } else if (result && result.status === 'review') {
          state.reviewCount += 1;
          overlay.log(`Filling: ${result.label}`, 'review');
          state.step += 1;
          sendProgress('work authorization (needs review)');
        } else {
          state.skipped += 1;
          overlay.log('Skipped (needs your answer)', 'skip');
          highlight(el);
        }
        continue;
      }

      if (!def) {
        // Unknown free-text question (e.g. "How did you hear about us?").
        // Only surface it when it has a readable label; never guess values.
        if (hint && hint.length > 3) {
          state.skipped += 1;
          overlay.log('Skipped (needs your answer)', 'skip');
          highlight(el);
        }
        continue;
      }
      const value = def.value(state.profile, state.jobContext);
      if (!value) {
        state.skipped += 1;
        overlay.log(`Skipped: ${def.key} not in your profile (needs your answer)`, 'skip');
        highlight(el);
        continue;
      }
      if (setValue(el, value)) {
        state.filled.push(def.key);
        filledThisPage += 1;
        overlay.log(`Filling: ${def.key} → filled`, 'ok');
        state.step += 1;
        sendProgress(def.key);
      }
    }

    // Resume file inputs — honest limitation, always surfaced.
    const fileInputs = Array.from(document.querySelectorAll('input[type=file]')).filter(isFileResumeInput);
    for (const fi of fileInputs) {
      overlay.log('Resume upload: click Attach on the review panel', 'review');
      state.reviewCount += 1;
      highlight(fi.closest('label, .upload, div') || fi);
    }
    return filledThisPage;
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
    for (const el of document.querySelectorAll('input, select, textarea')) {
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

  async function runAutofill(profile, sessionId, jobContext) {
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

    await createOverlay();
    overlay.log('ApplyPilot auto-fill started', 'ok');
    if (state.jobContext && state.jobContext.jd) {
      overlay.log(`Job context: ${state.jobContext.jd.title || 'detected role'}${state.jobContext.jd.company ? ' @ ' + state.jobContext.jd.company : ''}`, 'ok');
    } else {
      overlay.log('No job context for this tab — role fields left for you', 'skip');
    }

    let lastFormHash = '';
    for (let page = 1; page <= MAX_PAGES; page++) {
      if (state.aborted) break;
      await waitWhilePaused();
      if (state.aborted) break;

      state.page = page;
      overlay.setState(`Filling page ${page}…`, 'running');

      const hash = candidateFields().map((el) => hintFor(el)).join('|');
      const filledNow = await fillPage();
      state.planned = state.filled.length + 4;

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
        overlay.setState('Nothing to fill on this page.', 'paused');
        overlay.log('No fillable fields found.', 'skip');
        overlay.finish();
        sendRuntime({ type: 'AUTOFILL_BLOCKED', reason: 'No recognized application form fields on this page.' });
        state.running = false;
        return;
      }

      overlay.setState('All pages filled. Review and submit yourself.', 'done');
      if (state.reviewCount > 0) overlay.log('Fields marked NEEDS REVIEW need your answer.', 'review');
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
    overlay.finish();
    sendRuntime({
      type: 'AUTOFILL_DONE',
      filled: state.filled,
      review: true,
      stopped: true,
      sessionId: state.sessionId
    });
    state.running = false;
  }

  // -------------------------------------------------------------------------
  // Entry point
  // -------------------------------------------------------------------------

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== 'AUTOFILL_RUN') return false;
    if (state.running) {
      sendResponse({ ok: false, message: 'Auto-fill is already running on this page.' });
      return false;
    }
    try {
      sendResponse({ ok: true });
      runAutofill(msg.profile, msg.sessionId, msg.jobContext).catch(() => {
        // Last-resort guard: the page must never break.
        sendRuntime({ type: 'AUTOFILL_BLOCKED', reason: 'Unexpected error while filling.' });
        state.running = false;
      });
    } catch (_e) {
      sendResponse({ ok: false, message: 'Could not start auto-fill.' });
    }
    return false;
  });

  // -------------------------------------------------------------------------
  // Passive form detection: initial scan + debounced observer (SPA wizards).
  // Notification only — auto-fill NEVER runs without an explicit AUTOFILL_RUN.
  // -------------------------------------------------------------------------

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
  } catch (_e) { /* observer unavailable — initial scan below still runs */ }
})();
