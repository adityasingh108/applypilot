/* ============================================================================
   ApplyPilot — ui/popup/tracker-tab.js
   Applications list with status dropdown (UPDATE_APPLICATION), status filter
   chips, and an expandable side-by-side original vs tailored diff fetched
   via the contract-addition message GET_DIFF.

   v3:
   - saveApplicationWithDupCheck(ctx, app) [exported, also used by the Tailor
     tab and the command palette]: SAVE_APPLICATION may respond
     {ok, duplicate:{matchType, match:{company,title,date,url}}} — the UI asks
     "Already tracked/applied via {matchType} match — save anyway?" and
     re-sends with force:true.
   - Per-entry expand editor: contacts (name/role/LinkedIn/notes), interview
     rounds (date/round/notes/outcome), follow-up date, deadline date and free
     notes — all saved as an UPDATE_APPLICATION patch.
   - Upcoming reminders strip: entries with a future followUpAt/deadlineAt,
     sorted by the nearest date.
   ============================================================================ */

const STATUSES = ['applied', 'interview', 'offer', 'rejected', 'saved'];
const ROUND_OUTCOMES = ['', 'pending', 'passed', 'failed', 'next round'];

/**
 * Shared SAVE_APPLICATION flow with duplicate confirmation (v3).
 * The SW may respond {ok, duplicate:{matchType, match}} instead of {ok:true};
 * after the user confirms, the message is re-sent with force:true.
 * Returns {saved:boolean, duplicate:object|null}.
 */
export async function saveApplicationWithDupCheck(ctx, app) {
  try {
    const resp = await ctx.sendMessage({ type: 'SAVE_APPLICATION', app });
    if (resp && resp.duplicate && resp.duplicate.matchType) {
      const dup = resp.duplicate;
      const match = dup.match || {};
      const matchLine = [match.company, match.title].filter(Boolean).map(ctx.escapeHtml).join(' \u00B7 ');
      const go = await ctx.confirmDialog({
        title: 'Already ' + (dup.matchType === 'company-title' ? 'tracked' : 'applied') + '?',
        messageHTML:
          '<p>ApplyPilot found a <b>' + ctx.escapeHtml(dup.matchType) + '</b> match in your tracker:</p>' +
          (matchLine ? '<p style="margin-top:6px"><b>' + matchLine + '</b></p>' : '') +
          (match.date ? '<p class="tiny muted">saved ' + ctx.escapeHtml(match.date) + '</p>' : '') +
          (match.url ? '<p class="tiny muted" style="overflow-wrap:anywhere">' + ctx.escapeHtml(match.url) + '</p>' : '') +
          '<p style="margin-top:8px">Save this one anyway?</p>',
        confirmLabel: 'Save anyway',
        danger: true,
      });
      if (!go) return { saved: false, duplicate: dup };
      const resp2 = await ctx.sendMessage({ type: 'SAVE_APPLICATION', app, force: true });
      if (resp2 && resp2.ok === false) throw new Error(resp2.error || 'save failed');
      return { saved: true, duplicate: dup };
    }
    if (resp && resp.ok === false) throw new Error(resp.error || 'save failed');
    return { saved: true, duplicate: null };
  } catch (err) {
    ctx.toast('Could not save to tracker: ' + err.message, 'error');
    return { saved: false, duplicate: null };
  }
}

export function renderTrackerTab(container, ctx) {
  const e = ctx.escapeHtml;

  /* Consume a filter prefill coming from a Dashboard pipeline chip. */
  const pre = ctx.prefill && ctx.prefill.tab === 'tracker' ? ctx.prefill : null;
  if (pre) ctx.prefill = null;
  let filter = pre && STATUSES.includes(pre.status) ? pre.status : 'all';
  let expandedId = null;
  /* Working copies for the expand editors, keyed by application id, so a
     status re-render never wipes what the user typed (v3 editor). */
  const editDrafts = new Map();

  container.innerHTML =
    '<h1>Tracker</h1>' +
    '<p class="subtitle">Every tailored application, with its status and original\u2013tailored diff.</p>' +
    '<div id="tracker-reminders"></div>' +
    '<div class="filter-chips mt-8" id="tracker-filters"></div>' +
    '<div id="tracker-list" class="stack mt-8"></div>';

  const remindersHost = container.querySelector('#tracker-reminders');
  const filtersHost = container.querySelector('#tracker-filters');
  const listHost = container.querySelector('#tracker-list');

  function apps() {
    return (ctx.state.applications || [])
      .slice()
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  }

  /* ---------------- reminders strip (v3) ---------------- */

  function renderReminders() {
    const all = ctx.state.applications || [];
    const today = new Date().toISOString().slice(0, 10);
    const items = [];
    all.forEach((a) => {
      if (a.followUpAt && a.followUpAt >= today) {
        items.push({ app: a, at: a.followUpAt, kind: 'follow-up' });
      }
      if (a.deadlineAt && a.deadlineAt >= today) {
        items.push({ app: a, at: a.deadlineAt, kind: 'deadline' });
      }
    });
    items.sort((x, y) => x.at.localeCompare(y.at));

    if (!items.length) {
      remindersHost.innerHTML = '';
      return;
    }

    remindersHost.innerHTML =
      '<div class="card reminder-card">' +
      '  <div class="card-head"><h2 class="card-title">Upcoming</h2>' +
      '    <span class="tiny muted">' + items.length + ' reminder' + (items.length === 1 ? '' : 's') + '</span></div>' +
      '  <div class="chips">' +
      items
        .slice(0, 8)
        .map(
          (it) =>
            '<button class="chip reminder-chip reminder-' + it.kind + '" data-remind="' + e(it.app.id) + '" ' +
            'title="' + e(it.app.title || '') + ' \u2014 ' + it.kind + ' ' + e(it.at) + '">' +
            e((it.app.company || 'Unknown') + ' \u00B7 ' + it.kind + ' ' + fmtDate(it.at)) + '</button>'
        )
        .join('') +
      (items.length > 8 ? '<span class="tiny muted">+' + (items.length - 8) + ' more</span>' : '') +
      '  </div>' +
      '</div>';

    remindersHost.querySelectorAll('[data-remind]').forEach((btn) => {
      btn.addEventListener('click', () => {
        expandedId = btn.dataset.remind;
        filter = 'all';
        renderFilters();
        renderList();
        const card = listHost.querySelector('[data-app="' + cssEscape(expandedId) + '"]');
        if (card && card.scrollIntoView) card.scrollIntoView({ block: 'nearest' });
      });
    });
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
      const card = listHost.querySelector('[data-app="' + cssEscape(app.id) + '"]');
      card.querySelector('.status-select').addEventListener('change', async (ev) => {
        const status = ev.target.value;
        try {
          await ctx.sendMessage({ type: 'UPDATE_APPLICATION', id: app.id, patch: { status } });
          await ctx.refresh();
          ctx.toast('Status updated: ' + app.title + ' \u2192 ' + status, 'success');
          renderReminders();
          renderFilters();
          renderList();
        } catch (err) {
          ctx.toast('Could not update status: ' + err.message, 'error');
        }
      });
      card.querySelector('.app-main').addEventListener('click', () => {
        expandedId = expandedId === app.id ? null : app.id;
        renderList();
      });
      // Whenever a card renders expanded (fresh click OR a re-render after a
      // status/detail save), mount its diff + editor.
      if (expandedId === app.id) loadDiff(app);
    });
  }

  function appCard(app) {
    const isExpanded = expandedId === app.id;
    return (
      '<div class="card app-row' + (isExpanded ? ' expanded' : '') + '" data-app="' + e(app.id) + '">' +
      '  <div class="row">' +
      '    <div class="app-main" style="min-width:0;cursor:pointer" title="Click to ' + (isExpanded ? 'collapse' : 'see the diff, contacts, rounds and reminders') + '">' +
      '      <div class="recent-name">' + e(app.title || 'Untitled role') + '</div>' +
      '      <div class="recent-meta">' + e(app.company || 'Unknown company') + ' \u00B7 ' + e(app.date || '') +
      (isExpanded ? ' \u00B7 \u25B2' : ' \u00B7 \u25BC details') + '</div>' +
      '    </div>' +
      '    <select class="status-select" title="Status">' +
      STATUSES.map((s) => '<option value="' + s + '"' + (app.status === s ? ' selected' : '') + '>' + s[0].toUpperCase() + s.slice(1) + '</option>').join('') +
      '    </select>' +
      '  </div>' +
      (isExpanded ? '<div class="diff-host" data-diff="' + e(app.id) + '"><div class="tiny muted mt-8">Loading diff\u2026</div></div>' : '') +
      '</div>'
    );
  }

  /* ---------------- v3 expand editor ---------------- */

  function editDraft(app) {
    if (!editDrafts.has(app.id)) {
      editDrafts.set(app.id, {
        contacts: (app.contacts || []).map((c) => ({ ...c })),
        interviewRounds: (app.interviewRounds || []).map((r) => ({ ...r })),
        followUpAt: app.followUpAt || '',
        deadlineAt: app.deadlineAt || '',
        notes: app.notes || '',
      });
    }
    return editDrafts.get(app.id);
  }

  function wireEditor(app) {
    const host = listHost.querySelector('[data-app="' + cssEscape(app.id) + '"]');
    if (!host) return;
    const d = editDraft(app);

    /* generic binding: inputs carry data-epath like "followUpAt" or
       "contacts.0.name" / "interviewRounds.2.outcome" */
    host.querySelectorAll('[data-epath]').forEach((input) => {
      input.addEventListener('input', () => {
        const path = input.dataset.epath.split('.');
        let node = d;
        // middle segments: array indexes are numeric ("contacts.0.name"),
        // object keys are strings ("contacts") — index only pure digits.
        for (let i = 0; i < path.length - 1; i++) {
          node = node[/^\d+$/.test(path[i]) ? Number(path[i]) : path[i]];
        }
        node[path[path.length - 1]] = input.value;
      });
    });

    host.querySelectorAll('[data-add-contact]').forEach((btn) => {
      btn.addEventListener('click', () => {
        d.contacts.push({ id: ctx.uid('ct'), name: '', role: '', linkedin: '', notes: '' });
        renderEditorOnly(app);
      });
    });
    host.querySelectorAll('[data-del-contact]').forEach((btn) => {
      btn.addEventListener('click', () => {
        d.contacts.splice(Number(btn.dataset.delContact), 1);
        renderEditorOnly(app);
      });
    });
    host.querySelectorAll('[data-add-round]').forEach((btn) => {
      btn.addEventListener('click', () => {
        d.interviewRounds.push({ id: ctx.uid('rd'), date: '', round: '', notes: '', outcome: '' });
        renderEditorOnly(app);
      });
    });
    host.querySelectorAll('[data-del-round]').forEach((btn) => {
      btn.addEventListener('click', () => {
        d.interviewRounds.splice(Number(btn.dataset.delRound), 1);
        renderEditorOnly(app);
      });
    });

    const saveBtn = host.querySelector('[data-save-entry]');
    if (saveBtn) {
      saveBtn.addEventListener('click', (ev) => {
        ctx.setBusy(ev.currentTarget, (async () => {
          try {
            await ctx.sendMessage({
              type: 'UPDATE_APPLICATION',
              id: app.id,
              patch: {
                contacts: d.contacts.filter((c) => (c.name || '').trim()),
                interviewRounds: d.interviewRounds.filter((r) => (r.round || r.date || '').trim()),
                followUpAt: d.followUpAt || null,
                deadlineAt: d.deadlineAt || null,
                notes: d.notes,
              },
            });
            await ctx.refresh();
            editDrafts.delete(app.id);
            ctx.toast('Details saved.', 'success');
            renderReminders();
            renderList();
          } catch (err) {
            ctx.toast('Could not save details: ' + err.message, 'error');
          }
        })());
      });
    }
  }

  /** Re-render just the editor portion of an expanded entry (keeps diff DOM). */
  function renderEditorOnly(app) {
    const host = listHost.querySelector('[data-app="' + cssEscape(app.id) + '"] .diff-host');
    if (!host) return;
    const diffPart = host.querySelector('.tracker-diff');
    const editor = editorHtml(app);
    host.innerHTML = editor + (diffPart ? diffPart.outerHTML : '');
    wireEditor(app);
  }

  function editorHtml(app) {
    const d = editDraft(app);

    const contacts = d.contacts
      .map(
        (c, i) =>
          '<div class="edit-card" style="margin-bottom:8px">' +
          '  <div class="row"><span class="badge badge-blue">Contact ' + (i + 1) + '</span>' +
          '  <button class="btn btn-ghost btn-sm" data-del-contact="' + i + '">Remove</button></div>' +
          '  <div class="grid-2 mt-4">' +
          miniField('Name', 'contacts.' + i + '.name', c.name, 'Priya Sharma') +
          miniField('Role', 'contacts.' + i + '.role', c.role, 'Recruiter / Hiring manager') +
          '  </div>' +
          miniField('LinkedIn URL', 'contacts.' + i + '.linkedin', c.linkedin, 'https://linkedin.com/in/\u2026') +
          miniField('Notes', 'contacts.' + i + '.notes', c.notes, 'How you met, last chat\u2026') +
          '</div>'
      )
      .join('');

    const rounds = d.interviewRounds
      .map(
        (r, i) =>
          '<div class="edit-card" style="margin-bottom:8px">' +
          '  <div class="row"><span class="badge badge-violet">Round ' + (i + 1) + '</span>' +
          '  <button class="btn btn-ghost btn-sm" data-del-round="' + i + '">Remove</button></div>' +
          '  <div class="grid-2 mt-4">' +
          dateField('Date', 'interviewRounds.' + i + '.date', r.date) +
          miniField('Round', 'interviewRounds.' + i + '.round', r.round, 'Phone screen / Onsite') +
          '  </div>' +
          '  <div class="grid-2">' +
          '<div class="field"><label class="field-label">Outcome</label>' +
          '<select data-epath="interviewRounds.' + i + '.outcome">' +
          ROUND_OUTCOMES.map((o) => '<option value="' + e(o) + '"' + (r.outcome === o ? ' selected' : '') + '>' + (o || '\u2014') + '</option>').join('') +
          '</select></div>' +
          miniField('Notes', 'interviewRounds.' + i + '.notes', r.notes, 'Who you spoke with, what clicked\u2026') +
          '  </div>' +
          '</div>'
      )
      .join('');

    return (
      '<div class="tracker-editor">' +
      '  <div class="tracker-edit-head">Contacts</div>' +
      (contacts || '<div class="tiny muted">No contacts yet \u2014 add the recruiter or hiring manager.</div>') +
      '  <button class="btn btn-outline btn-sm mt-4" data-add-contact>+ Add contact</button>' +
      '  <div class="tracker-edit-head">Interview rounds</div>' +
      (rounds || '<div class="tiny muted">No rounds logged yet.</div>') +
      '  <button class="btn btn-outline btn-sm mt-4" data-add-round>+ Add round</button>' +
      '  <div class="tracker-edit-head">Reminders</div>' +
      '  <div class="grid-2">' +
      dateField('Follow-up date', 'followUpAt', d.followUpAt) +
      dateField('Deadline date', 'deadlineAt', d.deadlineAt) +
      '  </div>' +
      '  <div class="field"><label class="field-label">Notes</label>' +
      '  <textarea rows="3" data-epath="notes" placeholder="Anything worth remembering about this application\u2026">' + e(d.notes) + '</textarea></div>' +
      '  <button class="btn btn-primary btn-sm" data-save-entry>Save details</button>' +
      '</div>'
    );
  }

  function miniField(label, path, value, placeholder) {
    return (
      '<div class="field"><label class="field-label">' + e(label) + '</label>' +
      '<input type="text" data-epath="' + e(path) + '" value="' + e(value || '') + '" placeholder="' + e(placeholder || '') + '"></div>'
    );
  }

  function dateField(label, path, value) {
    return (
      '<div class="field"><label class="field-label">' + e(label) + '</label>' +
      '<input type="date" data-epath="' + e(path) + '" value="' + e(value || '') + '"></div>'
    );
  }

  async function loadDiff(app) {
    const host = listHost.querySelector('[data-diff="' + cssEscape(app.id) + '"]');
    if (!host) return;

    /* Diff + editor in the expanded card; the editor goes first so inputs
       stay visible without scrolling past a long diff. */
    const editor = editorHtml(app);
    let diffHtml;
    if (!app.sessionId) {
      diffHtml =
        '<div class="warn-banner mt-8">\u2139\uFE0F This application has no linked tailoring session, so there is no diff to show.</div>';
    } else {
      try {
        const resp = await ctx.sendMessage({ type: 'GET_DIFF', sessionId: app.sessionId }); // contract addition
        diffHtml = renderDiff(resp && resp.diff);
      } catch (err) {
        diffHtml =
          '<div class="warn-banner mt-8">\u26A0\uFE0F Could not load the diff: ' + e(err.message) + '</div>';
      }
    }
    host.innerHTML = editor + '<div class="tracker-diff">' + diffHtml + '</div>';
    wireEditor(app);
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

  function fmtDate(iso) {
    if (!iso) return '';
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return String(iso);
    return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function cssEscape(value) {
    return String(value == null ? '' : value).replace(/"/g, '\\"');
  }

  renderReminders();
  renderFilters();
  renderList();
}
