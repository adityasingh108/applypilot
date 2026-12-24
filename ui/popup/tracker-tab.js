/* ============================================================================
   ApplyPilot — ui/popup/tracker-tab.js
   Applications list with status dropdown (UPDATE_APPLICATION), status filter
   chips, and an expandable side-by-side original vs tailored diff fetched
   via the contract-addition message GET_DIFF.
   ============================================================================ */

const STATUSES = ['applied', 'interview', 'offer', 'rejected', 'saved'];

export function renderTrackerTab(container, ctx) {
  const e = ctx.escapeHtml;

  /* Consume a filter prefill coming from a Dashboard pipeline chip. */
  const pre = ctx.prefill && ctx.prefill.tab === 'tracker' ? ctx.prefill : null;
  if (pre) ctx.prefill = null;
  let filter = pre && STATUSES.includes(pre.status) ? pre.status : 'all';
  let expandedId = null;

  container.innerHTML =
    '<h1>Tracker</h1>' +
    '<p class="subtitle">Every tailored application, with its status and original\u2013tailored diff.</p>' +
    '<div class="filter-chips" id="tracker-filters"></div>' +
    '<div id="tracker-list" class="stack mt-8"></div>';

  const filtersHost = container.querySelector('#tracker-filters');
  const listHost = container.querySelector('#tracker-list');

  function apps() {
    return (ctx.state.applications || [])
      .slice()
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  }

  function renderFilters() {
    const all = apps();
    const chips = [{ id: 'all', label: 'All', count: all.length }].concat(
      STATUSES.map((s) => ({ id: s, label: s[0].toUpperCase() + s.slice(1), count: all.filter((a) => a.status === s).length }))
    );
    filtersHost.innerHTML = chips
      .map(
        (c) =>
          '<button class="filter-chip' + (filter === c.id ? ' active' : '') + '" data-filter="' + c.id + '">' +
          c.label + ' \u00B7 ' + c.count + '</button>'
      )
      .join('');
    filtersHost.querySelectorAll('[data-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        filter = btn.dataset.filter;
        expandedId = null;
        renderFilters();
        renderList();
      });
    });
  }

  function renderList() {
    const all = apps();
    const shown = filter === 'all' ? all : all.filter((a) => a.status === filter);

    if (!all.length) {
      listHost.innerHTML =
        '<div class="empty"><span class="empty-emoji">\uD83D\uDCCB</span>' +
        '<div class="empty-title">Nothing to track yet</div>' +
        '<div class="empty-sub">Tailor your resume to a job and press \u201CSave to tracker\u201D \u2014 it lands here with its diff.</div>' +
        '<button class="btn btn-primary btn-sm" id="tracker-go-tailor">Start tailoring</button></div>';
      listHost.querySelector('#tracker-go-tailor').addEventListener('click', () => ctx.navigate('tailor'));
      return;
    }

    if (!shown.length) {
      listHost.innerHTML =
        '<div class="empty"><span class="empty-emoji">\uD83D\uDD0E</span>' +
        '<div class="empty-title">No \u201C' + e(filter) + '\u201D applications</div>' +
        '<div class="empty-sub">Try another filter chip above.</div></div>';
      return;
    }

    listHost.innerHTML = shown.map((app) => appCard(app)).join('');

    shown.forEach((app) => {
      const card = listHost.querySelector('[data-app="' + app.id + '"]');
      card.querySelector('.status-select').addEventListener('change', async (ev) => {
        const status = ev.target.value;
        try {
          await ctx.sendMessage({ type: 'UPDATE_APPLICATION', id: app.id, patch: { status } });
          await ctx.refresh();
          ctx.toast('Status updated: ' + app.title + ' \u2192 ' + status, 'success');
          renderFilters();
          renderList();
        } catch (err) {
          ctx.toast('Could not update status: ' + err.message, 'error');
        }
      });
      card.querySelector('.app-main').addEventListener('click', () => {
        expandedId = expandedId === app.id ? null : app.id;
        renderList();
        if (expandedId === app.id) loadDiff(app);
      });
    });
  }

  function appCard(app) {
    const isExpanded = expandedId === app.id;
    return (
      '<div class="card app-row' + (isExpanded ? ' expanded' : '') + '" data-app="' + e(app.id) + '">' +
      '  <div class="row">' +
      '    <div class="app-main" style="min-width:0;cursor:pointer" title="Click to ' + (isExpanded ? 'collapse' : 'see the original vs tailored diff') + '">' +
      '      <div class="recent-name">' + e(app.title || 'Untitled role') + '</div>' +
      '      <div class="recent-meta">' + e(app.company || 'Unknown company') + ' \u00B7 ' + e(app.date || '') + (isExpanded ? ' \u00B7 \u25B2' : ' \u00B7 \u25BC diff') + '</div>' +
      '    </div>' +
      '    <select class="status-select" title="Status">' +
      STATUSES.map((s) => '<option value="' + s + '"' + (app.status === s ? ' selected' : '') + '>' + s[0].toUpperCase() + s.slice(1) + '</option>').join('') +
      '    </select>' +
      '  </div>' +
      (isExpanded ? '<div class="diff-host" data-diff="' + e(app.id) + '"><div class="tiny muted mt-8">Loading diff\u2026</div></div>' : '') +
      '</div>'
    );
  }

  async function loadDiff(app) {
    const host = listHost.querySelector('[data-diff="' + app.id + '"]');
    if (!host) return;

    if (!app.sessionId) {
      host.innerHTML =
        '<div class="warn-banner mt-8">\u2139\uFE0F This application has no linked tailoring session, so there is no diff to show.</div>';
      return;
    }

    try {
      const resp = await ctx.sendMessage({ type: 'GET_DIFF', sessionId: app.sessionId }); // contract addition
      host.innerHTML = renderDiff(resp && resp.diff);
    } catch (err) {
      host.innerHTML =
        '<div class="warn-banner mt-8">\u26A0\uFE0F Could not load the diff: ' + e(err.message) + '</div>';
    }
  }

  function renderDiff(diff) {
    const lines = Array.isArray(diff) ? diff : [];
    if (!lines.length) {
      return '<div class="warn-banner mt-8">This session has no diff available (both versions may be identical).</div>';
    }
    const rows = lines.map((item) => {
      const kind = item.kind || 'same';
      const left =
        item.original != null ? item.original :
        item.oldText != null ? item.oldText :
        kind === 'added' ? '' :
        (item.text != null ? item.text : '');
      const right =
        item.tailored != null ? item.tailored :
        item.newText != null ? item.newText :
        (item.text != null ? item.text : '');
      return {
        kind,
        left: String(left),
        right: String(right != null ? right : ''),
      };
    });
    return (
      '<div class="diff-grid">' +
      '<div class="diff-col"><div class="diff-col-head">Original</div>' +
      rows.map((r) =>
        '<div class="diff-line ' + (r.kind === 'changed' ? 'diff-line-changed' : r.kind === 'added' ? 'diff-empty' : '') + '">' +
        (r.left ? e(r.left) : '\u2014') + '</div>'
      ).join('') +
      '</div>' +
      '<div class="diff-col"><div class="diff-col-head">Tailored</div>' +
      rows.map((r) =>
        '<div class="diff-line ' + (r.kind === 'changed' ? 'diff-line-changed' : r.kind === 'added' ? 'diff-line-added' : '') + '">' +
        (r.right ? e(r.right) : '\u2014') + '</div>'
      ).join('') +
      '</div>' +
      '</div>'
    );
  }

  renderFilters();
  renderList();
}
