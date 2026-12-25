/* ============================================================================
   ApplyPilot — ui/popup/prep-tab.js (v3 §UI-3, 10th tab)
   Interview prep: pick a source (a recent tailoring session from GET_STATE or
   a history entry from GET_HISTORY), then GET_PREP_PACK {sessionId} or
   {historyId} renders STAR story cards (each grounded in a real bullet, with a
   source chip), likely technical + behavioral questions, a recruiter DM and a
   connection note (≤300 chars, editable with a live char counter). Every block
   has a copy-to-clipboard button.

   Messages used (v3 contract):
     GET_PREP_PACK {sessionId} | {historyId} -> prep pack
        {starStories:[{title,situation,task,action,result,sourceBulletId,expId}],
         technicalQuestions:[], behavioralQuestions:[],
         recruiterNote, connectionNote(<=300 chars), grounded:true}
   ============================================================================ */

const CONNECTION_NOTE_MAX = 300;

export function renderPrepTab(container, ctx) {
  const e = ctx.escapeHtml;

  let sessions = [];   // recent tailor sessions (newest first) from GET_STATE
  let history = [];    // job pages from GET_HISTORY
  let pack = null;     // prep pack result
  let loaded = false;
  let sourceError = '';

  /* Consume a prefill (Dashboard / palette "Generate prep pack"). */
  const pre = ctx.prefill && ctx.prefill.tab === 'prep' ? ctx.prefill : null;
  if (pre) ctx.prefill = null;
  const preSessionId = pre && pre.sessionId ? pre.sessionId : null;

  container.innerHTML =
    '<h1>Prep</h1>' +
    '<p class="subtitle">Turn any job you tailored for — or visited — into interview prep, grounded in your real resume.</p>' +
    '<div class="card">' +
    '  <div class="card-head"><h2 class="card-title">Prep for which job?</h2></div>' +
    '  <div id="prep-sources" class="mt-4"><div class="tiny muted">Loading your tailoring sessions and visited jobs\u2026</div></div>' +
    '</div>' +
    '<div id="prep-results" class="mt-12"></div>';

  const sourcesHost = container.querySelector('#prep-sources');
  const resultsHost = container.querySelector('#prep-results');

  /* ---------------- source picker ---------------- */

  function optionValue(src) {
    return src.kind === 'session' ? 'session:' + src.id : 'history:' + src.id;
  }

  async function loadSources() {
    /* Sessions: the SW exposes recent tailor sessions on GET_STATE
       (v3 — optional; an older SW simply yields no session sources). */
    try {
      const resp = await ctx.sendMessage({ type: 'GET_STATE' });
      const raw = resp && (resp.tailorSessions || resp.sessions);
      if (Array.isArray(raw)) {
        sessions = raw.slice();
      } else if (raw && typeof raw === 'object') {
        // map form {id: session} — sort by createdAt desc
        sessions = Object.keys(raw)
          .map((k) => raw[k])
          .filter((s) => s && s.id)
          .sort((a, b) => toTime(b.createdAt) - toTime(a.createdAt));
      }
    } catch (_) {
      sessions = [];
    }
    /* History job pages. */
    try {
      const resp = await ctx.sendMessage({ type: 'GET_HISTORY' });
      history = Array.isArray(resp && resp.jobs) ? resp.jobs : [];
    } catch (_) {
      history = [];
    }
    loaded = true;
    renderSources();
    /* Palette prefill: auto-generate from the session on this tab. */
    if (preSessionId && sessions.some((s) => s.id === preSessionId)) {
      const sel = sourcesHost.querySelector('#prep-source');
      if (sel) sel.value = 'session:' + preSessionId;
      generate(preSessionId, null);
    }
  }

  function renderSources() {
    if (!sessions.length && !history.length) {
      sourcesHost.innerHTML =
        '<div class="empty" style="padding:12px 6px">' +
        '  <div class="empty-title">Nothing to prep from yet</div>' +
        '  <div class="empty-sub">Tailor your resume to a job (Tailor tab) or just open job postings \u2014 both show up here as prep sources.</div>' +
        '  <button class="btn btn-primary btn-sm" id="prep-go-tailor">Tailor a job first</button>' +
        '</div>';
      const btn = sourcesHost.querySelector('#prep-go-tailor');
      if (btn) btn.addEventListener('click', () => ctx.navigate('tailor'));
      return;
    }

    let html = '<select id="prep-source" title="Prep source">';
    if (sessions.length) {
      html += '<optgroup label="Tailoring sessions">';
      sessions.forEach((s) => {
        const label = (s.jobTitle || s.title || 'Untitled role') + ' \u00B7 ' + (s.company || 'Unknown company');
        html += '<option value="session:' + e(s.id) + '">' + e(label) + '</option>';
      });
      html += '</optgroup>';
    }
    if (history.length) {
      html += '<optgroup label="Visited job pages">';
      history.slice(0, 50).forEach((j) => {
        const label = (j.title || 'Untitled role') + ' \u00B7 ' + (j.company || 'Unknown company');
        html += '<option value="history:' + e(j.id) + '">' + e(label) + '</option>';
      });
      html += '</optgroup>';
    }
    html += '</select>';
    html += '<button class="btn btn-primary btn-block mt-8" id="prep-generate">Generate prep pack</button>';
    html +=
      '<div class="hint">STAR stories come only from your real resume bullets \u2014 ApplyPilot never invents achievements.</div>';
    sourcesHost.innerHTML = html;

    sourcesHost.querySelector('#prep-generate').addEventListener('click', (ev) => {
      const value = sourcesHost.querySelector('#prep-source').value || '';
      const [kind, id] = value.split(':');
      generate(kind === 'session' ? id : null, kind === 'history' ? id : null);
    });
  }

  async function generate(sessionId, historyId) {
    const btn = sourcesHost.querySelector('#prep-generate');
    if (!sessionId && !historyId) {
      ctx.toast('Pick a job to prep for first.', 'error');
      return;
    }
    await ctx.setBusy(btn, (async () => {
      resultsHost.innerHTML = '<div class="loading-view">Building your prep pack\u2026</div>';
      try {
        const message = { type: 'GET_PREP_PACK' };
        if (sessionId) message.sessionId = sessionId;
        else message.historyId = historyId;
        const resp = await ctx.sendMessage(message);
        if (!resp || (!resp.starStories && !resp.technicalQuestions && !resp.behavioralQuestions)) {
          throw new Error('The prep engine returned nothing usable.');
        }
        pack = resp;
        renderPack();
        ctx.toast('Prep pack ready \u2014 copy anything you need.', 'success');
      } catch (err) {
        pack = null;
        sourceError = err.message;
        renderPack();
        ctx.toast('Prep pack failed: ' + err.message, 'error');
      }
    })());
  }

  /* ---------------- rendering ---------------- */

  /** Resolve "From: Backend Intern · bullet #2" for a STAR story. */
  function sourceChipLabel(story) {
    const profile = ctx.state.profile;
    if (!profile || !profile.experience || !(story.sourceBulletId || story.expId)) return '';
    const xp = story.expId
      ? profile.experience.find((x) => x.id === story.expId)
      : null;
    const bullets = xp ? xp.bullets || [] : [];
    const idx = story.sourceBulletId
      ? bullets.findIndex((b) => b.id === story.sourceBulletId)
      : -1;
    if (xp && idx >= 0) return e(xp.role || 'role') + ' \u00B7 bullet #' + (idx + 1);
    if (xp) return e(xp.role || 'role');
    return '';
  }

  function renderPack() {
    if (!pack) {
      resultsHost.innerHTML =
        '<div class="empty"><span class="empty-emoji">\uD83D\uDCD8</span>' +
        '<div class="empty-title">No prep pack yet</div>' +
        '<div class="empty-sub">' + e(sourceError || 'Pick a job above and press \u201CGenerate prep pack\u201D. You get STAR stories from your real bullets, likely technical and behavioral questions, and recruiter outreach drafts.') + '</div></div>';
      return;
    }

    const stories = Array.isArray(pack.starStories) ? pack.starStories : [];
    const tech = Array.isArray(pack.technicalQuestions) ? pack.technicalQuestions : [];
    const behav = Array.isArray(pack.behavioralQuestions) ? pack.behavioralQuestions : [];

    resultsHost.innerHTML =
      /* ---- STAR stories ---- */
      '<div class="section-title">STAR stories (' + stories.length + ')</div>' +
      '<div class="stack" id="prep-stories">' +
      (stories.length
        ? stories.map((s, i) => storyCard(s, i)).join('')
        : '<div class="card"><span class="tiny muted">No STAR stories could be grounded in your resume bullets.</span></div>') +
      '</div>' +

      /* ---- questions ---- */
      '<div class="section-title">Likely technical questions (' + tech.length + ')</div>' +
      '<div class="card" id="prep-tech">' +
      (tech.length
        ? '<ul class="prep-list">' + tech.map((q) => '<li>' + e(q) + '</li>').join('') + '</ul>'
        : '<span class="tiny muted">None generated for this job.</span>') +
      '<button class="btn btn-outline btn-sm mt-8" data-copy-block="tech">Copy all</button>' +
      '</div>' +

      '<div class="section-title">Likely behavioral questions (' + behav.length + ')</div>' +
      '<div class="card" id="prep-behav">' +
      (behav.length
        ? '<ul class="prep-list">' + behav.map((q) => '<li>' + e(q) + '</li>').join('') + '</ul>'
        : '<span class="tiny muted">None generated for this job.</span>') +
      '<button class="btn btn-outline btn-sm mt-8" data-copy-block="behav">Copy all</button>' +
      '</div>' +

      /* ---- outreach ---- */
      '<div class="section-title">Recruiter outreach</div>' +
      '<div class="card">' +
      '  <div class="row"><span class="badge badge-blue">Recruiter DM</span>' +
      '  <button class="btn btn-outline btn-sm" data-copy-block="dm">Copy</button></div>' +
      '  <div class="prep-note" id="prep-dm">' + e(pack.recruiterNote || '') + '</div>' +
      '</div>' +
      '<div class="card mt-8">' +
      '  <div class="row"><span class="badge badge-blue">Connection note</span>' +
      '  <span class="tiny muted" id="prep-note-count"></span>' +
      '  <button class="btn btn-outline btn-sm" data-copy-block="note">Copy</button></div>' +
      '  <textarea id="prep-note-input" rows="4" maxlength="' + CONNECTION_NOTE_MAX + '" placeholder="Short LinkedIn connection note\u2026"></textarea>' +
      '  <div class="hint">LinkedIn connection notes are capped at 300 characters \u2014 the counter keeps you under it.</div>' +
      '</div>';

    /* connection note: prefilled + editable + live counter */
    const noteInput = resultsHost.querySelector('#prep-note-input');
    const counter = resultsHost.querySelector('#prep-note-count');
    noteInput.value = String(pack.connectionNote || '');
    const updateCount = () => {
      counter.textContent = noteInput.value.length + '/' + CONNECTION_NOTE_MAX;
      counter.className = 'tiny';
      counter.style.color = noteInput.value.length >= CONNECTION_NOTE_MAX ? 'var(--red)' : '';
    };
    noteInput.addEventListener('input', updateCount);
    updateCount();

    /* per-story copy buttons */
    stories.forEach((s, i) => {
      const btn = resultsHost.querySelector('[data-copy-story="' + i + '"]');
      if (btn) btn.addEventListener('click', () => copyText(storyToText(s), btn));
    });

    /* block copy buttons */
    const blocks = {
      tech: () => tech.map((q, i) => (i + 1) + '. ' + q).join('\n'),
      behav: () => behav.map((q, i) => (i + 1) + '. ' + q).join('\n'),
      dm: () => String(pack.recruiterNote || ''),
      note: () => noteInput.value,
    };
    Object.keys(blocks).forEach((key) => {
      const btn = resultsHost.querySelector('[data-copy-block="' + key + '"]');
      if (btn) btn.addEventListener('click', () => copyText(blocks[key](), btn));
    });
  }

  function storyCard(s, i) {
    const chip = sourceChipLabel(s);
    const rows = [
      ['Situation', s.situation],
      ['Task', s.task],
      ['Action', s.action],
      ['Result', s.result],
    ];
    return (
      '<div class="card prep-story">' +
      '  <div class="row" style="align-items:flex-start">' +
      '    <div style="min-width:0">' +
      '      <div class="strong">' + e(s.title || 'Story ' + (i + 1)) + '</div>' +
      (chip ? '<span class="badge badge-violet mt-4">From: ' + chip + '</span>' : '') +
      '    </div>' +
      '    <button class="btn btn-outline btn-sm" data-copy-story="' + i + '">Copy</button>' +
      '  </div>' +
      rows
        .map(
          ([label, value]) =>
            '<div class="prep-star-row"><span class="prep-star-key">' + label + '</span>' +
            '<span class="prep-star-val">' + e(value || '\u2014') + '</span></div>'
        )
        .join('') +
      '</div>'
    );
  }

  function storyToText(s) {
    return (
      (s.title || 'STAR story') + '\n\n' +
      'Situation: ' + (s.situation || '') + '\n' +
      'Task: ' + (s.task || '') + '\n' +
      'Action: ' + (s.action || '') + '\n' +
      'Result: ' + (s.result || '')
    );
  }

  /* ---------------- clipboard ---------------- */

  async function copyText(text, btn) {
    const original = btn ? btn.textContent : '';
    if (btn) btn.textContent = 'Copied!';
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      if (btn) setTimeout(() => (btn.textContent = original || 'Copy'), 1200);
    } catch (err) {
      if (btn) btn.textContent = original || 'Copy';
      ctx.toast('Copy failed: ' + err.message, 'error');
    }
  }

  renderPack();
  loadSources();
}

function toTime(ts) {
  const t = Date.parse(ts);
  return Number.isFinite(t) ? t : 0;
}
