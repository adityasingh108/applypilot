/* ============================================================================
   ApplyPilot — ui/popup/history-tab.js (v2 §7)
   Visited job pages recorded automatically by the service worker
   (chrome.storage key `jobHistory`). Rendered from GET_HISTORY; each row
   offers Open / Apply / Tailor / Delete. Filter by text, sort by recent or
   most visited, clear all with a double confirmation.

   Messages used (v2 contract additions):
     GET_HISTORY                    -> {jobs:[...]} (newest first)
     DELETE_HISTORY_ITEM {id}        -> {ok}
     CLEAR_HISTORY                  -> {ok}
   ============================================================================ */

export function renderHistoryTab(container, ctx) {
  const e = ctx.escapeHtml;

  let jobs = [];
  let loaded = false;
  let filterText = '';
  let sortBy = 'recent';
  let confirmingId = null; // row currently showing the inline delete confirm

  container.innerHTML =
    '<h1>History</h1>' +
    '<p class="subtitle">Job pages you opened \u2014 recorded automatically as you browse.</p>' +
    '<div class="hist-controls">' +
    '  <input type="text" class="hist-filter" id="hist-filter" placeholder="Filter by title, company or site\u2026">' +
    '  <select class="hist-sort" id="hist-sort" title="Sort">' +
    '    <option value="recent">Recent</option>' +
    '    <option value="visited">Most visited</option>' +
    '  </select>' +
    '  <span class="tiny muted hist-count" id="hist-count"></span>' +
    '  <button class="btn btn-danger btn-sm" id="hist-clear">Clear history</button>' +
    '</div>' +
    '<div id="hist-list" class="stack"></div>';

  const listHost = container.querySelector('#hist-list');
  const countHost = container.querySelector('#hist-count');
  const clearBtn = container.querySelector('#hist-clear');

  /* ---------------- data ---------------- */

  async function load() {
    listHost.innerHTML = '<div class="loading-view">Loading\u2026</div>';
    try {
      const resp = await ctx.sendMessage({ type: 'GET_HISTORY' });
      jobs = Array.isArray(resp && resp.jobs) ? resp.jobs : [];
    } catch (err) {
      loaded = true;
      listHost.innerHTML =
        '<div class="empty"><span class="empty-emoji">\u26A0\uFE0F</span>' +
        '<div class="empty-title">Could not load history</div>' +
        '<div class="empty-sub">' + e(err.message) + '</div>' +
        '<button class="btn btn-outline btn-sm" id="hist-retry">Try again</button></div>';
      const retry = listHost.querySelector('#hist-retry');
      if (retry) retry.addEventListener('click', () => load());
      renderCount();
      return;
    }
    loaded = true;
    confirmingId = null;
    renderCount();
    renderList();
  }

  function visibleJobs() {
    const q = filterText.trim().toLowerCase();
    let list = jobs;
    if (q) {
      list = list.filter((j) =>
        [j.title, j.company, j.site].some((v) => v && String(v).toLowerCase().includes(q))
      );
    }
    list = list.slice();
    if (sortBy === 'visited') {
      list.sort((a, b) => (Number(b.visits) || 0) - (Number(a.visits) || 0) ||
        toTime(b.lastSeen) - toTime(a.lastSeen));
    } else {
      list.sort((a, b) => toTime(b.lastSeen) - toTime(a.lastSeen));
    }
    return list;
  }

  function renderCount() {
    countHost.textContent = jobs.length
      ? jobs.length + ' job page' + (jobs.length === 1 ? '' : 's')
      : '';
    clearBtn.disabled = !jobs.length;
  }

  /* ---------------- rendering ---------------- */

  function renderList() {
    if (!loaded) return;

    if (!jobs.length) {
      listHost.innerHTML =
        '<div class="card">' +
        '  <div class="empty"><span class="empty-emoji">\uD83D\uDD52</span>' +
        '  <div class="empty-title">No job pages yet</div>' +
        '  <div class="empty-sub">Open a job posting and it will be recorded here automatically.</div></div>' +
        '  <div class="hist-explainer">ApplyPilot watches the sites you browse (LinkedIn, Indeed, Naukri, ' +
        '  Internshala, Workday and more) and saves every job page it recognizes \u2014 title, company, apply link ' +
        '  and the description \u2014 so you can come back to it later. Nothing is uploaded; everything stays in ' +
        '  this browser.</div>' +
        '</div>';
      return;
    }

    const shown = visibleJobs();
    if (!shown.length) {
      listHost.innerHTML =
        '<div class="empty"><span class="empty-emoji">\uD83D\uDD0E</span>' +
        '<div class="empty-title">No job pages match \u201C' + e(filterText.trim()) + '\u201D</div>' +
        '<div class="empty-sub">Try a different title, company or site name.</div></div>';
      return;
    }

    listHost.innerHTML = shown.map(rowHtml).join('');
    wireRows(shown);
  }

  function rowHtml(j) {
    const visits = Number(j.visits) || 0;
    const site = j.site || hostOf(j.url);
    const isConfirming = confirmingId === j.id;

    const openHtml = j.url
      ? '<a class="btn btn-outline btn-sm" href="' + e(j.url) + '" target="_blank" rel="noopener noreferrer" title="' + e(j.url) + '">Open</a>'
      : '<span class="btn btn-outline btn-sm hist-apply-disabled" role="button" aria-disabled="true" title="No URL stored for this page">Open</span>';
    const applyHtml = j.applyUrl
      ? '<a class="btn btn-outline btn-sm" href="' + e(j.applyUrl) + '" target="_blank" rel="noopener noreferrer" title="' + e(j.applyUrl) + '">Apply</a>'
      : '<span class="btn btn-outline btn-sm hist-apply-disabled" role="button" aria-disabled="true" title="No apply link found on that page">Apply</span>';

    const lastSeen = relativeTime(j.lastSeen);

    const actionsHtml = isConfirming
      ? '<div class="hist-confirm">Delete this entry?' +
        '<button class="btn btn-danger btn-sm" data-act="confirm-del">Delete</button>' +
        '<button class="btn btn-ghost btn-sm" data-act="cancel-del">Cancel</button></div>'
      : '<div class="hist-actions">' +
        openHtml +
        applyHtml +
        '<button class="btn btn-ghost btn-sm" data-act="tailor" title="Prefill the Tailor tab with this job">Tailor</button>' +
        '<button class="btn btn-ghost btn-sm" data-act="delete" title="Remove this entry">Delete</button>' +
        '</div>';

    return (
      '<div class="hist-item" data-hist="' + e(j.id) + '">' +
      '  <div class="row">' +
      '    <div class="hist-main">' +
      '      <div class="hist-title">' + e(j.title || 'Untitled role') + '</div>' +
      '      <div class="hist-meta">' +
      (j.company ? '<span>' + e(j.company) + '</span>' : '') +
      (site ? '<span class="badge badge-gray">' + e(site) + '</span>' : '') +
      (lastSeen ? '<span title="' + e(String(j.lastSeen || '')) + '">' + e(lastSeen) + '</span>' : '') +
      '<span>' + (visits || 1) + ' visit' + (visits === 1 ? '' : 's') + '</span>' +
      '      </div>' +
      '    </div>' +
      actionsHtml +
      '  </div>' +
      '</div>'
    );
  }

  function wireRows(shown) {
    shown.forEach((j) => {
      const row = listHost.querySelector('[data-hist="' + cssEscape(j.id) + '"]');
      if (!row) return;

      const tailorBtn = row.querySelector('[data-act="tailor"]');
      if (tailorBtn) {
        tailorBtn.addEventListener('click', () => {
          ctx.prefill = {
            tab: 'tailor',
            jdText: j.jdText || '',
            title: j.title || '',
            company: j.company || '',
            url: j.url || '',
          };
          ctx.navigate('tailor');
          if (!j.jdText) {
            ctx.toast('Prefilled from history \u2014 paste the job description text to tailor.', 'info', 5000);
          }
        });
      }

      const deleteBtn = row.querySelector('[data-act="delete"]');
      if (deleteBtn) {
        deleteBtn.addEventListener('click', () => {
          confirmingId = j.id;
          renderList();
        });
      }

      const confirmDel = row.querySelector('[data-act="confirm-del"]');
      if (confirmDel) {
        confirmDel.addEventListener('click', async (ev) => {
          await ctx.setBusy(ev.currentTarget, (async () => {
            try {
              await ctx.sendMessage({ type: 'DELETE_HISTORY_ITEM', id: j.id });
              jobs = jobs.filter((x) => x.id !== j.id);
              confirmingId = null;
              renderCount();
              renderList();
              ctx.toast('Entry deleted.', 'success');
            } catch (err) {
              ctx.toast('Could not delete the entry: ' + err.message, 'error');
            }
          })());
        });
      }

      const cancelDel = row.querySelector('[data-act="cancel-del"]');
      if (cancelDel) {
        cancelDel.addEventListener('click', () => {
          confirmingId = null;
          renderList();
        });
      }
    });
  }

  /* ---------------- controls ---------------- */

  container.querySelector('#hist-filter').addEventListener('input', (ev) => {
    filterText = ev.target.value;
    confirmingId = null;
    renderList();
  });

  container.querySelector('#hist-sort').addEventListener('change', (ev) => {
    sortBy = ev.target.value === 'visited' ? 'visited' : 'recent';
    renderList();
  });

  clearBtn.addEventListener('click', async () => {
    if (!jobs.length) return;
    const total = jobs.length;
    const first = await ctx.confirmDialog({
      title: 'Clear history?',
      messageHTML:
        '<p>This removes all <b>' + total + '</b> recorded job page' + (total === 1 ? '' : 's') +
        ' from this browser.</p><p style="margin-top:6px">Your tracker applications are not affected.</p>',
      confirmLabel: 'Continue',
      danger: true,
    });
    if (!first) return;
    const second = await ctx.confirmDialog({
      title: 'Really clear all history?',
      messageHTML: '<p>This cannot be undone. Are you absolutely sure?</p>',
      confirmLabel: 'Yes, clear history',
      danger: true,
    });
    if (!second) return;

    try {
      await ctx.sendMessage({ type: 'CLEAR_HISTORY' });
      jobs = [];
      confirmingId = null;
      filterText = '';
      const filterInput = container.querySelector('#hist-filter');
      if (filterInput) filterInput.value = '';
      renderCount();
      renderList();
      ctx.toast('History cleared.', 'success');
    } catch (err) {
      ctx.toast('Could not clear history: ' + err.message, 'error');
    }
  });

  /* ---------------- helpers ---------------- */

  /** "just now" / "5m ago" / "2h ago" / "3d ago" / short date for older. */
  function relativeTime(ts) {
    const t = toTime(ts);
    if (!t) return '';
    const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (s < 45) return 'just now';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm ago';
    const h = Math.floor(m / 60);
    if (h < 24) return h + 'h ago';
    const d = Math.floor(h / 24);
    if (d < 7) return d + 'd ago';
    return new Date(t).toLocaleDateString();
  }

  load();
}

function toTime(ts) {
  const t = Date.parse(ts);
  return Number.isFinite(t) ? t : 0;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch (_) {
    return '';
  }
}

/** IDs come from the SW (uuid-like) but escape defensively for querySelector. */
function cssEscape(value) {
  return String(value == null ? '' : value).replace(/"/g, '\\"');
}
