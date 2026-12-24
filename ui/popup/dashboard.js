/* ============================================================================
   ApplyPilot — ui/popup/dashboard.js
   Greeting, quota widget, pipeline chips, "Analyze this page", recent
   applications, quick actions.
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

    /* Analyze page */
    '<div class="section-title">Current tab</div>' +
    '<div class="card">' +
    '  <div class="row">' +
    '    <div><div class="card-title" style="margin:0">Spot a job?</div>' +
    '    <div class="card-hint">Detects the posting on the active tab</div></div>' +
    '    <button class="btn btn-primary btn-sm" id="dash-analyze">Analyze this page</button>' +
    '  </div>' +
    '  <div id="dash-analyze-result" class="mt-8"></div>' +
    '</div>' +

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

  container.querySelector('#dash-analyze').addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    await ctx.setBusy(btn, (async () => {
      try {
        const resp = await ctx.sendMessage({ type: 'ANALYZE_PAGE_REQ' });
        const jd = extractJd(resp);
        const host = container.querySelector('#dash-analyze-result');
        if (!jd) {
          host.innerHTML =
            '<div class="warn-banner">\uD83D\uDD0E No job posting detected on this tab. ' +
            'Open a job page (LinkedIn, Indeed, Naukri, Workday\u2026) and try again.</div>';
          return;
        }
        let fitLine = '';
        if (jd.text) {
          try {
            const fitResp = await ctx.sendMessage({ type: 'FIT_SCORE', jdText: jd.text });
            if (fitResp && fitResp.fit != null) {
              fitLine = '<div class="tiny muted mt-4">Match vs your profile: <b>' +
                Math.round(fitResp.fit) + '%</b>' +
                ((fitResp.gaps || []).length ? ' \u00B7 gaps: ' + e(fitResp.gaps.slice(0, 4).join(', ')) : '') +
                '</div>';
            }
          } catch (_) { /* fit is a nice-to-have; ignore failures */ }
        }
        const site = jd.site || safeHost(jd.url) || 'this site';
        host.innerHTML =
          '<div class="job-detect">' +
          '  <div class="jd-title">' + e(jd.title || 'Untitled role') + '</div>' +
          '  <div class="job-meta mt-4">' + e(jd.company || 'Unknown company') + ' \u00B7 ' + e(site) + '</div>' +
          fitLine +
          '  <div class="row mt-8">' +
          '    <span class="tiny muted">Ready when you are</span>' +
          '    <button class="btn btn-primary btn-sm" id="dash-tailor-this">Tailor to this job</button>' +
          '  </div>' +
          '</div>';
        host.querySelector('#dash-tailor-this').addEventListener('click', () => {
          ctx.prefill = {
            tab: 'tailor',
            jdText: jd.text || '',
            title: jd.title || '',
            company: jd.company || '',
            url: jd.url || '',
          };
          ctx.navigate('tailor');
        });
        ctx.toast('Job detected: ' + (jd.title || 'untitled role'), 'success');
      } catch (err) {
        ctx.toast('Analyze failed: ' + err.message, 'error');
      }
    })());
  });
}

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
      (a, i) =>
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

/** The SW may relay the content-script reply in slightly different shapes. */
function extractJd(resp) {
  if (!resp) return null;
  if (resp.jd && (resp.jd.title || resp.jd.text || resp.jd.company)) return resp.jd;
  if (resp.type === 'JD_DETECTED' && resp.jd) return resp.jd;
  if (resp.detected && resp.detected.title) return resp.detected;
  if (resp.type === 'JD_NONE' || resp.none) return null;
  if (resp.title || resp.text) return resp; // already unwrapped by the SW
  return null;
}

function safeHost(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch (_) {
    return '';
  }
}
