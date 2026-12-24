/* ============================================================================
   ApplyPilot — ui/popup/tailor-tab.js
   JD input (+ optional job title/company/url), TAILOR run, per-edit
   Keep/Dismiss via SET_EDIT_STATUS, live tailored preview, Save to tracker
   (SAVE_APPLICATION), and export via the contract-addition messages
   EXPORT_DOCX / EXPORT_PDF.
   ============================================================================ */

export function renderTailorTab(container, ctx) {
  const e = ctx.escapeHtml;
  const state = ctx.state;
  const quotaLimit = (state.settings && state.settings.quotaLimit) || 3;
  const quotaUsed = state.quotaUsed || 0;
  const quotaHit = quotaUsed >= quotaLimit;

  let session = null; // {sessionId, edits, tailoredResume, title, company, url}
  let resultsHost = null;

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
    ctx.setBusy(btn, (async () => {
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
        };
        await ctx.refresh();
        renderResults();
        ctx.toast('Tailoring ready \u2014 review the edits below.', 'success');
      } catch (err) {
        session = null;
        renderResults();
        ctx.toast('Tailoring failed: ' + err.message, 'error');
      }
    })());
  });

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
      '<div class="card">' +
      '  <div class="card-head">' +
      '    <h2 class="card-title">Tailored version</h2>' +
      (headerBits ? '<span class="badge badge-blue">' + e(headerBits) + '</span>' : '') +
      '  </div>' +
      '  <div class="row" style="flex-wrap:wrap;gap:6px">' +
      '    <button class="btn btn-primary btn-sm" id="tailor-save-app">Save to tracker</button>' +
      '    <button class="btn btn-outline btn-sm" id="tailor-autofill">Auto-fill on this page</button>' +
      '    <button class="btn btn-outline btn-sm" id="tailor-export-docx">Download .docx</button>' +
      '    <button class="btn btn-outline btn-sm" id="tailor-export-pdf">Export PDF</button>' +
      '  </div>' +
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
    results.querySelector('#tailor-export-docx').addEventListener('click', (ev) =>
      onExport(ev.currentTarget, { type: 'EXPORT_DOCX', sessionId: session.sessionId })
    );
    results.querySelector('#tailor-export-pdf').addEventListener('click', (ev) =>
      onExport(ev.currentTarget, { type: 'EXPORT_PDF', sessionId: session.sessionId })
    );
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
      '    <div class="row" style="gap:6px">' + actions + '</div>' +
      '  </div>' +
      '  <div class="edit-line">' +
      (ed.oldText ? '<div class="edit-old">' + e(ed.oldText) + '</div>' : '') +
      (ed.oldText ? '<div class="tiny muted" style="margin:1px 0">\u2193 becomes</div>' : '<div class="tiny muted" style="margin:2px 0">\u2795 new addition</div>') +
      '<div class="edit-new">' + e(ed.newText || '') + '</div>' +
      '  </div>' +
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
      try {
        await ctx.sendMessage({
          type: 'SAVE_APPLICATION',
          app: {
            sessionId: session.sessionId,
            company: session.company || 'Unknown company',
            title: session.title || 'Tailored role',
            url: session.url || '',
            date: new Date().toISOString().slice(0, 10),
            status: 'saved',
          },
        });
        await ctx.refresh();
        ctx.toast('Saved to your tracker (status: saved).', 'success');
      } catch (err) {
        ctx.toast('Could not save to tracker: ' + err.message, 'error');
      }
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
