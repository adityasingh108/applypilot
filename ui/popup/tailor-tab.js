/* ============================================================================
   ApplyPilot — ui/popup/tailor-tab.js
   JD input (+ optional job title/company/url), TAILOR run, per-edit
   Keep/Dismiss via SET_EDIT_STATUS, live tailored preview, Save to tracker
   (SAVE_APPLICATION with duplicate confirm), and export via the
   contract-addition messages EXPORT_DOCX / EXPORT_PDF.

   v3:
   - Multi-pass progress while tailoring (Extracting -> Rewriting -> Critic
     reviewing), finalized from resp.passes + resp.engine when done.
   - JD scan strip rendered FIRST above the edits: must-have chips,
     nice-to-have chips, red-flags list and dealbreaker alerts (red).
   - Each edit card gains a source chip ("Matched from: …"), an amber verify
     flag when needsVerification, and a critic note line when criticNote.
   - New result buttons: "Attach to this application" (GENERATE_AND_INJECT)
     and an "Highlight on page" toggle (HIGHLIGHT).
   ============================================================================ */

import { saveApplicationWithDupCheck } from './tracker-tab.js';

const PASS_STEPS = [
  { key: 'extractor', label: 'Extracting JD' },
  { key: 'rewriter', label: 'Rewriting bullets' },
  { key: 'critic', label: 'Critic reviewing' },
];

let activeProgressHandler = null;

if (typeof window !== 'undefined') {
  window.addEventListener('applypilot-ai-progress', (event) => {
    const detail = event && event.detail;
    if (detail && detail.task === 'tailor' && activeProgressHandler) activeProgressHandler(detail);
  });
}

export function renderTailorTab(container, ctx) {
  activeProgressHandler = null;
  const e = ctx.escapeHtml;
  const state = ctx.state;
  const quotaLimit = (state.settings && state.settings.quotaLimit) || 3;
  const quotaUsed = state.quotaUsed || 0;
  const quotaHit = quotaUsed >= quotaLimit;

  let session = null; // {sessionId, edits, tailoredResume, title, company, url, jdText, jdScan, passes, engine}
  let resultsHost = null;
  let highlightOn = false;
  let attachError = null; // last GENERATE_AND_INJECT error (renders the helper)
  let progressTimer = null;
  let progressStep = 0;

  /* Consume a prefill coming from the Dashboard "Tailor to this job". */
  const pre = ctx.prefill && ctx.prefill.tab === 'tailor' ? ctx.prefill : null;
  if (pre) ctx.prefill = null;

  container.innerHTML =
    '<h1>Tailor</h1>' +
    '<p class="subtitle">Paste a job description \u2014 your resume is rewritten from your real experience. Nothing is invented.</p>' +

    (quotaHit
      ? '<div class="warn-banner mt-8">\u26A0\uFE0F You have used <b>&nbsp;' + quotaUsed + ' of ' + quotaLimit +
        '&nbsp;</b> free tailors this week. You can still try \u2014 the Unlimited plan (coming soon) lifts the cap.</div>'
      : '') +

    '<div class="card mt-8">' +
    '  <div class="field"><label class="field-label">Job description (required)</label>' +
    '  <textarea id="jd-text" rows="7" placeholder="Paste the full job description here \u2014 responsibilities, requirements, nice-to-haves\u2026">' + e(pre ? pre.jdText || '' : '') + '</textarea></div>' +
    '  <div class="grid-2">' +
    '    <div class="field"><label class="field-label">Job title <span class="opt">(optional)</span></label>' +
    '    <input type="text" id="jd-title" value="' + e(pre ? pre.title || '' : '') + '" placeholder="Senior Frontend Engineer"></div>' +
    '    <div class="field"><label class="field-label">Company <span class="opt">(optional)</span></label>' +
    '    <input type="text" id="jd-company" value="' + e(pre ? pre.company || '' : '') + '" placeholder="Acme Inc."></div>' +
    '  </div>' +
    '  <div class="field"><label class="field-label">Job URL <span class="opt">(optional)</span></label>' +
    '  <input type="url" id="jd-url" value="' + e(pre ? pre.url || '' : '') + '" placeholder="https://linkedin.com/jobs/\u2026"></div>' +
    '  <button class="btn btn-primary btn-block" id="tailor-run">Tailor my resume</button>' +
    '  <div class="hint" style="text-align:center">Uses ' + (quotaLimit - quotaUsed > 0 ? Math.min(quotaLimit - quotaUsed, quotaLimit) : 0) + ' of your remaining free tailors.</div>' +
    '</div>' +
    '<div id="tailor-results" class="mt-12"></div>';

  const results = container.querySelector('#tailor-results');
  resultsHost = results;

  container.querySelector('#tailor-run').addEventListener('click', (ev) => {
    const jdText = container.querySelector('#jd-text').value.trim();
    if (!ctx.state.profile) {
      ctx.toast('No profile loaded yet \u2014 import your resume in the Resume tab first.', 'error');
      ctx.navigate('resume');
      return;
    }
    if (!jdText) {
      ctx.toast('Paste the job description first.', 'error');
      return;
    }
    const btn = ev.currentTarget;
    highlightOn = false;
    attachError = null;
    ctx.setBusy(btn, (async () => {
      renderProgress(); // v3: multi-pass progress while the pipeline runs
      try {
        const resp = await ctx.sendMessage({ type: 'TAILOR', jdText });
        session = {
          sessionId: resp.sessionId,
          edits: resp.edits || [],
          tailoredResume: resp.tailoredResume || null,
          title: container.querySelector('#jd-title').value.trim(),
          company: container.querySelector('#jd-company').value.trim(),
          url: container.querySelector('#jd-url').value.trim(),
          jdText,
          jdScan: resp.jdScan || null,
          passes: resp.passes || null,
          engine: resp.engine || null,
        };
        await ctx.refresh();
        renderResults();
        ctx.toast('Tailoring ready \u2014 review the edits below.', 'success');
      } catch (err) {
        session = null;
        renderResults();
        ctx.toast('Tailoring failed: ' + err.message, 'error');
      } finally {
        stopProgress();
      }
    })());
  });

  /* ---------------- multi-pass progress (v3) ---------------- */

  function renderProgress() {
    stopProgress();
    progressStep = 0;
    resultsHost.innerHTML =
      '<div class="card pass-card">' +
      '  <div class="card-head"><h2 class="card-title">Tailoring\u2026</h2>' +
      '    <span class="tiny muted">Waiting for the selected engine\u2026</span></div>' +
      '  <div class="pass-steps">' +
      PASS_STEPS.map(
        (s, i) =>
          '<div class="pass-step" data-pass-step="' + i + '">' +
          '<span class="pass-dot"></span><span class="pass-label">' + e(s.label) + '</span></div>'
      ).join('') +
      '  </div>' +
      '</div>';
    const host = resultsHost;
    activeProgressHandler = (detail) => {
      if (!host.isConnected) return;
      const stageIndex = PASS_STEPS.findIndex((step) => step.key === detail.stage);
      if (stageIndex >= 0) {
        progressStep = stageIndex;
        updateProgress();
      }
      const label = host.querySelector('.pass-card .card-head .tiny');
      if (label && detail.detail) label.textContent = detail.detail;
      if (detail.stage === 'complete' || detail.stage === 'fallback' || detail.stage === 'heuristic') {
        host.querySelectorAll('[data-pass-step]').forEach((el) => el.classList.remove('active'));
        if (detail.stage === 'complete') {
          host.querySelectorAll('[data-pass-step]').forEach((el) => el.classList.add('done'));
        }
      }
    };
    updateProgress();
  }

  function updateProgress() {
    resultsHost.querySelectorAll('[data-pass-step]').forEach((el, i) => {
      el.classList.toggle('active', i === progressStep);
      el.classList.toggle('done', i < progressStep);
    });
  }

  function stopProgress() {
    if (progressTimer) {
      clearInterval(progressTimer);
      progressTimer = null;
    }
    activeProgressHandler = null;
  }

  /** Final pass report rendered above the results once the resp lands. */
  function passReportHtml() {
    if (!session || !session.passes) return '';
    const engine =
      session.engine === 'llm' ? 'LLM pipeline' : session.engine === 'local' ? 'Local engine' : '';
    const steps = PASS_STEPS.map((s) => {
      const ok = session.passes ? session.passes[s.key] : null;
      const cls = ok === true ? 'done' : ok === false ? 'skipped' : 'unknown';
      const mark = ok === true ? '\u2713' : ok === false ? '\u2013' : '?';
      const note = ok === true ? '' : ok === false ? ' (fell back)' : '';
      return (
        '<span class="pass-mini ' + cls + '" title="' + e(s.label + note) + '">' +
        e(s.label.split(' ')[0]) + ' ' + mark + '</span>'
      );
    }).join('');
    return (
      '<div class="pass-report">' + steps +
      (engine ? '<span class="badge badge-gray">' + e(engine) + '</span>' : '') +
      '</div>'
    );
  }

  /* ---------------- JD scan strip (v3) ---------------- */

  function jdScanHtml(scan) {
    if (!scan) return '';
    const mustHaves = scan.mustHaves || [];
    const niceToHaves = scan.niceToHaves || [];
    const redFlags = scan.redFlags || [];
    const triggered = scan.triggered || scan.dealbreakers || [];
    const misc = [];
    if (scan.staleRepost) misc.push('Possible stale/reposted listing');
    if (scan.vaguePay) misc.push('Vague or missing pay');
    if (Array.isArray(scan.visaFlags) && scan.visaFlags.length) misc.push('Visa/immigration caveats');
    if (scan.seniorityMismatch) misc.push('Seniority mismatch vs your profile');

    if (!mustHaves.length && !niceToHaves.length && !redFlags.length && !triggered.length && !misc.length) {
      return '';
    }

    return (
      '<div class="card jd-scan-card">' +
      '  <div class="card-head"><h2 class="card-title">JD scan</h2>' +
      '    <span class="tiny muted">read the posting before you spend time on it</span></div>' +

      (mustHaves.length
        ? '<div class="jd-scan-row"><span class="jd-scan-key">Must-haves</span><div class="chips">' +
          mustHaves.map((m) => '<span class="chip">' + e(m) + '</span>').join('') + '</div></div>'
        : '') +
      (niceToHaves.length
        ? '<div class="jd-scan-row"><span class="jd-scan-key">Nice-to-haves</span><div class="chips">' +
          niceToHaves.map((m) => '<span class="chip chip-plain">' + e(m) + '</span>').join('') + '</div></div>'
        : '') +
      (redFlags.length
        ? '<div class="jd-scan-row"><span class="jd-scan-key">Red flags</span><ul class="jd-redflags">' +
          redFlags
            .map(
              (r) =>
                '<li class="jd-redflag-' + e(r.severity || 'low') + '">' + e(r.message || String(r)) + '</li>'
            )
            .join('') +
          '</ul></div>'
        : '') +
      (triggered.length
        ? '<div class="jd-scan-row"><span class="jd-scan-key">Dealbreakers</span><div class="jd-dealbreakers">' +
          triggered.map((t) => '<div class="jd-dealbreaker">\u274C ' + e(t.message || t.rule || '') + '</div>').join('') +
          '</div></div>'
        : '') +
      (misc.length
        ? '<div class="jd-scan-row"><span class="jd-scan-key">Also noted</span><div class="chips">' +
          misc.map((m) => '<span class="chip chip-plain">' + e(m) + '</span>').join('') + '</div></div>'
        : '') +
      '</div>'
    );
  }

  /* ---------------- results rendering ---------------- */

  function editBadgeClass(type) {
    switch (type) {
      case 'rewrite': return 'badge-blue';
      case 'add-keyword': return 'badge-violet';
      case 'summary': return 'badge-amber';
      case 'new-bullet': return 'badge-green';
      default: return 'badge-gray';
    }
  }

  /** "Matched from: Backend Intern · bullet #2" from edit.source. */
  function sourceChipHtml(ed) {
    const src = ed.source;
    if (!src) return '';
    let label = '';
    if (src.ref) label = src.ref;
    else if (src.kind === 'skills') label = 'your skills list';
    else if (src.kind === 'summary') label = 'your summary';
    else if (src.kind === 'project') label = 'a project';
    else if (src.kind === 'certification') label = 'a certification';
    else if (src.kind === 'bullet') label = 'a resume bullet';
    else if (typeof src === 'string') label = src;
    if (!label) return '';
    return '<span class="badge badge-gray edit-source-chip" title="Grounding \u2014 where this edit came from">Matched from: ' + e(label) + '</span>';
  }

  function renderResults() {
    if (!session) {
      results.innerHTML =
        '<div class="empty"><span class="empty-emoji">\u2728</span>' +
        '<div class="empty-title">No tailoring yet</div>' +
        '<div class="empty-sub">Paste a JD above and press \u201CTailor my resume\u201D. Edits appear here, each with Keep / Dismiss.</div></div>';
      return;
    }

    const headerBits = [session.title, session.company].filter(Boolean).join(' \u00B7 ');
    results.innerHTML =
      /* v3: JD scan strip FIRST — above the action row and the edits. */
      jdScanHtml(session.jdScan) +
      passReportHtml() +

      '<div class="card">' +
      '  <div class="card-head">' +
      '    <h2 class="card-title">Tailored version</h2>' +
      (headerBits ? '<span class="badge badge-blue">' + e(headerBits) + '</span>' : '') +
      '  </div>' +
      '  <div class="row" style="flex-wrap:wrap;gap:6px">' +
      '    <button class="btn btn-primary btn-sm" id="tailor-save-app">Save to tracker</button>' +
      '    <button class="btn btn-outline btn-sm" id="tailor-autofill">Auto-fill on this page</button>' +
      '    <button class="btn btn-outline btn-sm" id="tailor-attach" title="Generate a .docx and inject it into the application file input">\uD83D\uDCCE Attach to this application</button>' +
      '    <button class="btn btn-outline btn-sm' + (highlightOn ? ' is-on' : '') + '" id="tailor-highlight" title="Highlight JD phrases you match (green) or miss (red) on the page">\uD83D\uDD0D ' + (highlightOn ? 'Clear highlights' : 'Highlight on page') + '</button>' +
      '    <button class="btn btn-outline btn-sm" id="tailor-export-docx">Download .docx</button>' +
      '    <button class="btn btn-outline btn-sm" id="tailor-export-pdf">Export PDF</button>' +
      '  </div>' +
      (attachError
        ? '<div class="warn-banner mt-8" id="tailor-attach-helper">\u26A0\uFE0F <span><b>Could not attach on this page.</b> ' +
          e(attachError) + '<br>Download instead \u2014 this file matches ' +
          e(session.company || 'this company') + ' ' + e(session.title || 'this role') + ': ' +
          '<a class="inline-link" id="tailor-attach-download">Download .docx</a></span></div>'
        : '') +
      '  <div class="hint">Keeping or dismissing an edit updates the tailored resume live in the SW.</div>' +
      '</div>' +

      '<div class="section-title">Edits (' + session.edits.length + ')</div>' +
      '<div class="stack" id="edit-list">' +
      session.edits.map((ed, i) => renderEditCard(ed, i)).join('') +
      (session.edits.length ? '' : '<div class="card">No edits suggested for this JD \u2014 your resume already fits well.</div>') +
      '</div>' +

      '<div class="section-title">Tailored preview</div>' +
      '<div id="tailored-preview">' + ctx.profilePreviewHtml(session.tailoredResume) + '</div>';

    session.edits.forEach((ed, i) => {
      const card = results.querySelector('[data-edit="' + i + '"]');
      // Kept/dismissed cards render only Undo; pending cards render
      // Keep + Dismiss — attach whichever exists.
      const keep = card.querySelector('[data-keep]');
      if (keep) keep.addEventListener('click', () => setEdit(i, 'kept'));
      const dismiss = card.querySelector('[data-dismiss]');
      if (dismiss) dismiss.addEventListener('click', () => setEdit(i, 'dismissed'));
      const undo = card.querySelector('[data-undo]');
      if (undo) undo.addEventListener('click', () => setEdit(i, 'pending'));
    });

    results.querySelector('#tailor-save-app').addEventListener('click', onSaveToTracker);
    results.querySelector('#tailor-autofill').addEventListener('click', (ev) =>
      onAutoFill(ev.currentTarget, { type: 'AUTOFILL_START', sessionId: session.sessionId })
    );
    results.querySelector('#tailor-attach').addEventListener('click', (ev) =>
      onAttach(ev.currentTarget)
    );
    results.querySelector('#tailor-highlight').addEventListener('click', (ev) =>
      onHighlightToggle(ev.currentTarget)
    );
    results.querySelector('#tailor-export-docx').addEventListener('click', (ev) =>
      onExport(ev.currentTarget, { type: 'EXPORT_DOCX', sessionId: session.sessionId })
    );
    results.querySelector('#tailor-export-pdf').addEventListener('click', (ev) =>
      onExport(ev.currentTarget, { type: 'EXPORT_PDF', sessionId: session.sessionId })
    );
    const attachDownload = results.querySelector('#tailor-attach-download');
    if (attachDownload) {
      attachDownload.addEventListener('click', (ev) =>
        onExport(ev.currentTarget, { type: 'EXPORT_DOCX', sessionId: session.sessionId })
      );
    }
  }

  function renderEditCard(ed, i) {
    const status = ed.status || 'pending';
    const cardClass =
      status === 'kept' ? 'edit-card is-kept' : status === 'dismissed' ? 'edit-card is-dismissed' : 'edit-card';
    let actions;
    if (status === 'kept') {
      actions =
        '<span class="edit-status-note" style="color:var(--green)">Kept \u2713</span>' +
        '<button class="btn btn-ghost btn-sm" data-undo>Undo</button>';
    } else if (status === 'dismissed') {
      actions =
        '<span class="edit-status-note muted">Dismissed</span>' +
        '<button class="btn btn-ghost btn-sm" data-undo>Undo</button>';
    } else {
      actions =
        '<button class="btn btn-primary btn-sm" data-keep>Keep</button>' +
        '<button class="btn btn-outline btn-sm" data-dismiss>Dismiss</button>';
    }
    return (
      '<div class="' + cardClass + '" data-edit="' + i + '">' +
      '  <div class="row">' +
      '    <span class="badge badge-type ' + editBadgeClass(ed.type) + '">' + e(ed.type || 'edit') + '</span>' +
      (ed.needsVerification
        ? '<span class="edit-verify" title="Metric not found in your original resume \u2014 confirm it\u2019s real before keeping">\u26A0\uFE0F verify</span>'
        : '') +
      '    <div class="row" style="gap:6px">' + actions + '</div>' +
      '  </div>' +
      '  <div class="mt-4">' + sourceChipHtml(ed) + '</div>' +
      '  <div class="edit-line">' +
      (ed.oldText ? '<div class="edit-old">' + e(ed.oldText) + '</div>' : '') +
      (ed.oldText ? '<div class="tiny muted" style="margin:1px 0">\u2193 becomes</div>' : '<div class="tiny muted" style="margin:2px 0">\u2795 new addition</div>') +
      '<div class="edit-new">' + e(ed.newText || '') + '</div>' +
      '  </div>' +
      (ed.criticNote
        ? '<div class="edit-critic-note"><span class="edit-critic-tag">Critic</span>' + e(ed.criticNote) + '</div>'
        : '') +
      '</div>'
    );
  }

  async function setEdit(i, status) {
    const ed = session.edits[i];
    try {
      const resp = await ctx.sendMessage({
        type: 'SET_EDIT_STATUS',
        sessionId: session.sessionId,
        editId: ed.id,
        status,
      });
      ed.status = status;
      if (resp && resp.tailoredResume) session.tailoredResume = resp.tailoredResume;
      renderResults();
    } catch (err) {
      ctx.toast('Could not update the edit: ' + err.message, 'error');
    }
  }

  async function onSaveToTracker(ev) {
    const btn = ev.currentTarget;
    ctx.setBusy(btn, (async () => {
      const res = await saveApplicationWithDupCheck(ctx, {
        sessionId: session.sessionId,
        company: session.company || 'Unknown company',
        title: session.title || 'Tailored role',
        url: session.url || '',
        date: new Date().toISOString().slice(0, 10),
        status: 'saved',
      });
      await ctx.refresh();
      if (res.saved) ctx.toast('Saved to your tracker (status: saved).', 'success');
    })());
  }

  async function onExport(btn, message) {
    ctx.setBusy(btn, (async () => {
      try {
        await ctx.sendMessage(message);
        ctx.toast('Export requested \u2014 check your downloads.', 'success');
      } catch (err) {
        ctx.toast('Export failed: ' + err.message, 'error');
      }
    })());
  }

  /* v3: build the tailored .docx and inject it into the application's file
     input (GENERATE_AND_INJECT). On error, show the "download instead"
     helper that links to the existing EXPORT_DOCX flow. */
  async function onAttach(btn) {
    attachError = null;
    ctx.setBusy(btn, (async () => {
      try {
        const resp = await ctx.sendMessage({
          type: 'GENERATE_AND_INJECT',
          sessionId: session.sessionId,
          format: 'docx',
        });
        if (!resp || resp.ok === false) {
          throw new Error((resp && resp.error) || 'the page did not accept the file');
        }
        ctx.toast(
          'Attached ' + (resp.filename || 'resume') + ' to ' + (resp.injectedInto || 'the upload field') +
          (resp.totalInputs ? ' (' + resp.totalInputs + ' input' + (resp.totalInputs === 1 ? '' : 's') + ' found)' : ''),
          'success',
          6000
        );
      } catch (err) {
        attachError = err.message;
        ctx.toast('Attach failed: ' + err.message, 'error', 6000);
      }
      renderResults();
    })());
  }

  /* v3: highlight matched/missing JD phrases on the page (HIGHLIGHT). */
  async function onHighlightToggle(btn) {
    ctx.setBusy(btn, (async () => {
      try {
        await ctx.sendMessage({
          type: 'HIGHLIGHT',
          sessionId: highlightOn ? null : session.sessionId, // null clears
        });
        highlightOn = !highlightOn;
        renderResults();
        ctx.toast(
          highlightOn ? 'JD highlights on \u2014 green = matched, red = missing.' : 'Highlights cleared.',
          'success'
        );
      } catch (err) {
        ctx.toast('Highlight failed: ' + err.message, 'error');
      }
    })());
  }

  /* Run the auto-apply copilot on the active tab (fills the form with the
     tailored resume, always stops before submit — see content/auto-fill.js). */
  async function onAutoFill(btn, message) {
    ctx.setBusy(btn, (async () => {
      try {
        const resp = await ctx.sendMessage(message);
        if (resp && resp.ok === false) {
          ctx.toast(resp.message || 'Auto-fill could not start on this page.', 'error');
          return;
        }
        ctx.toast('Auto-fill running \u2014 watch the panel on the page. It never submits for you.', 'info', 5000);
      } catch (err) {
        ctx.toast('Auto-fill failed: ' + err.message, 'error');
      }
    })());
  }

  renderResults();
}
