/* ============================================================================
   ApplyPilot — ui/popup/ats-tab.js
   SCORE_ATS -> gauge + grade, category breakdown bars, severity-ordered
   issues with one-click fixes (APPLY_EDIT_FIX) and projected scores
   (contract-addition message PROJECTION).
   ============================================================================ */

const SEV_ORDER = { high: 0, medium: 1, low: 2 };
const SEV_CLASS = { high: 'sev-high', medium: 'sev-medium', low: 'sev-low' };
const SEV_CARD = { high: 'sev-high-card', medium: 'sev-medium-card', low: 'sev-low-card' };
// core/ats-scorer.js reports critical/warning/info — map onto the UI vocabulary.
const SEV_MAP = { critical: 'high', warning: 'medium', info: 'low', high: 'high', medium: 'medium', low: 'low' };

export function renderAtsTab(container, ctx) {
  const e = ctx.escapeHtml;

  container.innerHTML =
    '<h1>ATS Score</h1>' +
    '<p class="subtitle">See your resume the way an applicant tracking system sees it.</p>' +
    '<div class="card">' +
    '  <div class="row">' +
    '    <div><div class="card-title" style="margin:0">Resume check</div>' +
    '    <div class="card-hint">Scores the profile loaded in the Resume tab</div></div>' +
    '    <button class="btn btn-primary btn-sm" id="ats-run">Score my resume</button>' +
    '  </div>' +
    '</div>' +
    '<div id="ats-results" class="mt-12"></div>';

  const results = container.querySelector('#ats-results');

  container.querySelector('#ats-run').addEventListener('click', (ev) => {
    if (!ctx.state.profile) {
      ctx.toast('No profile loaded yet \u2014 import your resume first.', 'error');
      ctx.navigate('resume');
      return;
    }
    ctx.setBusy(ev.currentTarget, runScore());
  });

  async function runScore() {
    try {
      const resp = await ctx.sendMessage({ type: 'SCORE_ATS' });
      renderResults(resp);
      ctx.toast('Scored: ' + resp.score + '/100 (' + resp.grade + ')', 'success');
    } catch (err) {
      results.innerHTML =
        '<div class="empty"><span class="empty-emoji">\u26A0\uFE0F</span>' +
        '<div class="empty-title">Scoring failed</div>' +
        '<div class="empty-sub">' + e(err.message) + '</div></div>';
      ctx.toast('Scoring failed: ' + err.message, 'error');
    }
  }

  function gaugeSvg(score, grade) {
    const r = 52;
    const c = 2 * Math.PI * r;
    const frac = Math.max(0, Math.min(100, score)) / 100;
    const color = score >= 75 ? 'var(--green)' : score >= 50 ? 'var(--amber)' : 'var(--red)';
    return (
      '<svg width="150" height="150" viewBox="0 0 120 120" role="img" aria-label="ATS score ' + score + ' of 100">' +
      '<circle class="gauge-track" cx="60" cy="60" r="' + r + '"/>' +
      '<circle class="gauge-fill" cx="60" cy="60" r="' + r + '" stroke="' + color + '" ' +
      'stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + (c * (1 - frac)).toFixed(1) + '"/>' +
      '<text class="gauge-num" x="60" y="60" text-anchor="middle" dominant-baseline="middle">' + Math.round(score) + '</text>' +
      '<text class="gauge-grade" x="60" y="78" text-anchor="middle">' + e(grade || '') + '</text>' +
      '</svg>'
    );
  }

  function normBar(v) {
    let n = Number(v) || 0;
    if (n > 0 && n <= 1) n *= 100; // accept 0–1 or 0–100 scales
    return Math.max(0, Math.min(100, Math.round(n)));
  }

  function renderResults(data) {
    const score = Math.max(0, Math.min(100, Math.round(Number(data.score) || 0)));
    const grade = data.grade || '';
    const breakdown = data.breakdown || {};
    const issues = (data.issues || [])
      .map((iss) => ({ ...iss, severity: SEV_MAP[iss.severity] || iss.severity }))
      .slice().sort((a, b) => {
      const sa = SEV_ORDER[a.severity] != null ? SEV_ORDER[a.severity] : 3;
      const sb = SEV_ORDER[b.severity] != null ? SEV_ORDER[b.severity] : 3;
      return sa - sb;
    });

    const bars = [
      ['Contact', breakdown.contact],
      ['Headings', breakdown.headings],
      ['Keywords', breakdown.keywords],
      ['Bullets', breakdown.bullets],
      ['Format', breakdown.format],
    ];

    results.innerHTML =
      '<div class="card">' +
      '  <div class="gauge-wrap">' + gaugeSvg(score, grade) +
      '    <div class="tiny muted">Overall ATS score \u00B7 grade ' + e(grade || 'n/a') + '</div>' +
      '    <div id="ats-projected" class="mt-4 tiny strong"></div>' +
      '  </div>' +
      '</div>' +

      '<div class="section-title">Category breakdown</div>' +
      '<div class="card">' +
      bars.map(([label, v]) => {
        const n = normBar(v);
        return (
          '<div class="bar-row">' +
          '  <div class="bar-head"><span>' + label + '</span><span>' + n + '</span></div>' +
          '  <div class="bar"><div class="bar-fill" style="width:' + n + '%;background:' +
          (n >= 75 ? 'var(--green)' : n >= 50 ? 'var(--amber)' : 'var(--red)') + '"></div></div>' +
          '</div>'
        );
      }).join('') +
      '</div>' +

      '<div class="section-title">Issues (' + issues.length + ')</div>' +
      '<div class="stack" id="issue-list">' +
      (issues.length
        ? issues.map((iss, i) => renderIssue(iss, i)).join('')
        : '<div class="card"><span class="ok-text">\u2713 No issues found \u2014 your resume is ATS-clean.</span></div>') +
      '</div>';

    /* projections (contract addition: PROJECTION) */
    const fixableIds = issues.filter(isFixable).map((iss) => iss.id);
    loadProjection(fixableIds, '#ats-projected', 'Fixing everything below projects to');
    issues.forEach((iss, i) => {
      if (isFixable(iss)) loadProjection([iss.id], '[data-proj="' + i + '"]');
    });

    /* one-click fixes */
    issues.forEach((iss, i) => {
      const btn = results.querySelector('[data-fix="' + i + '"]');
      if (!btn) return;
      btn.addEventListener('click', async (ev) => {
        ctx.setBusy(ev.currentTarget, (async () => {
          try {
            await ctx.sendMessage({ type: 'APPLY_EDIT_FIX', fixId: iss.id });
            await ctx.refresh();
            ctx.toast('Fix applied \u2014 re-scoring.', 'success');
            await runScore();
          } catch (err) {
            ctx.toast('Fix failed: ' + err.message, 'error');
          }
        })());
      });
    });
  }

  function isFixable(iss) {
    return !!(iss.fix || iss.fixable || iss.fixLabel || iss.fixId);
  }

  async function loadProjection(issueIds, selector, prefix) {
    if (!issueIds.length) return;
    try {
      const resp = await ctx.sendMessage({ type: 'PROJECTION', issueIds });
      if (!resp || resp.score == null) return;
      const host = results.querySelector(selector);
      if (!host) return;
      const text = (prefix ? prefix + ' ' : '\u2192 ') + '<b>' + Math.round(resp.score) + '/100</b>';
      if (host.tagName === 'DIV') host.innerHTML = '\uD83D\uDCCF ' + text;
      else host.innerHTML = text;
    } catch (_) {
      /* projection is optional polish; leave the spot blank on failure */
    }
  }

  function renderIssue(iss, i) {
    const sev = iss.severity || 'low';
    const sevClass = SEV_CLASS[sev] || 'sev-low';
    const cardClass = SEV_CARD[sev] || 'sev-low-card';
    const fixable = isFixable(iss);
    return (
      '<div class="issue-card ' + cardClass + '">' +
      '  <div class="row">' +
      '    <span class="badge ' + sevClass + '">' + e(sev) + '</span>' +
      (fixable
        ? '<div class="row" style="gap:8px">' +
          '<span class="tiny strong" data-proj="' + i + '" style="color:var(--green)"></span>' +
          '<button class="btn btn-primary btn-sm" data-fix="' + i + '">Fix</button></div>'
        : '<span class="tiny muted">manual edit needed</span>') +
      '  </div>' +
      '  <div class="issue-msg">' + e(iss.message || iss.msg || 'Issue') + '</div>' +
      '</div>'
    );
  }

  results.innerHTML =
    '<div class="empty"><span class="empty-emoji">\uD83D\uDCCF</span>' +
    '<div class="empty-title">Not scored yet</div>' +
    '<div class="empty-sub">Press \u201CScore my resume\u201D to check contact info, headings, keywords, bullets and formatting.</div></div>';
}
