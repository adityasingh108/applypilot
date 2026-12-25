/* ============================================================================
   ApplyPilot — ui/popup/jobs-tab.js
   Demo job feed (clearly labeled — no live backend). Client-side fit badge:
   Jaccard-style overlap between each job's required skills and the loaded
   profile's skills, plus a gap list and sorting.

   v3: "Harvest All Open Tabs" — HARVEST_TABS scans every open tab for job
   postings, scores fit against the active variant, dedupes against your
   tracker/history and runs the JD scan. The ranked results (fit% badge, gap
   chips, "Already tracked" badge, scan red-flag dots) replace the demo feed
   while shown; a link toggles back to the demo feed.
   ============================================================================ */

const DEMO_JOBS = [
  { id: 'j1', title: 'Senior Frontend Engineer', company: 'Lumen Health', location: 'San Francisco, CA', salary: '$165k \u2013 $195k', postedDays: 1, skills: ['React', 'TypeScript', 'GraphQL', 'Jest', 'Accessibility', 'CI/CD'] },
  { id: 'j2', title: 'Backend Engineer (Go)', company: 'Parcelio', location: 'Remote (US)', salary: '$150k \u2013 $180k', postedDays: 2, skills: ['Go', 'Kubernetes', 'PostgreSQL', 'gRPC', 'Docker', 'AWS'] },
  { id: 'j3', title: 'Full-Stack Developer', company: 'Bright Ledger', location: 'Austin, TX', salary: '$125k \u2013 $150k', postedDays: 3, skills: ['React', 'Node.js', 'TypeScript', 'PostgreSQL', 'REST'] },
  { id: 'j4', title: 'Data Analyst', company: 'Cartwright Media', location: 'New York, NY', salary: '$95k \u2013 $115k', postedDays: 1, skills: ['SQL', 'Python', 'Tableau', 'Excel', 'Statistics'] },
  { id: 'j5', title: 'DevOps Engineer', company: 'Streamline Cloud', location: 'Seattle, WA', salary: '$145k \u2013 $170k', postedDays: 5, skills: ['AWS', 'Terraform', 'Kubernetes', 'CI/CD', 'Linux', 'Docker'] },
  { id: 'j6', title: 'Machine Learning Engineer', company: 'Verde Analytics', location: 'Boston, MA', salary: '$160k \u2013 $190k', postedDays: 2, skills: ['Python', 'PyTorch', 'MLOps', 'SQL', 'AWS'] },
  { id: 'j7', title: 'Mobile Engineer (React Native)', company: 'Wanderly', location: 'Remote (EU)', salary: '\u20AC70k \u2013 \u20AC90k', postedDays: 4, skills: ['React Native', 'TypeScript', 'Redux', 'iOS', 'Android'] },
  { id: 'j8', title: 'QA Automation Engineer', company: 'Northgate Financial', location: 'Chicago, IL', salary: '$105k \u2013 $125k', postedDays: 6, skills: ['Selenium', 'JavaScript', 'Playwright', 'CI/CD', 'API Testing'] },
  { id: 'j9', title: 'Product Manager', company: 'Halo Commerce', location: 'Remote (US)', salary: '$140k \u2013 $165k', postedDays: 2, skills: ['Roadmapping', 'Analytics', 'SQL', 'Stakeholder Management', 'Agile'] },
  { id: 'j10', title: 'Site Reliability Engineer', company: 'PulseMetrics', location: 'Denver, CO', salary: '$150k \u2013 $175k', postedDays: 3, skills: ['Linux', 'Kubernetes', 'AWS', 'Prometheus', 'Incident Response'] },
  { id: 'j11', title: 'Security Analyst', company: 'Aegis Systems', location: 'Washington, DC', salary: '$115k \u2013 $135k', postedDays: 7, skills: ['Network Security', 'SIEM', 'Python', 'Threat Modeling', 'Linux'] },
  { id: 'j12', title: 'Staff Software Engineer', company: 'Orbit Payments', location: 'London, UK', salary: '\u00A395k \u2013 \u00A3120k', postedDays: 1, skills: ['TypeScript', 'Node.js', 'GraphQL', 'AWS', 'System Design', 'Docker'] },
];

function computeFit(jobSkills, profileSkills) {
  const norm = (s) => String(s || '').trim().toLowerCase();
  const req = jobSkills.map(norm);
  const have = new Set(profileSkills.map(norm));
  const matched = [];
  const gaps = [];
  req.forEach((s) => (have.has(s) ? matched : gaps).push(s));
  const union = new Set(req.concat(Array.from(have)));
  const fit = union.size ? Math.round((matched.length / union.size) * 100) : 0;
  // restore original casing for display
  const gapsDisplay = jobSkills.filter((s) => gaps.includes(norm(s)));
  return { fit, matched, gaps: gapsDisplay };
}

export function renderJobsTab(container, ctx) {
  const e = ctx.escapeHtml;
  let sortMode = 'best';
  let jobs = DEMO_JOBS.slice();
  const hasProfile = !!(ctx.state.profile && ctx.state.profile.skills && ctx.state.profile.skills.length);

  /* v3 harvest state */
  let harvest = null; // {results, failed} | null (null = demo feed mode)

  /* Consume a prefill from the command palette ("Harvest all open tabs"). */
  const pre = ctx.prefill && ctx.prefill.tab === 'jobs' ? ctx.prefill : null;
  if (pre) ctx.prefill = null;
  const autoHarvest = !!(pre && pre.action === 'harvest');

  container.innerHTML =
    '<h1>Jobs</h1>' +
    '<p class="subtitle">Scan your open tabs for real postings, or browse the demo feed.</p>' +

    '<div class="card">' +
    '  <div class="row-start" style="gap:10px">' +
    '    <button class="btn btn-primary" id="jobs-harvest">\uD83D\uDCE6 Harvest All Open Tabs</button>' +
    '    <span class="tiny muted" id="jobs-harvest-note">scans every open tab \u2014 ranked by fit, duplicates flagged</span>' +
    '  </div>' +
    '</div>' +

    '<div id="jobs-mode-banner"></div>' +

    '<div class="card mt-8">' +
    '  <div class="row">' +
    (hasProfile
      ? '<span class="small"><b>' + ctx.state.profile.skills.length + '</b> skills loaded from your profile \u2014 fit badges are live.</span>'
      : '<span class="small muted">No profile loaded \u2014 fit badges need your skills. <a class="inline-link" id="jobs-goto-resume">Load one</a></span>') +
    '    <select id="jobs-sort" style="width:130px" title="Sort feed">' +
    '      <option value="best">Best fit first</option>' +
    '      <option value="recent">Most recent</option>' +
    '    </select>' +
    '  </div>' +
    '</div>' +

    '<div class="card mt-8">' +
    '  <div class="row-start">\uD83D\uDD0D <span><b>Score any real job page:</b> open a posting in a tab, go to <a class="inline-link" id="jobs-goto-dash">Dashboard \u2192 Analyze this page</a> and ApplyPilot will detect the JD, score the fit and tailor your resume to it.</span></div>' +
    '</div>' +

    '<div id="jobs-list" class="stack mt-8"></div>';

  const list = container.querySelector('#jobs-list');
  const bannerHost = container.querySelector('#jobs-mode-banner');
  const resumeLink = container.querySelector('#jobs-goto-resume');
  const dashLink = container.querySelector('#jobs-goto-dash');
  if (resumeLink) resumeLink.addEventListener('click', () => ctx.navigate('resume'));
  dashLink.addEventListener('click', () => ctx.navigate('dashboard'));

  container.querySelector('#jobs-sort').addEventListener('change', (ev) => {
    sortMode = ev.target.value;
    renderList();
  });

  /* ---------------- demo feed ---------------- */

  function jobCard(job) {
    const fit = hasProfile ? computeFit(job.skills, ctx.state.profile.skills) : null;
    let fitHtml;
    if (fit) {
      const cls = fit.fit >= 40 ? 'fit-strong' : fit.fit >= 25 ? 'fit-mid' : 'fit-low';
      fitHtml =
        '<div class="row mt-8">' +
        '<span class="fit-badge ' + cls + '">' + fit.fit + '% fit</span>' +
        '<span class="tiny muted">' + fit.matched.length + ' of ' + job.skills.length + ' required skills matched</span>' +
        '</div>' +
        '<div class="gaps">' + (fit.gaps.length ? '<b>Gaps:</b> ' + e(fit.gaps.join(', ')) : '<b style="color:var(--green)">No skill gaps \u2713</b>') + '</div>';
    } else {
      fitHtml = '<div class="gaps">Load a profile to see your fit and skill gaps for this role.</div>';
    }
    return (
      '<div class="card job-card">' +
      '  <div class="row" style="align-items:flex-start">' +
      '    <div style="min-width:0">' +
      '      <h3 class="job-title">' + e(job.title) + '</h3>' +
      '      <div class="job-co">' + e(job.company) + '</div>' +
      '      <div class="job-meta">' + e(job.location) + ' \u00B7 ' + e(job.salary) + ' \u00B7 posted ' + job.postedDays + 'd ago</div>' +
      '    </div>' +
      '  </div>' +
      '  <div class="chips mt-8">' + job.skills.map((s) => '<span class="chip chip-plain">' + e(s) + '</span>').join('') + '</div>' +
      fitHtml +
      '</div>'
    );
  }

  function renderDemoList() {
    const withFit = jobs.map((job) => ({ job, fit: hasProfile ? computeFit(job.skills, ctx.state.profile.skills) : null }));
    withFit.sort((a, b) => (sortMode === 'best' && hasProfile ? b.fit.fit - a.fit.fit : a.job.postedDays - b.job.postedDays));
    list.innerHTML = withFit.map(({ job }) => jobCard(job)).join('');
  }

  /* ---------------- harvest results (v3) ---------------- */

  async function runHarvest() {
    const btn = container.querySelector('#jobs-harvest');
    await ctx.setBusy(btn, (async () => {
      list.innerHTML = '<div class="loading-view">Scanning your open tabs\u2026 (up to 30, no focus stealing)</div>';
      try {
        const resp = await ctx.sendMessage({ type: 'HARVEST_TABS' });
        harvest = {
          results: (resp && resp.results) || [],
          failed: (resp && resp.failed) || [],
        };
        renderMode();
        renderList();
        const n = harvest.results.length;
        ctx.toast(
          n
            ? 'Harvested ' + n + ' job posting' + (n === 1 ? '' : 's') + ' from your open tabs.'
            : 'No job postings found in your open tabs.',
          n ? 'success' : 'info',
          5000
        );
      } catch (err) {
        harvest = null;
        renderMode();
        renderDemoList();
        ctx.toast('Harvest failed: ' + err.message, 'error');
      }
    })());
  }

  function renderMode() {
    if (!harvest) {
      bannerHost.innerHTML =
        '<div class="demo-banner mt-8">\uD83D\uDD17 Demo feed \u2014 connect a job API in ' +
        '<a class="inline-link" id="jobs-goto-settings">Settings</a> to pull live listings.</div>';
      const settingsLink = bannerHost.querySelector('#jobs-goto-settings');
      if (settingsLink) settingsLink.addEventListener('click', () => ctx.navigate('settings'));
      return;
    }
    bannerHost.innerHTML =
      '<div class="demo-banner mt-8">\uD83D\uDCE6 Harvested from your open tabs \u2014 ranked by fit against your profile. ' +
      '<a class="inline-link" id="jobs-back-demo">Back to demo feed</a></div>';
    const back = bannerHost.querySelector('#jobs-back-demo');
    back.addEventListener('click', () => {
      harvest = null;
      renderMode();
      renderList();
    });
  }

  function harvestCard(r) {
    const jd = r.jd || {};
    const title = r.title || jd.title || 'Untitled role';
    const company = (jd && jd.company) || hostOf(r.url);
    const fitNum = Math.max(0, Math.min(100, Math.round(Number(r.fit) || 0)));
    const fitCls = fitNum >= 60 ? 'fit-strong' : fitNum >= 35 ? 'fit-mid' : 'fit-low';
    const gaps = Array.isArray(r.gaps) ? r.gaps : [];
    const scan = r.scan || {};
    const redFlags = Array.isArray(scan.redFlags) ? scan.redFlags : [];
    const dup = r.duplicateOf
      ? '<span class="badge badge-amber" title="Already in your tracker or history">Already tracked</span>'
      : '';

    const flagDots = redFlags.length
      ? '<span class="scan-dots" title="' +
        e(redFlags.map((f) => f.message || String(f)).join('\n')) + '">' +
        redFlags.map(() => '<span class="scan-dot"></span>').join('') +
        '</span> <span class="tiny" style="color:var(--red)">' + redFlags.length + ' red flag' + (redFlags.length === 1 ? '' : 's') + '</span>'
      : '';

    return (
      '<div class="card job-card" data-harvest="' + e(String(r.tabId)) + '">' +
      '  <div class="row" style="align-items:flex-start">' +
      '    <div style="min-width:0">' +
      '      <h3 class="job-title">' + e(title) + '</h3>' +
      '      <div class="job-co">' + e(company) + '</div>' +
      '      <div class="job-meta">' + e(hostOf(r.url) || '') + (jd.location ? ' \u00B7 ' + e(jd.location) : '') + '</div>' +
      '    </div>' +
      '    <span class="fit-badge ' + fitCls + '">' + fitNum + '% fit</span>' +
      '  </div>' +
      '  <div class="row mt-4" style="gap:6px">' + dup + flagDots + '</div>' +
      (gaps.length
        ? '<div class="chips mt-8">' + gaps.map((g) => '<span class="chip chip-plain" title="Skill gap">' + e(g) + '</span>').join('') + '</div>'
        : '<div class="gaps"><b style="color:var(--green)">No skill gaps \u2713</b></div>') +
      '  <div class="row mt-8" style="gap:6px">' +
      (r.url
        ? '<a class="btn btn-outline btn-sm" href="' + e(r.url) + '" target="_blank" rel="noopener noreferrer">Open</a>'
        : '<span class="btn btn-outline btn-sm hist-apply-disabled" role="button" aria-disabled="true" title="No URL for this tab">Open</span>') +
      '    <button class="btn btn-primary btn-sm" data-hact="tailor">Tailor</button>' +
      '    <button class="btn btn-outline btn-sm" data-hact="track">Track</button>' +
      '  </div>' +
      '</div>'
    );
  }

  function wireHarvestCards() {
    harvest.results.forEach((r) => {
      const card = list.querySelector('[data-harvest="' + r.tabId + '"]');
      if (!card) return;
      const jd = r.jd || {};
      const tailorBtn = card.querySelector('[data-hact="tailor"]');
      if (tailorBtn) {
        tailorBtn.addEventListener('click', () => {
          ctx.prefill = {
            tab: 'tailor',
            jdText: jd.text || '',
            title: jd.title || r.title || '',
            company: jd.company || '',
            url: r.url || '',
          };
          ctx.navigate('tailor');
          if (!jd.text) ctx.toast('Prefilled from the harvest \u2014 paste the JD text to tailor.', 'info', 5000);
        });
      }
      const trackBtn = card.querySelector('[data-hact="track"]');
      if (trackBtn) {
        trackBtn.addEventListener('click', (ev) =>
          ctx.setBusy(ev.currentTarget, (async () => {
            const res = await saveTracked({
              company: jd.company || 'Unknown company',
              title: jd.title || r.title || 'Untitled role',
              url: r.url || '',
              date: new Date().toISOString().slice(0, 10),
              status: 'saved',
            });
            if (res.saved) {
              r.duplicateOf = r.duplicateOf || { company: jd.company, title: jd.title };
              renderList();
            }
          })())
        );
      }
    });
  }

  async function saveTracked(app) {
    const { saveApplicationWithDupCheck } = await import('./tracker-tab.js');
    const res = await saveApplicationWithDupCheck(ctx, app);
    await ctx.refresh();
    return res;
  }

  function renderHarvestList() {
    const ranked = harvest.results.slice().sort((a, b) => (Number(b.fit) || 0) - (Number(a.fit) || 0));
    if (!ranked.length) {
      list.innerHTML =
        '<div class="empty"><span class="empty-emoji">\uD83D\uDD0E</span>' +
        '<div class="empty-title">No job postings in your open tabs</div>' +
        '<div class="empty-sub">Open a few job postings in other tabs and press \u201CHarvest All Open Tabs\u201D again.</div></div>';
    } else {
      list.innerHTML = ranked.map((r) => harvestCard(r)).join('');
      wireHarvestCards();
    }
    if (harvest.failed.length) {
      list.innerHTML +=
        '<div class="card mt-8"><div class="tiny muted">' + harvest.failed.length + ' tab' +
        (harvest.failed.length === 1 ? '' : 's') + ' skipped: ' +
        e(harvest.failed.map((f) => f.reason || 'unavailable').join(', ')) + '</div></div>';
    }
  }

  function renderList() {
    if (harvest) renderHarvestList();
    else renderDemoList();
  }

  container.querySelector('#jobs-harvest').addEventListener('click', runHarvest);

  renderMode();
  renderList();
  if (autoHarvest) runHarvest();
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch (_) {
    return '';
  }
}
