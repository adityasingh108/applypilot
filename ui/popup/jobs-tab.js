/* ============================================================================
   ApplyPilot — ui/popup/jobs-tab.js
   Demo job feed (clearly labeled — no live backend). Client-side fit badge:
   Jaccard-style overlap between each job's required skills and the loaded
   profile's skills, plus a gap list and sorting.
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

  container.innerHTML =
    '<h1>Jobs</h1>' +
    '<p class="subtitle">Browse the demo feed and see how each role matches your skills.</p>' +

    '<div class="demo-banner">\uD83D\uDD17 Demo feed \u2014 connect a job API in ' +
    '<a class="inline-link" id="jobs-goto-settings">Settings</a> to pull live listings.</div>' +

    '<div class="card">' +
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
  const settingsLink = container.querySelector('#jobs-goto-settings');
  const resumeLink = container.querySelector('#jobs-goto-resume');
  const dashLink = container.querySelector('#jobs-goto-dash');
  settingsLink.addEventListener('click', () => ctx.navigate('settings'));
  if (resumeLink) resumeLink.addEventListener('click', () => ctx.navigate('resume'));
  dashLink.addEventListener('click', () => ctx.navigate('dashboard'));

  container.querySelector('#jobs-sort').addEventListener('change', (ev) => {
    sortMode = ev.target.value;
    renderList();
  });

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

  function renderList() {
    const withFit = jobs.map((job) => ({ job, fit: hasProfile ? computeFit(job.skills, ctx.state.profile.skills) : null }));
    withFit.sort((a, b) => (sortMode === 'best' && hasProfile ? b.fit.fit - a.fit.fit : a.job.postedDays - b.job.postedDays));
    list.innerHTML = withFit.map(({ job }) => jobCard(job)).join('');
  }

  renderList();
}
