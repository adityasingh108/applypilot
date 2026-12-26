/* ============================================================================
   ApplyPilot — ui/popup/dashboard.js
   Greeting, quota widget, pipeline chips, live "Current tab" context card
   (v2 §4/§7: driven by GET_TAB_CONTEXT + TAB_UPDATED), recent applications,
   quick actions.
   v3: red "Dealbreaker on this page" alert chip on the context card when the
   active tab's job scan has triggered rules (click to expand them).

   Exports:
     renderDashboard(container, ctx)        — full tab render
     refreshDashboardContext(container, ctx)— lightweight hook called by
                                              popup.js on TAB_UPDATED / focus
                                              / GET_TAB_CONTEXT; re-renders
                                              only the context card.
   ============================================================================ */

export function renderDashboard(container, ctx) {
  const e = ctx.escapeHtml;
  const state = ctx.state;
  const profileName = state.profile && state.profile.basics && state.profile.basics.name;
  const firstName = profileName ? profileName.split(' ')[0] : '';

  const hour = new Date().getHours();
  const greet = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const greeting = firstName ? greet + ', ' + firstName : greet;

  const apps = state.applications || [];
  const counts = { applied: 0, interview: 0, offer: 0, rejected: 0 };
  apps.forEach((a) => {
    if (a.status && a.status in counts) counts[a.status] += 1;
  });

  const quotaUsed = state.quotaUsed || 0;
  const quotaLimit = (state.settings && state.settings.quotaLimit) || 3;
  const quotaLeft = Math.max(0, quotaLimit - quotaUsed);
  const pct = Math.min(100, quotaLimit > 0 ? Math.round((quotaUsed / quotaLimit) * 100) : 100);

  const recent = apps.slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))).slice(0, 5);

  container.innerHTML =
    '<h1>' + e(greeting) + '</h1>' +
    '<p class="subtitle">Here is where your job hunt stands today.</p>' +

    /* Quota widget */
    '<div class="card">' +
    '  <div class="quota-note">' +
    '    <span>\u2708 <b>' + quotaUsed + ' of ' + quotaLimit + '</b> free tailors used this week \u2014 ' +
    (quotaLeft > 0 ? quotaLeft + ' left' : 'none left') + '</span>' +
    '    <button class="btn btn-primary btn-sm" id="dash-upgrade">Upgrade</button>' +
    '  </div>' +
    '  <div class="quota-bar"><div class="quota-bar-fill' + (quotaUsed >= quotaLimit ? ' full' : '') + '" style="width:' + pct + '%"></div></div>' +
    '  <div class="tiny muted">Free plan \u00B7 resets every Monday</div>' +
    '</div>' +

    /* Pipeline */
    '<div class="section-title">Your pipeline</div>' +
    '<div class="pipeline">' +
    '  <div class="pipe-chip" data-goto="tracker" data-status="applied"><div class="pipe-count c-applied">' + counts.applied + '</div><div class="pipe-label">Applied</div></div>' +
    '  <div class="pipe-chip" data-goto="tracker" data-status="interview"><div class="pipe-count c-interview">' + counts.interview + '</div><div class="pipe-label">Interview</div></div>' +
    '  <div class="pipe-chip" data-goto="tracker" data-status="offer"><div class="pipe-count c-offer">' + counts.offer + '</div><div class="pipe-label">Offer</div></div>' +
    '  <div class="pipe-chip" data-goto="tracker" data-status="rejected"><div class="pipe-count c-rejected">' + counts.rejected + '</div><div class="pipe-label">Rejected</div></div>' +
    '</div>' +

    /* Live current-tab context card (v2) */
    '<div class="section-title">Current tab</div>' +
    '<div id="dash-context-host"></div>' +

    /* Quick actions */
    '<div class="section-title">Quick actions</div>' +
    '<div class="qa-grid">' +
    '  <button class="qa-btn" data-goto="tailor"><span class="qa-emoji">\u2728</span><span class="qa-name">Tailor</span><div class="qa-sub">Resume to a JD</div></button>' +
    '  <button class="qa-btn" data-goto="ats"><span class="qa-emoji">\uD83D\uDCCF</span><span class="qa-name">Score</span><div class="qa-sub">ATS check</div></button>' +
    '  <button class="qa-btn" data-goto="builder"><span class="qa-emoji">\uD83D\uDD3C</span><span class="qa-name">Build</span><div class="qa-sub">Pick a template</div></button>' +
    '</div>' +

    /* Recent applications */
    '<div class="section-title">Recent applications</div>' +
    '<div class="card" id="dash-recent"></div>';

  /* ---------- wiring ---------- */

  container.querySelectorAll('[data-goto]').forEach((el) => {
    el.addEventListener('click', () => {
      const status = el.dataset.status || null;
      if (status) ctx.prefill = { tab: 'tracker', status };
      ctx.navigate(el.dataset.goto);
    });
  });

  container.querySelector('#dash-upgrade').addEventListener('click', () => {
    ctx.showModal({
      title: 'ApplyPilot Unlimited',
      bodyHTML:
        '<p><b>Unlimited plan is coming soon.</b></p>' +
        '<p style="margin-top:6px">Unlimited tailoring, unlimited ATS checks and priority exports will be available when billing ships. ' +
        'For now the free plan gives you <b>' + e(String(quotaLimit)) + ' tailors per week</b> at no cost.</p>' +
        '<p style="margin-top:6px;color:#64748b">(This is a demo \u2014 no payments are wired up.)</p>',
      actions: [{ label: 'Got it', kind: 'primary' }],
    });
  });

  renderRecent(container, ctx, recent);

  renderContextCard(container, ctx);
}

/* ------------------------------------------------------------------ */
/* Live current-tab context card (v2 §7)                               */
/* ------------------------------------------------------------------ */

/** Lightweight refresh hook — popup.js calls this on TAB_UPDATED broadcasts,
 *  panel focus and GET_TAB_CONTEXT completion while the dashboard is visible. */
export function refreshDashboardContext(container, ctx) {
  renderContextCard(container, ctx);
}

function renderContextCard(container, ctx) {
  const host = container.querySelector('#dash-context-host');
  if (!host) return;
  const e = ctx.escapeHtml;
  const tc = ctx.activeTab || {};
  const job = tc.job || null;
  const jd = (job && job.jd) || null;
  const form = tc.form || null;
  const hasForm = !!(form && Number(form.fieldCount) > 0);
  const fieldCount = hasForm ? Number(form.fieldCount) : 0;

  /* ---------- empty state: no job detected on this tab ---------- */
  if (!jd || !(jd.title || jd.text || jd.company)) {
    const hostLabel = safeHost(tc.url);
    host.innerHTML =
      '<div class="card">' +
      '  <div class="card-head"><h2 class="card-title">Current tab</h2>' +
      (hostLabel ? '<span class="tiny muted nowrap" title="' + e(tc.url) + '">' + e(hostLabel) + '</span>' : '') +
      '  </div>' +
      '  <div class="empty" style="padding:14px 8px">' +
      '    <div class="empty-title">No job detected on this tab</div>' +
      '    <div class="empty-sub">Open a job posting and scan it. If local detection misses it, AI can inspect the page text using your configured endpoint.</div>' +
      '    <button class="btn btn-outline btn-sm" id="ctx-analyze">Detect now</button>' +
      '  </div>' +
      '</div>';
    const analyze = host.querySelector('#ctx-analyze');
    if (analyze) {
      analyze.addEventListener('click', (ev) => {
        ctx.setBusy(ev.currentTarget, (async () => {
          try {
            const resp = await ctx.sendMessage({ type: 'ANALYZE_PAGE_REQ' });
            await ctx.refreshTabContext();
            if (!ctx.activeTab || !ctx.activeTab.job) {
              ctx.toast((resp && (resp.error || resp.aiError)) || 'No job posting detected on this tab \u2014 open a job page and scan again.', 'info', 6000);
            }
          } catch (err) {
            ctx.toast('Analyze failed: ' + err.message, 'error');
          }
        })());
      });
    }
    return;
  }

  /* ---------- detected job (+ optional form) ---------- */
  const site = jd.site || job.site || safeHost(jd.url || job.sourceUrl || tc.url) || 'this site';

  /* v3: dealbreaker alert chip — the job context carries `scan` (jd-scanner
     output spread with a `dealbreakers` triggered-rule array, same shape as
     the TAILOR response's jdScan). Older builds used `triggered`; read both. */
  const scan = job.scan || (jd && jd.scan) || null;
  const triggered = (scan && ((Array.isArray(scan.dealbreakers) && scan.dealbreakers) || (Array.isArray(scan.triggered) && scan.triggered))) || [];
  const dealbreakerHtml = triggered.length
    ? '<div class="db-alert" id="ctx-db-alert">' +
      '  <button class="db-alert-chip" id="ctx-db-toggle">\u26A0\uFE0F Dealbreaker on this page (' + triggered.length + ')</button>' +
      '  <div class="db-alert-rules" id="ctx-db-rules" style="display:none">' +
      triggered
        .map(
          (t) =>
            '<div class="db-alert-rule"><b>' + e(t.rule || 'rule') + '</b> \u2014 ' + e(t.message || '') + '</div>'
        )
        .join('') +
      '  </div>' +
      '</div>'
    : '';

  host.innerHTML =
    '<div class="card">' +
    '  <div class="card-head"><h2 class="card-title">Current tab</h2>' +
    '    <span class="badge badge-blue ctx-site">' + e(site) + '</span></div>' +
    dealbreakerHtml +
    '  <div class="job-detect">' +
    '    <div class="jd-title">' + e(jd.title || 'Untitled role') + '</div>' +
    '    <div class="job-meta mt-4">' + e(jd.company || 'Unknown company') + '</div>' +
    (jd.detectedBy === 'ai' ? '    <div class="tiny muted mt-4">AI detected from page text</div>' : '') +
    (hasForm
      ? '<div class="ctx-form-line">\uD83E\uDDEA Application form detected \u2014 <b>' + fieldCount + '</b> field' +
        (fieldCount === 1 ? '' : 's') + ' ready to auto-fill</div>'
      : '') +
    '    <div class="ctx-actions mt-8">' +
    '      <button class="btn btn-primary btn-sm" id="ctx-tailor">Tailor to this job</button>' +
    '      <button class="btn btn-outline btn-sm" id="ctx-autofill"' + (hasForm ? '' : ' disabled title="No application form detected on this tab"') + '>Auto-fill this form</button>' +
    '      <button class="btn btn-ghost btn-sm" id="ctx-clear">Clear context</button>' +
    '    </div>' +
    (job.applyUrl
      ? '<div class="ctx-url mt-8">Apply link: <a class="inline-link" href="' + e(job.applyUrl) + '" target="_blank" rel="noopener noreferrer">' + e(safeHost(job.applyUrl) || job.applyUrl) + '</a></div>'
      : '') +
    '  </div>' +
    '</div>';

  const dbToggle = host.querySelector('#ctx-db-toggle');
  if (dbToggle) {
    dbToggle.addEventListener('click', () => {
      const rules = host.querySelector('#ctx-db-rules');
      if (rules) rules.style.display = rules.style.display === 'none' ? '' : 'none';
    });
  }

  host.querySelector('#ctx-tailor').addEventListener('click', () => {
    ctx.prefill = {
      tab: 'tailor',
      jdText: jd.text || '',
      title: jd.title || '',
      company: jd.company || '',
      url: jd.url || job.sourceUrl || tc.url || '',
    };
    ctx.navigate('tailor');
  });

  const autofill = host.querySelector('#ctx-autofill');
  if (autofill && !autofill.disabled) {
    autofill.addEventListener('click', (ev) => {
      const message = tc.sessionId
        ? { type: 'AUTOFILL_START', sessionId: tc.sessionId }
        : { type: 'AUTOFILL_START' };
      // Progress / done / blocked feedback arrives via the existing
      // AUTOFILL_* toast listener in popup.js (v1 behavior).
      ctx.setBusy(ev.currentTarget, (async () => {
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
    });
  }

  host.querySelector('#ctx-clear').addEventListener('click', (ev) => {
    ctx.setBusy(ev.currentTarget, (async () => {
      try {
        await ctx.sendMessage({ type: 'CLEAR_TAB_CONTEXT' });
        await ctx.refreshTabContext();
        ctx.toast('Tab context cleared.', 'success');
      } catch (err) {
        ctx.toast('Could not clear context: ' + err.message, 'error');
      }
    })());
  });
}

/* ------------------------------------------------------------------ */

function renderRecent(container, ctx, recent) {
  const e = ctx.escapeHtml;
  const host = container.querySelector('#dash-recent');
  if (!recent.length) {
    host.innerHTML =
      '<div class="empty"><span class="empty-emoji">\uD83D\uDCCB</span>' +
      '<div class="empty-title">No applications yet</div>' +
      '<div class="empty-sub">Tailor your resume to a job and hit \u201CSave to tracker\u201D.</div>' +
      '<button class="btn btn-primary btn-sm" id="dash-go-tailor">Tailor my resume</button></div>';
    host.querySelector('#dash-go-tailor').addEventListener('click', () => ctx.navigate('tailor'));
    return;
  }
  host.innerHTML = recent
    .map(
      (a) =>
        '<div class="recent-item">' +
        '  <div style="min-width:0">' +
        '    <div class="recent-name">' + e(a.title || 'Untitled role') + '</div>' +
        '    <div class="recent-meta">' + e(a.company || 'Unknown company') + ' \u00B7 ' + e(a.date || '') + '</div>' +
        '  </div>' +
        '  <span class="badge st-' + e(a.status || 'saved') + '">' + e(a.status || 'saved') + '</span>' +
        '</div>'
    )
    .join('');
}

function safeHost(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch (_) {
    return '';
  }
}
