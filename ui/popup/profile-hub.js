/* ============================================================================
   ApplyPilot — ui/popup/profile-hub.js (v3.1)

   "Profile" section of the top bar. Wraps the resume-centric tabs that used
   to live in the left rail (Overview, Resume, Tailor, ATS Score, Jobs, Prep,
   Builder) behind a compact segmented sub-nav so the top bar stays
   Brand | Home | Profile | Tracker | History | Settings.
   ============================================================================ */

import { renderDashboard } from './dashboard.js';
import { renderResumeTab } from './resume-tab.js';
import { renderTailorTab } from './tailor-tab.js';
import { renderAtsTab } from './ats-tab.js';
import { renderJobsTab } from './jobs-tab.js';
import { renderPrepTab } from './prep-tab.js';
import { renderBuilderTab } from './builder-tab.js';

const SUBTABS = [
  { id: 'overview', label: 'Overview', render: renderDashboard },
  { id: 'resume', label: 'Resume', render: renderResumeTab },
  { id: 'tailor', label: 'Tailor', render: renderTailorTab },
  { id: 'ats', label: 'ATS Score', render: renderAtsTab },
  { id: 'jobs', label: 'Jobs', render: renderJobsTab },
  { id: 'prep', label: 'Prep', render: renderPrepTab },
  { id: 'builder', label: 'Builder', render: renderBuilderTab }
];

let activeSub = 'overview';

export function setActiveSub(id) {
  if (SUBTABS.some((s) => s.id === id)) activeSub = id;
}

export function renderProfileHub(container, ctx) {
  // Cross-tab prefill support: ctx.prefill = { tab:'profile', sub:'tailor', ... }
  const prefill = ctx.prefill;
  if (prefill && prefill.tab === 'profile' && prefill.sub) {
    setActiveSub(prefill.sub);
    ctx.prefill = null;
  }

  container.innerHTML =
    '<div class="hub-subnav" id="hub-subnav">' +
    SUBTABS.map((s) =>
      '<button class="hub-btn' + (s.id === activeSub ? ' active' : '') + '" data-sub="' + s.id + '">' +
      s.label + '</button>').join('') +
    '</div>' +
    '<div class="hub-body" id="hub-body"></div>';

  container.querySelectorAll('#hub-subnav [data-sub]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setActiveSub(btn.dataset.sub);
      renderProfileHub(container, ctx);
    });
  });

  const body = container.querySelector('#hub-body');
  const tab = SUBTABS.find((s) => s.id === activeSub) || SUBTABS[0];
  try {
    tab.render(body, ctx);
  } catch (err) {
    body.innerHTML =
      '<div class="empty"><span class="empty-emoji">\u26A0\uFE0F</span>' +
      '<div class="empty-title">Something went wrong</div>' +
      '<div class="empty-sub">' + ctx.escapeHtml(err.message || String(err)) + '</div></div>';
  }
}
