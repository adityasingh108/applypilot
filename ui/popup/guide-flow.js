/* ============================================================================
   ApplyPilot — ui/popup/guide-flow.js (v3.1 "Tailor & Apply")

   The Home tab: a single-column, card-based guided flow that walks the user
   from "job detected on this page" all the way to "Applied", with seven
   DOM-driven states:

     1. overview   — Pre-Tailor Overview (job card, match ring, controls)
     2. tailoring  — Animated tailoring progress
     3. diff       — Interactive diff & grounding verification
     4. autofill   — Step-by-step autofill ("N to check")
     5. ready      — Ready to send
     6. waiting    — Waiting for the page to confirm
     7. applied    — Applied & Up next

   State transitions are driven by real page events relayed through the
   service worker (GUIDE_FIELDS_UPDATED / GUIDE_SUBMIT_CLICKED /
   GUIDE_APPLIED) — the panel never guesses.

   Exports:
     renderGuideFlow(container, ctx)  — full tab render (resumes live state)
     refreshGuideFlow(ctx)            — TAB_UPDATED / focus hook
     handleGuideBroadcast(msg, sender)— runtime message hook (popup.js)
   ============================================================================ */

/* ------------------------------------------------------------------ */
/* Guide state (module-level: survives re-renders of the tab)           */
/* ------------------------------------------------------------------ */

const G = {
  phase: 'overview',      // overview|tailoring|diff|autofill|ready|waiting|applied
  job: null,              // active tab job context {jd, applyUrl, site, ...}
  fit: null,              // {fit, matched, gaps} for the base resume
  variants: [],
  variantId: null,
  maxFit: false,          // light keyword alignment vs deep bullet tailoring
  aiProgressDetail: '',
  tailor: null,           // TAILOR response {sessionId, edits, tailoredResume, ...}
  fitAfter: null,
  checked: {},            // editId -> keep? (default true)
  fields: null,           // last GUIDE fields payload
  jobTitleAtStart: '',
  savedAppId: null,
  allOpen: false,         // "All questions" accordion
  carouselTimer: null,
  pillTimer: null,
  cancelled: false,
  container: null,
  ctx: null,
};

const PHASES = ['overview', 'tailoring', 'diff', 'autofill', 'ready', 'waiting', 'applied'];

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function e(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function fmtAgo(ts) {
  if (!ts) return '';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return m + ' min ago';
  return Math.round(m / 60) + 'h ago';
}

/** SVG ring showing a percentage. */
function ringSvg(pct, size = 88, stroke = 9) {
  const p = Math.max(0, Math.min(100, Math.round(pct || 0)));
  const r = (size - stroke) / 2 - 2;
  const c = 2 * Math.PI * r;
  const color = p >= 70 ? 'var(--green)' : p >= 40 ? 'var(--amber)' : 'var(--red)';
  return (
    '<div class="gf-ring" style="width:' + size + 'px;height:' + size + 'px">' +
    '<svg viewBox="0 0 ' + size + ' ' + size + '">' +
    '<circle cx="' + size / 2 + '" cy="' + size / 2 + '" r="' + r + '" fill="none" stroke="var(--slate-200)" stroke-width="' + stroke + '"/>' +
    '<circle cx="' + size / 2 + '" cy="' + size / 2 + '" r="' + r + '" fill="none" stroke="' + color + '" stroke-width="' + stroke +
    '" stroke-linecap="round" stroke-dasharray="' + (c * p / 100) + ' ' + c +
    '" transform="rotate(-90 ' + size / 2 + ' ' + size / 2 + ')"/>' +
    '</svg>' +
    '<span class="gf-ring-pct" style="font-size:' + Math.round(size / 4.4) + 'px">' + p + '%</span>' +
    '</div>'
  );
}

function companyInitials(company) {
  const words = String(company || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return 'AP';
  return (words[0][0] + (words[1] ? words[1][0] : '')).toUpperCase();
}

function jobLocation(jd) {
  const loc = jd && jd.jdJsonLd && jd.jdJsonLd.jobLocation;
  if (loc) {
    const a = loc.address || loc;
    const bits = [a.addressLocality, a.addressRegion, a.addressCountry].filter(Boolean);
    if (bits.length) return bits.join(', ');
  }
  return '';
}

/** Minimal word-level inline diff: added → green, removed → strikethrough. */
function diffHtml(oldText, newText) {
  const a = String(oldText || '').split(/(\s+)/);
  const b = String(newText || '').split(/(\s+)/);
  // LCS table (words are short — bullets rarely exceed ~60 tokens).
  const n = a.length, m = b.length;
  if (n * m > 240000) { // very long — fall back to whole-line view
    return '<span class="gf-diff-add">' + e(newText) + '</span>';
  }
  const dp = [];
  for (let i = 0; i <= n; i++) dp.push(new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let out = '';
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out += e(a[i]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) {
      if (a[i].trim()) out += '<span class="gf-diff-del">' + e(a[i]) + '</span>';
      i++;
    } else {
      if (b[j].trim()) out += '<span class="gf-diff-add">' + e(b[j]) + '</span>';
      j++;
    }
  }
  while (i < n) { if (a[i].trim()) out += '<span class="gf-diff-del">' + e(a[i]) + '</span>'; i++; }
  while (j < m) { if (b[j].trim()) out += '<span class="gf-diff-add">' + e(b[j]) + '</span>'; j++; }
  return out || '<span class="gf-diff-add">' + e(newText) + '</span>';
}

/* ------------------------------------------------------------------ */
/* Field math (states 4/5)                                             */
/* ------------------------------------------------------------------ */

function fieldStats(fields) {
  const list = (fields && Array.isArray(fields)) ? fields : [];
  const required = list.filter((f) => f && f.required);
  const filled = list.filter((f) => f && f.filled);
  const attached = list.filter((f) => f && f.filled && f.kind === 'file');
  const unanswered = required.filter((f) => !f.filled);
  const captcha = (list && list.__captcha) || [];
  return {
    total: list.length,
    fields: list,
    filled: filled.length,
    attached: attached.length,
    unanswered,
    unansweredCount: unanswered.length,
    autoFilled: list.filter((f) => f && f.filled && f.filledBy === 'auto'),
    ready: list.length > 0 && unanswered.length === 0
  };
}

/* ------------------------------------------------------------------ */
/* Render                                                              */
/* ------------------------------------------------------------------ */

export function renderGuideFlow(container, ctx) {
  G.container = container;
  G.ctx = ctx;
  if (!G.job && ctx.activeTab && ctx.activeTab.job) G.job = ctx.activeTab.job;
  container.innerHTML = '';
  renderPhase();
}

function setPhase(phase) {
  if (!PHASES.includes(phase)) return;
  G.phase = phase;
  renderPhase();
}

function renderPhase() {
  const c = G.container;
  const ctx = G.ctx;
  if (!c || !ctx) return;
  c.innerHTML = '';
  switch (G.phase) {
    case 'overview': renderOverview(c, ctx); break;
    case 'tailoring': renderTailoring(c, ctx); break;
    case 'diff': renderDiff(c, ctx); break;
    case 'autofill':
    case 'ready': renderAutofillPhase(c, ctx); break;
    case 'waiting': renderWaiting(c, ctx); break;
    case 'applied': renderApplied(c, ctx); break;
  }
}

/* ================================================================== */
/* State 1 — Pre-Tailor Overview                                       */
/* ================================================================== */

async function renderOverview(c, ctx) {
  const job = G.job;
  const hasProfile = !!(ctx.state && ctx.state.profile);

  if (!job || !job.jd || !job.jd.text) {
    c.innerHTML =
      '<h1>Tailor &amp; apply</h1>' +
      '<p class="subtitle">Open a job posting and ApplyPilot walks you through it.</p>' +
      '<div class="card gf-emptypad">' +
      '<div class="empty" style="box-shadow:none;padding:10px 0">' +
      '<span class="empty-emoji">\uD83D\uDD0D</span>' +
      '<div class="empty-title">No job on this page yet</div>' +
      '<div class="empty-sub">Browse to a job posting, or scan now. If local detection misses it, AI can inspect the page text using your configured endpoint.</div>' +
      '<button class="btn btn-primary btn-sm" id="gf-analyze">Analyze this page</button>' +
      '<div class="tiny muted mt-4" id="gf-detect-status" role="status" aria-live="polite"></div>' +
      '</div></div>';
    const btn = c.querySelector('#gf-analyze');
    if (btn) btn.addEventListener('click', async () => {
      btn.disabled = true;
      const status = c.querySelector('#gf-detect-status');
      if (status) status.textContent = 'Scanning page text\u2026';
      try {
        const resp = await ctx.sendMessage({ type: 'ANALYZE_PAGE_REQ' });
        if (resp && resp.type === 'JD_NONE') {
          if (status) status.textContent = resp.error || resp.aiError || 'No job description found on this page.';
          ctx.toast(resp.error || resp.aiError || 'No job description found on this page.', 'info', 6000);
        } else if (status) {
          status.textContent = 'Job details found.';
        }
        await ctx.refreshTabContext();
      } catch (err) {
        if (status) status.textContent = err.message || 'Could not analyze this page.';
        ctx.toast(err.message || 'Could not analyze this page.', 'error');
      }
      if (btn.isConnected) btn.disabled = false;
    });
    return;
  }

  const jd = job.jd;
  const title = jd.title || 'Untitled role';
  const company = jd.company || '';
  const loc = jobLocation(jd);

  c.innerHTML =
    '<h1>Tailor &amp; apply</h1>' +
    '<p class="subtitle">One page, one flow — we do the busywork.</p>' +

    /* Job card */
    '<div class="card">' +
    '  <div class="gf-jobhead">' +
    '    <div class="gf-company-badge">' + e(companyInitials(company)) + '</div>' +
    '    <div class="gf-jobmeta">' +
    '      <div class="gf-jobtitle">' + e(title) + '</div>' +
    '      <div class="gf-jobsub">' + e(company || '—') + (loc ? ' \u00B7 ' + e(loc) : '') + '</div>' +
    '    </div>' +
    '    <span class="gf-pill-onpage"><span class="gf-dot"></span>' + (jd.detectedBy === 'ai' ? 'AI detected' : 'On this page') + '</span>' +
    '  </div>' +
    '</div>' +

    /* Match card */
    '<div class="card" id="gf-match-card">' +
    '  <div class="gf-match-head">' + ringSvg(G.fit ? G.fit.fit : 0) +
    '    <div class="gf-match-meta">' +
    '      <div class="gf-match-line" id="gf-match-line">Checking your match\u2026</div>' +
    '      <div class="tiny muted">' + e(siteName(job.site)) + ' \u00B7 ' + e(fmtAgo(job.detectedAt)) + '</div>' +
    '    </div>' +
    '  </div>' +
    '  <div class="chips gf-skillchips" id="gf-skills"></div>' +
    '  <button class="gf-accordion" id="gf-jd-toggle">See the description <span class="gf-caret">\u25BE</span></button>' +
    '  <div class="gf-jd" id="gf-jd" hidden>' + e(jd.text.slice(0, 2600)) + '</div>' +
    '</div>' +

    /* Resume & fit controls */
    '<div class="card">' +
    '  <div class="card-head"><div class="card-title">Resume &amp; fit</div></div>' +
    '  <label class="gf-ctl-label">Make fit with</label>' +
    '  <select class="gf-select" id="gf-variant">' +
    '    <option value="">Loading resumes\u2026</option>' +
    '  </select>' +
    '  <div class="gf-maxfit-row">' +
    '    <div>' +
    '      <div class="gf-ctl-label" style="margin:0">Max fit</div>' +
    '      <div class="tiny muted">Deep bullet-level tailoring, not just keywords.</div>' +
    '    </div>' +
    '    <input type="checkbox" class="toggle" id="gf-maxfit" aria-label="Max fit"' + (G.maxFit ? ' checked' : '') + '>' +
    '  </div>' +
    '</div>' +

    /* CTA */
    '<button class="btn gf-cta" id="gf-tailor-apply" disabled>' +
    '  <span class="gf-cta-bolt">\u26A1</span> Tailor &amp; apply' +
    '</button>' +
    (hasProfile ? '' :
      '<div class="gf-notice">No resume yet — <a href="#" id="gf-goto-resume">load one first</a>.</div>');

  /* --- wiring --- */

  c.querySelector('#gf-jd-toggle').addEventListener('click', () => {
    const body = c.querySelector('#gf-jd');
    const hidden = body.hasAttribute('hidden');
    if (hidden) body.removeAttribute('hidden'); else body.setAttribute('hidden', '');
    c.querySelector('#gf-caret').textContent = hidden ? '\u25B4' : '\u25BE';
    c.querySelector('#gf-jd-toggle').firstChild.textContent = hidden ? 'Hide the description ' : 'See the description ';
  });

  const gotoResume = c.querySelector('#gf-goto-resume');
  if (gotoResume) gotoResume.addEventListener('click', (ev) => {
    ev.preventDefault();
    ctx.prefill = { tab: 'profile', sub: 'resume' };
    ctx.navigate('profile');
  });

  const cta = c.querySelector('#gf-tailor-apply');
  const variantSel = c.querySelector('#gf-variant');
  const maxfit = c.querySelector('#gf-maxfit');
  maxfit.addEventListener('change', () => { G.maxFit = maxfit.checked; });

  /* Variants dropdown. */
  try {
    const resp = await ctx.sendMessage({ type: 'GET_VARIANTS' });
    G.variants = (resp && resp.variants) || [];
    variantSel.innerHTML = G.variants.length
      ? G.variants.map((v) =>
          '<option value="' + e(v.id) + '"' + (v.hasProfile ? '' : ' disabled') + '>' +
          e(v.name) + (v.hasProfile ? '' : ' (empty)') + '</option>').join('')
      : '<option value="">Your saved resume</option>';
    if (G.variantId && G.variants.some((v) => v.id === G.variantId)) variantSel.value = G.variantId;
    variantSel.addEventListener('change', () => { G.variantId = variantSel.value || null; });
  } catch (_e) {
    variantSel.innerHTML = '<option value="">Your saved resume</option>';
  }

  /* Fit score. */
  try {
    const resp = await ctx.sendMessage({ type: 'FIT_SCORE', jdText: jd.text });
    if (resp && !resp.error) {
      G.fit = resp;
      const el = c.querySelector('.gf-ring');
      if (el) el.outerHTML = ringSvg(resp.fit);
      const line = c.querySelector('#gf-match-line');
      if (line) {
        const total = resp.matched.length + resp.gaps.length;
        line.innerHTML = 'You have <b>' + resp.matched.length + ' of ' + total + '</b> top skills';
      }
      const chips = c.querySelector('#gf-skills');
      if (chips) {
        chips.innerHTML =
          resp.matched.slice(0, 10).map((s) => '<span class="chip chip-match">' + e(s) + '</span>').join('') +
          resp.gaps.slice(0, 6).map((s) => '<span class="chip chip-plain">' + e(s) + '</span>').join('');
      }
    }
  } catch (_e) { /* fit stays at the neutral empty state */ }

  cta.disabled = !hasProfile;
  cta.addEventListener('click', () => startTailoring(ctx));
}

function siteName(site) {
  const map = {
    lever: 'Lever', greenhouse: 'Greenhouse', workday: 'Workday',
    ashby: 'Ashby', smartrecruiters: 'SmartRecruiters'
  };
  if (!site) return 'This page';
  return map[String(site).toLowerCase()] || String(site).replace(/^\w/, (ch) => ch.toUpperCase());
}

/* ================================================================== */
/* State 2 — Animated tailoring progress                               */
/* ================================================================== */

const CAROUSEL = ['Reading the job\u2026', 'Matching your resume\u2026', 'Writing the edits\u2026'];

async function startTailoring(ctx) {
  if (!G.job || !G.job.jd) return;
  G.cancelled = false;
  G.checked = {};
  G.fitAfter = null;
  G.aiProgressDetail = '';
  G.jobTitleAtStart = G.job.jd.title || '';
  setPhase('tailoring');

  const jdText = G.job.jd.text;
  const tailoring = ctx.sendMessage({
    type: 'TAILOR',
    jdText,
    variantId: G.variantId || undefined,
    maxFit: G.maxFit
  }).then(async (resp) => {
    G.tailor = resp;
    // Projected fit with the tailored resume (FIT_SCORE accepts a profile).
    try {
      const after = await ctx.sendMessage({ type: 'FIT_SCORE', jdText, profile: resp.tailoredResume });
      if (after && !after.error) G.fitAfter = after;
    } catch (_e) { /* delta is cosmetic */ }
    return resp;
  });

  try {
    const resp = await tailoring;
    if (G.cancelled || G.phase !== 'tailoring') return; // user pressed Cancel
    G.checked = {};
    (resp.edits || []).forEach((ed) => { G.checked[ed.id] = true; });
    setPhase('diff');
  } catch (err) {
    if (G.cancelled) return;
    ctx.toast(err.message || 'Tailoring failed.', 'error');
    setPhase('overview');
  }
}

function renderTailoring(c, ctx) {
  const jd = G.job && G.job.jd;
  const title = (jd && jd.title) || G.jobTitleAtStart;
  const company = (jd && jd.company) || '';

  c.innerHTML =
    '<div class="gf-pinned">' +
    '  <div class="gf-jobtitle gf-small">' + e(title) + '</div>' +
    '  <div class="tiny muted">' + e(company) + '</div>' +
    '</div>' +

    '<div class="card gf-tailor-card">' +
    '  <div class="gf-resume-anim" aria-hidden="true">' +
    '    <div class="gf-anim-line" style="width:62%"></div>' +
    '    <div class="gf-anim-line" style="width:88%"></div>' +
    '    <div class="gf-anim-line" style="width:74%"></div>' +
    '    <div class="gf-anim-line" style="width:81%"></div>' +
    '    <div class="gf-anim-line" style="width:69%"></div>' +
    '    <div class="gf-scanline"></div>' +
    '  </div>' +
    '  <div class="gf-status" id="gf-status"></div>' +
    '  <div class="chips gf-matching-skills" id="gf-matching"></div>' +
    '</div>' +

    '<button class="btn btn-outline btn-block" id="gf-cancel">Cancel</button>';

  c.querySelector('#gf-cancel').addEventListener('click', () => {
    G.cancelled = true;
    stopTimers();
    setPhase('overview');
  });

  /* Status text carousel. */
  let idx = 0;
  const statusEl = c.querySelector('#gf-status');
  const show = () => {
    if (!statusEl.isConnected) { stopTimers(); return; } // view unmounted
    if (G.aiProgressDetail) {
      statusEl.textContent = G.aiProgressDetail + (G.maxFit ? ' · Max fit' : '');
      return;
    }
    idx = idx % CAROUSEL.length;
    statusEl.innerHTML = e(CAROUSEL[idx]) + (G.maxFit ? ' <span class="badge badge-blue">Max fit</span>' : '');
    idx += 1;
  };
  show();
  G.carouselTimer = setInterval(show, 2400);

  /* "Matching skills" pills trickle in from the fit analysis. */
  const pillHost = c.querySelector('#gf-matching');
  const skills = (G.fit && G.fit.matched) ? G.fit.matched.slice(0, 12) : [];
  let sIdx = 0;
  if (skills.length) {
    G.pillTimer = setInterval(() => {
      if (!pillHost.isConnected) { stopPills(); return; } // view unmounted
      if (sIdx >= skills.length) { stopPills(); return; }
      const pill = document.createElement('span');
      pill.className = 'chip chip-match';
      pill.textContent = skills[sIdx++];
      pillHost.appendChild(pill);
    }, 650);
  }
}

function stopTimers() {
  if (G.carouselTimer) { clearInterval(G.carouselTimer); G.carouselTimer = null; }
  stopPills();
}
function stopPills() {
  if (G.pillTimer) { clearInterval(G.pillTimer); G.pillTimer = null; }
}

/* ================================================================== */
/* State 3 — Interactive diff & grounding verification                 */
/* ================================================================== */

function renderDiff(c, ctx) {
  const t = G.tailor;
  if (!t) { setPhase('overview'); return; }
  stopTimers();
  const jd = G.job && G.job.jd;
  const company = (jd && jd.company) || 'this job';
  const edits = t.edits || [];
  const kept = edits.filter((ed) => G.checked[ed.id]).length;
  const unverified = edits.filter((ed) => ed.needsVerification).length;
  const before = G.fit ? G.fit.fit : null;
  const after = G.fitAfter ? G.fitAfter.fit : null;

  const expIndex = {};
  const base = (t.tailoredResume && t.tailoredResume.experience) || [];
  base.forEach((xp, i) => { expIndex[xp.id] = xp; });

  c.innerHTML =
    '<div class="gf-diff-head">' +
    '  <div>' +
    '    <div class="gf-diff-title">' + e(edits.length) + ' edit' + (edits.length === 1 ? '' : 's') + ' for ' + e(company) + '</div>' +
    '    <div class="gf-diff-meta">' +
    (G.maxFit ? '<span class="badge badge-blue">Max fit</span>' : '') +
    (before != null && after != null
      ? '<span class="gf-score-delta">' + e(before) + '% \u2192 <b>' + e(after) + '%</b></span>'
      : '') +
    '    </div>' +
    '  </div>' +
    '  <button class="btn btn-outline btn-sm" id="gf-reset">Reset</button>' +
    '</div>' +

    (unverified > 0
      ? '<div class="gf-amber-banner">\u26A0 ' +
        (unverified === 1
          ? 'One change needs your eye: a figure we didn\u2019t verify'
          : e(unverified) + ' changes need your eye: figures we didn\u2019t verify') +
        '</div>'
      : '') +

    '<div id="gf-edit-groups"></div>' +

    '<div class="gf-sticky-footer">' +
    '  <button class="btn btn-outline" id="gf-back">\u2190 Back</button>' +
    '  <button class="btn btn-primary gf-use-btn" id="gf-use" disabled>Use ' + e(kept) + ' edit' + (kept === 1 ? '' : 's') + '</button>' +
    '</div>';

  /* Group edits by resume section. */
  const groups = [];
  const byKey = new Map();
  for (const ed of edits) {
    let key, head;
    if (ed.type === 'summary') {
      key = 'summary';
      head = { title: 'Professional summary' };
    } else if (ed.expId && expIndex[ed.expId]) {
      const xp = expIndex[ed.expId];
      key = 'exp:' + ed.expId;
      const dates = [xp.start, xp.end].filter(Boolean).join(' – ');
      head = {
        title: 'Work experience',
        role: xp.role || '',
        company: xp.company || '',
        dates
      };
    } else {
      key = 'other';
      head = { title: 'Other improvements' };
    }
    if (!byKey.has(key)) { byKey.set(key, { head, edits: [] }); groups.push(byKey.get(key)); }
    byKey.get(key).edits.push(ed);
  }

  const host = c.querySelector('#gf-edit-groups');
  groups.forEach((group, gi) => {
    const wrap = document.createElement('div');
    wrap.className = 'gf-edit-group';
    let head =
      '<div class="section-title">' + e(group.head.title) + '</div>';
    if (group.head.role || group.head.company) {
      head += '<div class="gf-role-line">' + e(group.head.role) +
        (group.head.company ? ' — ' + e(group.head.company) : '') +
        (group.head.dates ? ' <span class="tiny muted">' + e(group.head.dates) + '</span>' : '') +
        '</div>';
    }
    wrap.innerHTML = head;
    group.edits.forEach((ed) => {
      wrap.appendChild(editCard(ed, ctx));
    });
    host.appendChild(wrap);
  });

  c.querySelector('#gf-reset').addEventListener('click', () => {
    edits.forEach((ed) => { G.checked[ed.id] = true; });
    syncUseBtn(c, edits);
    c.querySelectorAll('.gf-edit-card input[type="checkbox"]').forEach((cb) => { cb.checked = true; });
  });

  c.querySelector('#gf-back').addEventListener('click', () => setPhase('overview'));

  c.querySelector('#gf-use').addEventListener('click', () => useEdits(ctx, edits));
}

function editCard(ed, ctx) {
  const card = document.createElement('div');
  card.className = 'gf-edit-card' + (ed.needsVerification ? ' gf-needs-check' : '');
  const isNew = ed.type === 'new-bullet';

  card.innerHTML =
    '<div class="gf-edit-top">' +
    '  <div class="gf-edit-badges">' +
    (isNew ? '<span class="badge badge-blue">New duty</span>' : '') +
    (ed.needsVerification ? '<span class="badge badge-amber">Check this figure</span>' : '') +
    (ed.criticNote ? '<span class="tiny muted" title="' + e(ed.criticNote) + '">' + e(String(ed.criticNote).slice(0, 60)) + '</span>' : '') +
    '  </div>' +
    '  <label class="gf-keep"><input type="checkbox" data-edit="' + e(ed.id) + '"' + (G.checked[ed.id] ? ' checked' : '') + '> Keep</label>' +
    '</div>' +
    '<div class="gf-diff-line">' + diffHtml(ed.oldText, ed.newText) + '</div>' +
    '<button class="gf-show-original">Show original</button>' +
    '<div class="gf-original" hidden>' + e(ed.oldText || '(new addition)') + '</div>';

  card.querySelector('input[type="checkbox"]').addEventListener('change', (ev) => {
    G.checked[ed.id] = ev.target.checked;
    const root = card.closest('#view') || document;
    const useBtn = root.querySelector('#gf-use');
    if (useBtn) {
      const edits = G.tailor.edits || [];
      const kept = edits.filter((x) => G.checked[x.id]).length;
      useBtn.textContent = 'Use ' + kept + ' edit' + (kept === 1 ? '' : 's');
      useBtn.disabled = kept === 0;
    }
  });

  card.querySelector('.gf-show-original').addEventListener('click', (ev) => {
    const orig = card.querySelector('.gf-original');
    const btn = ev.target;
    const hidden = orig.hasAttribute('hidden');
    if (hidden) orig.removeAttribute('hidden'); else orig.setAttribute('hidden', '');
    btn.textContent = hidden ? 'Hide original' : 'Show original';
  });

  return card;
}

function syncUseBtn(c, edits) {
  const useBtn = c.querySelector('#gf-use');
  if (!useBtn) return;
  const kept = edits.filter((ed) => G.checked[ed.id]).length;
  useBtn.textContent = 'Use ' + kept + ' edit' + (kept === 1 ? '' : 's');
  useBtn.disabled = kept === 0;
}

async function useEdits(ctx, edits) {
  // Persist keep/dismiss decisions (kept stays the default "pending→kept").
  for (const ed of edits) {
    const status = G.checked[ed.id] ? 'kept' : 'dismissed';
    try {
      await ctx.sendMessage({ type: 'SET_EDIT_STATUS', sessionId: G.tailor.sessionId, editId: ed.id, status });
    } catch (_e) { /* session still usable even if one status write fails */ }
  }
  setPhase('autofill');
  // Kick off auto-fill with the tailored session (best effort — the phase-4
  // view works even if auto-fill is disabled, the user just fills manually).
  try {
    const resp = await ctx.sendMessage({ type: 'AUTOFILL_START', sessionId: G.tailor.sessionId });
    if (resp && resp.error) ctx.toast(resp.error, 'error', 5000);
  } catch (err) {
    ctx.toast(err.message || 'Auto-fill could not start.', 'error', 5000);
  }
  refreshFields(ctx);
}

/* ================================================================== */
/* States 4/5 — Step-by-step autofill / Ready to send                 */
/* ================================================================== */

async function refreshFields(ctx) {
  try {
    const resp = await ctx.sendMessage({ type: 'GUIDE_GET_FIELDS' });
    if (resp && !resp.error && resp.fields) {
      applyFields(resp, ctx);
    }
  } catch (_e) { /* content script not injected — panel shows manual state */ }
}

function applyFields(payload, ctx) {
  const list = Array.isArray(payload.fields) ? payload.fields : [];
  list.__captcha = payload.captcha || [];
  G.fields = list;
  if (G.phase === 'autofill' || G.phase === 'ready') {
    const st = fieldStats(list);
    if (G.phase === 'autofill' && st.ready) {
      setPhase('ready');      // → ready view ("all required fields filled")
    } else {
      updateFieldsPanel(st);  // in-place refresh of the fields section
    }
  } else if (G.phase === 'overview' && list.length) {
    // Fields detected before tailoring (user opened the panel late): nothing
    // to do yet — the flow starts from the CTA.
  }
}

function renderAutofillPhase(c, ctx) {
  const ready = G.phase === 'ready';
  const st = fieldStats(G.fields);
  const jd = G.job && G.job.jd;
  const company = (jd && jd.company) || '';

  c.innerHTML =
    '<h1>' + (ready ? 'Ready to send' : 'Autofilling the page') + '</h1>' +
    '<p class="subtitle">' +
    (ready
      ? 'Everything is filled in — take a last look.'
      : 'We\u2019re filling the form field by field. Missing answers stay amber.') +
    '</p>' +

    (ready
      ? '<div class="gf-ready-card"><span class="gf-check">\u2713</span><div>' +
        '<b>Ready to send</b><div class="tiny muted">It\u2019s all on this page.</div></div></div>'
      : '<div class="gf-progress-head">' +
        '<span id="gf-progress-label">' + e(st.filled) + ' of ' + e(st.total) + ' filled</span>' +
        '<span class="badge badge-amber gf-check-badge" style="' + (st.unansweredCount ? '' : 'display:none') + '">' +
        e(st.unansweredCount) + ' to check</span>' +
        '</div>') +

    '<div class="gf-squares" id="gf-squares"></div>' +
    '<div class="tiny muted" id="gf-counts">' + countsLine(st) + '</div>' +
    '<div id="gf-issues"></div>' +

    '<div class="gf-sticky-footer">' +
    '  <button class="btn btn-outline" id="gf-stop">' +
    (ready ? 'Stop here' : 'Stop here') + '</button>' +
    (ready
      ? '<button class="btn btn-primary gf-go-btn" id="gf-show-me">Show me</button>'
      : '<button class="btn btn-outline" id="gf-skip">Skip here</button>' +
        '<button class="btn btn-primary gf-go-btn" id="gf-take-me">Take me there</button>') +
    '</div>';

  paintFields(st, ctx);

  c.querySelector('#gf-stop').addEventListener('click', () => {
    // End the flow here; the page keeps whatever was filled.
    ctx.refreshTabContext();
    setPhase('overview');
  });

  const takeMe = c.querySelector('#gf-take-me');
  if (takeMe) takeMe.addEventListener('click', () => {
    const stNow = fieldStats(G.fields);
    const next = stNow.unanswered[0] || (stNow.fields.find((f) => !f.filled) || stNow.fields[0]);
    if (next) {
      ctx.sendMessage({ type: 'GUIDE_SCROLL', mode: 'field', fieldKey: next.key, label: next.label }).catch(() => {});
    } else {
      ctx.sendMessage({ type: 'GUIDE_SCROLL', mode: 'submit' }).catch(() => {});
    }
  });

  const skip = c.querySelector('#gf-skip');
  if (skip) skip.addEventListener('click', () => setPhase('waiting'));

  const showMe = c.querySelector('#gf-show-me');
  if (showMe) showMe.addEventListener('click', () => {
    ctx.sendMessage({ type: 'GUIDE_SCROLL', mode: 'submit' }).catch(() => {});
  });

  // Don't miss a field snapshot that arrived while we were rendering.
  if (!st.total) refreshFields(ctx);
}

function countsLine(st) {
  return e(st.filled) + ' Filled \u00B7 ' + e(st.attached) + ' Attached \u00B7 ' + e(st.unansweredCount) + ' Unanswered';
}

function updateFieldsPanel(st) {
  const c = G.container;
  if (!c) return;
  const squares = c.querySelector('#gf-squares');
  const counts = c.querySelector('#gf-counts');
  const label = c.querySelector('#gf-progress-label');
  const issues = c.querySelector('#gf-issues');
  if (!squares) return;
  paintSquares(squares, st);
  if (counts) counts.textContent = countsLine(st);
  if (label) label.textContent = st.filled + ' of ' + st.total + ' filled';
  if (issues) paintIssues(issues, st, G.ctx);
  const badge = c.querySelector('.gf-check-badge');
  if (badge) {
    badge.textContent = st.unansweredCount + ' to check';
    badge.style.display = st.unansweredCount ? '' : 'none';
  }
}

function paintFields(st, ctx) {
  const squares = ctx ? G.container.querySelector('#gf-squares') : null;
  if (squares) paintSquares(squares, st);
  const issues = G.container.querySelector('#gf-issues');
  if (issues) paintIssues(issues, st, G.ctx);
}

function paintSquares(host, st) {
  host.innerHTML = '';
  const max = 16;
  const fields = st.fields.slice(0, max);
  fields.forEach((f) => {
    const sq = document.createElement('span');
    sq.className = 'gf-square' + (f.filled ? ' filled' : (f.required ? ' todo' : ''));
    sq.title = f.label + (f.filled ? ' — filled' : ' — needs your answer');
    host.appendChild(sq);
  });
  if (st.fields.length > max) {
    const more = document.createElement('span');
    more.className = 'gf-square-more';
    more.textContent = '+' + (st.fields.length - max);
    host.appendChild(more);
  }
}

function paintIssues(host, st, ctx) {
  host.innerHTML = '';

  /* CAPTCHA row */
  const captcha = st.fields.__captcha || [];
  if (captcha.length) {
    const row = document.createElement('div');
    row.className = 'gf-captcha-row';
    row.innerHTML = '\uD83D\uDD12 This page uses a CAPTCHA — solve it yourself, we can\u2019t (and shouldn\u2019t).';
    host.appendChild(row);
  }

  /* Unanswered required questions */
  if (st.unansweredCount) {
    const block = document.createElement('div');
    block.className = 'gf-unanswered';
    block.innerHTML = '<div class="section-title">Needs your answer</div>';
    st.unanswered.forEach((f) => {
      const row = document.createElement('button');
      row.className = 'gf-question-row';
      const hint = f.kind === 'select' || f.kind === 'radio'
        ? 'Select'
        : f.kind === 'checkbox' ? 'Check' : 'Type it';
      row.innerHTML =
        '<span class="gf-q-label">' + e(f.label) + '</span>' +
        '<span class="gf-q-hint">' + hint + '</span>';
      row.addEventListener('click', () => {
        ctx.sendMessage({ type: 'GUIDE_SCROLL', mode: 'field', fieldKey: f.key, label: f.label }).catch(() => {});
      });
      block.appendChild(row);
    });
    host.appendChild(block);
  }

  /* "Said for you" — auto-answered items with inline teach */
  if (st.autoFilled.length) {
    const said = document.createElement('div');
    said.className = 'gf-said';
    said.innerHTML = '<div class="section-title">Said for you</div>';
    st.autoFilled.slice(0, 12).forEach((f) => {
      const row = document.createElement('div');
      row.className = 'gf-said-row';
      row.innerHTML =
        '<span class="gf-q-label">' + e(f.label) + '</span>' +
        '<span class="gf-said-val">' + e(f.value || '') + '</span>' +
        '<button class="btn btn-outline btn-sm">Wrong?</button>';
      row.querySelector('button').addEventListener('click', () => teachModal(ctx, f));
      said.appendChild(row);
    });
    host.appendChild(said);
  }

  /* "All questions" accordion */
  if (st.fields.length) {
    const acc = document.createElement('div');
    acc.className = 'gf-accordion gf-all-acc';
    acc.innerHTML = (G.allOpen ? '\u25B4 ' : '\u25BE ') + 'All questions (' + st.fields.length + ')';
    acc.addEventListener('click', () => { G.allOpen = !G.allOpen; updateFieldsPanel(fieldStats(G.fields)); });
    host.appendChild(acc);
    if (G.allOpen) {
      const all = document.createElement('div');
      all.className = 'gf-all-list';
      st.fields.forEach((f) => {
        const row = document.createElement('div');
        row.className = 'gf-all-row';
        row.innerHTML =
          '<span class="gf-q-label">' + e(f.label) + (f.required ? ' <span class="gf-req">*</span>' : '') + '</span>' +
          '<span class="' + (f.filled ? 'gf-all-val' : 'gf-all-empty') + '">' +
          (f.filled ? e(f.value || 'filled') : 'not answered') + '</span>';
        row.addEventListener('click', () => {
          ctx.sendMessage({ type: 'GUIDE_SCROLL', mode: 'field', fieldKey: f.key, label: f.label }).catch(() => {});
        });
        all.appendChild(row);
      });
      host.appendChild(all);
    }
  }
}

function teachModal(ctx, f) {
  ctx.showModal({
    title: 'Teach ApplyPilot',
    bodyHTML:
      '<p class="tiny muted">What should we answer next time we see "' + e(f.label) + '"?</p>' +
      '<input type="text" id="gf-teach-input" class="gf-input" value="' + e(f.value || '') + '">',
    actions: [
      { label: 'Cancel', kind: 'outline' },
      {
        label: 'Save answer',
        kind: 'primary',
        onClick: () => {
          const input = document.getElementById('gf-teach-input');
          const value = input ? input.value.trim() : '';
          if (!value) return;
          ctx.sendMessage({ type: 'SAVE_QA_ENTRY_FROM_FIELD', label: f.label, value })
            .then(() => ctx.toast('Saved to your facts — we\u2019ll use it next time.', 'success'))
            .catch((err) => ctx.toast(err.message || 'Could not save.', 'error'));
        }
      }
    ]
  });
}

/* ================================================================== */
/* State 6 — Waiting for the page to confirm                            */
/* ================================================================== */

function renderWaiting(c, ctx) {
  const st = fieldStats(G.fields);
  const captcha = st.fields.__captcha || [];
  c.innerHTML =
    '<h1>Waiting for the page to confirm\u2026</h1>' +
    '<p class="subtitle">You hit submit. We\u2019ll confirm the moment the page does.</p>' +
    '<div class="card gf-checklist">' +
    checkRow('Resume attached', st.attached > 0) +
    checkRow('Answers filled', st.unansweredCount === 0 && st.filled > 0,
      st.unansweredCount ? st.unansweredCount + ' still empty' : st.filled + ' filled') +
    (captcha.length ? checkRow('CAPTCHA', false, 'needs you') : '') +
    '</div>' +
    '<div class="gf-sticky-footer">' +
    '  <button class="btn btn-outline" id="gf-wait-stop">Stop here</button>' +
    '  <button class="btn btn-outline" id="gf-wait-back">It didn\u2019t send</button>' +
    '</div>';

  c.querySelector('#gf-wait-stop').addEventListener('click', () => setPhase('applied') );
  c.querySelector('#gf-wait-back').addEventListener('click', () => setPhase('autofill'));
}

function checkRow(label, ok, note) {
  return (
    '<div class="gf-check-row">' +
    '<span class="' + (ok ? 'gf-check gf-check-ok' : 'gf-check') + '">' + (ok ? '\u2713' : '\u25CB') + '</span>' +
    '<span>' + e(label) + '</span>' +
    (note ? '<span class="tiny muted" style="margin-left:auto">' + e(note) + '</span>' : '') +
    '</div>'
  );
}

/* ================================================================== */
/* State 7 — Applied & up next                                         */
/* ================================================================== */

async function renderApplied(c, ctx) {
  const st = fieldStats(G.fields);
  const jd = G.job && G.job.jd;
  const company = (jd && jd.company) || '';
  const title = (jd && jd.title) || G.jobTitleAtStart || 'Application';

  /* Persist to the tracker exactly once. */
  if (!G.savedAppId) {
    try {
      const resp = await ctx.sendMessage({
        type: 'SAVE_APPLICATION',
        app: {
          company,
          title,
          url: (jd && jd.url) || (G.job && G.job.sourceUrl) || '',
          status: 'applied',
          sessionId: G.tailor ? G.tailor.sessionId : ''
        }
      });
      G.savedAppId = resp && resp.ok ? 'saved' : 'failed';
      await ctx.refresh({ silent: true });
    } catch (_e) { G.savedAppId = 'failed'; }
  }

  const apps = (ctx.state && ctx.state.applications) || [];
  const today = new Date().toISOString().slice(0, 10);
  const todayCount = apps.filter((a) => a.status === 'applied' && String(a.date || '').slice(0, 10) === today).length;
  const goal = Math.max(1, parseInt((ctx.state && ctx.state.settings && ctx.state.settings.dailyGoal) || 15, 10) || 15);
  const pct = Math.min(100, Math.round((todayCount / goal) * 100));

  /* Up next: recent detected jobs that are not in the tracker yet. */
  let upNext = [];
  try {
    const hist = await ctx.sendMessage({ type: 'GET_HISTORY' });
    const appliedUrls = new Set(apps.map((a) => String(a.url || '').replace(/[#?].*$/, '')));
    upNext = ((hist && hist.jobs) || [])
      .filter((j) => j && !appliedUrls.has(String(j.url || '').replace(/[#?].*$/, '')))
      .filter((j) => !((jd && jd.url) && String(j.url) === String(jd.url).replace(/[#?].*$/, '')))
      .slice(0, 3);
  } catch (_e) { /* history is optional enrichment */ }

  c.innerHTML =
    '<div class="gf-applied-hero"><span class="gf-applied-check">\u2713</span></div>' +
    '<h1 class="gf-applied-title">Applied</h1>' +
    '<p class="subtitle">' + e(title) + (company ? ' at ' + e(company) : '') + '</p>' +

    '<div class="card">' +
    '  <div class="gf-summary-row">' +
    '    <div class="gf-stat"><b>' + e(st.filled) + '</b><span>Filled</span></div>' +
    '    <div class="gf-stat"><b>' + e(st.attached) + '</b><span>Attached</span></div>' +
    '    <div class="gf-stat"><b>' + (G.tailor ? e((G.tailor.edits || []).length) : '0') + '</b><span>Tailored</span></div>' +
    '  </div>' +
    '  <a href="#" class="gf-tracker-link" id="gf-tracker">Open Tracker \u203A</a>' +
    '</div>' +

    '<div class="card">' +
    '  <div class="gf-goal-line"><b>' + e(todayCount) + '</b> today \u00B7 Goal: ' + e(goal) + '</div>' +
    '  <div class="quota-bar"><div class="quota-bar-fill" style="width:' + pct + '%"></div></div>' +
    '  <a href="#" class="tiny muted" id="gf-edit-goal" style="float:right;margin-top:4px">Edit goal</a>' +
    '</div>' +

    '<div class="card">' +
    '  <div class="card-head"><div class="card-title">Up next</div></div>' +
    (upNext.length
      ? upNext.map((j) =>
        '<div class="gf-next-row">' +
        '  <div><div class="gf-next-title">' + e(j.title || 'Role') + '</div>' +
        '  <div class="tiny muted">' + e(j.company || siteName(j.site)) + '</div></div>' +
        '  <button class="btn btn-outline btn-sm" data-url="' + e(j.applyUrl || j.url) + '">Open job \u203A</button>' +
        '</div>').join('')
      : '<div class="tiny muted">Find more jobs and they\u2019ll queue up here.</div>') +
    '</div>' +

    '<a href="#" class="gf-facts-link" id="gf-facts">Your facts — teach us better answers \u203A</a>';

  const openTracker = c.querySelector('#gf-tracker');
  if (openTracker) openTracker.addEventListener('click', (ev) => { ev.preventDefault(); ctx.navigate('tracker'); });

  const editGoal = c.querySelector('#gf-edit-goal');
  if (editGoal) editGoal.addEventListener('click', (ev) => {
    ev.preventDefault();
    ctx.showModal({
      title: 'Daily goal',
      bodyHTML: '<input type="number" min="1" max="100" id="gf-goal-input" class="gf-input" value="' + e(String(goal)) + '">',
      actions: [
        { label: 'Cancel', kind: 'outline' },
        {
          label: 'Save', kind: 'primary',
          onClick: () => {
            const val = parseInt(document.getElementById('gf-goal-input').value, 10);
            if (!val || val < 1) return;
            ctx.sendMessage({ type: 'SAVE_SETTINGS', settings: { dailyGoal: val } })
              .then(() => ctx.refresh({ silent: true }))
              .then(() => { if (G.phase === 'applied') renderPhase(); })
              .catch(() => {});
          }
        }
      ]
    });
  });

  c.querySelectorAll('[data-url]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const url = btn.dataset.url;
      if (url && /^https?:/i.test(url)) {
        ctx.sendMessage({ type: 'OPEN_URL', url }).catch(() => {
          try { window.open(url, '_blank'); } catch (_e) { /* noop */ }
        });
      }
    });
  });

  const facts = c.querySelector('#gf-facts');
  if (facts) facts.addEventListener('click', (ev) => { ev.preventDefault(); ctx.navigate('settings'); });
}

/* ------------------------------------------------------------------ */
/* Broadcast hook (called by popup.js for every runtime message)       */
/* ------------------------------------------------------------------ */

export function handleGuideBroadcast(msg, sender) {
  if (!msg || typeof msg !== 'object') return;
  const ctx = G.ctx;
  const effectiveTabId = msg.tabId != null
    ? msg.tabId
    : (sender && sender.tab && sender.tab.id != null ? sender.tab.id : null);
  const fromForeignTab = effectiveTabId != null && ctx && ctx.activeTab &&
    ctx.activeTab.tabId != null && effectiveTabId !== ctx.activeTab.tabId;

  switch (msg.type) {
    case 'GUIDE_FIELDS_UPDATED': {
      if (fromForeignTab) return;
      applyFields(msg, ctx);
      break;
    }
    case 'GUIDE_SUBMIT_CLICKED': {
      if (fromForeignTab) return;
      if (G.phase === 'autofill' || G.phase === 'ready') setPhase('waiting');
      break;
    }
    case 'GUIDE_APPLIED': {
      if (fromForeignTab) return;
      if (G.phase === 'autofill' || G.phase === 'ready' || G.phase === 'waiting') setPhase('applied');
      break;
    }
    case 'AUTOFILL_DONE':
    case 'AUTOFILL_BLOCKED': {
      if (G.phase === 'autofill' || G.phase === 'ready') refreshFields(ctx);
      break;
    }
    case 'AI_PROGRESS': {
      if (msg.task === 'detection' && G.phase === 'overview') {
        const status = G.container && G.container.querySelector('#gf-detect-status');
        if (status && msg.detail) status.textContent = msg.detail;
        return;
      }
      if (msg.task !== 'tailor' || G.phase !== 'tailoring') return;
      G.aiProgressDetail = msg.detail || '';
      const status = G.container && G.container.querySelector('#gf-status');
      if (status && msg.detail) {
        status.textContent = msg.detail + (G.maxFit ? ' · Max fit' : '');
      }
      break;
    }
    default:
      break;
  }
}

/* ------------------------------------------------------------------ */
/* TAB_UPDATED / focus hook                                            */
/* ------------------------------------------------------------------ */

export function refreshGuideFlow(ctx) {
  if (!ctx) return;
  const job = ctx.activeTab && ctx.activeTab.job;

  /* New job page → reset the flow (unless we're mid/post submit). */
  const newJobKey = job && job.jd ? (job.jd.url || '') + '|' + (job.jd.title || '') : '';
  const oldJobKey = G.job && G.job.jd ? (G.job.jd.url || '') + '|' + (G.job.jd.title || '') : '';
  if (newJobKey && newJobKey !== oldJobKey && !['waiting', 'applied'].includes(G.phase)) {
    G.job = job;
    G.phase = 'overview';
    G.tailor = null;
    G.fit = null;
    G.fields = null;
    G.savedAppId = null;
  } else if (!G.job && job) {
    G.job = job;
    G.savedAppId = null;
  } else if (!G.job) {
    G.job = null;
  }

  if (G.phase === 'waiting' && ctx.activeTab && ctx.activeTab.tabId != null &&
      G.job && job && job.jd && G.job.jd && (job.jd.url || '') !== (G.job.jd.url || '')) {
    // Navigation right after submit → treat as applied.
    setPhase('applied');
    return;
  }

  if (G.container) renderPhase();
}

/* Re-render hook used by popup.js after refreshState(). */
export function refreshGuideAfterState(ctx) {
  if (G.phase === 'applied' && G.container) renderPhase();
}
