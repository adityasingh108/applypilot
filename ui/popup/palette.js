/* ============================================================================
   ApplyPilot — ui/popup/palette.js (v3 §UI-6)
   Command palette: Ctrl+Shift+K keydown listener at panel level + OPEN_PALETTE
   broadcast listener (wired by popup.js). Overlay with a centered input,
   fuzzy filter (subsequence match + score) over real actions that reuse the
   existing tab functions. Actions are disabled with a tooltip when their
   preconditions are missing (no job detected, no form, no profile…).

   Messages used (v3 contract):
     RECORD_TOGGLE {on}                  -> {ok}
     GENERATE_AND_INJECT {format}        -> {ok, filename, injectedInto, totalInputs}
     HIGHLIGHT {sessionId | null}        -> {ok}
     (plus every v1/v2 message reused by the underlying tab actions)
   ============================================================================ */

let pCtx = null;    // shared ctx from popup.js
let pTabs = [];     // TABS array from popup.js (id + label)
let recording = false; // teach-mode recorder state (toggled via RECORD_TOGGLE)
let highlightOn = false; // "Highlight on page" toggle state
let active = false;  // palette overlay currently open

export function initPalette(ctx, tabs) {
  pCtx = ctx;
  pTabs = Array.isArray(tabs) ? tabs : [];
  document.addEventListener('keydown', (ev) => {
    if (ev.ctrlKey && ev.shiftKey && (ev.key === 'K' || ev.key === 'k')) {
      ev.preventDefault();
      if (active) closePalette();
      else openPalette();
    }
  });
}

export function isRecording() {
  return recording;
}

export function isHighlightOn() {
  return highlightOn;
}

/* ------------------------------------------------------------------ */
/* Action list                                                         */
/* ------------------------------------------------------------------ */

function actions() {
  const ctx = pCtx;
  const tc = ctx.activeTab || {};
  const job = tc.job || null;
  const jd = (job && job.jd) || null;
  const hasJob = !!(jd && (jd.title || jd.text));
  const hasForm = !!(tc.form && Number(tc.form.fieldCount) > 0);
  const hasProfile = !!ctx.state.profile;

  const acts = [
    {
      id: 'analyze',
      label: 'Analyze page',
      hint: 'Detect the job on the current tab',
      enabled: () => true,
      run: () =>
        ctx.setBusy(null, (async () => {
          try {
            await ctx.sendMessage({ type: 'ANALYZE_PAGE_REQ' });
            await ctx.refreshTabContext();
            if (!ctx.activeTab || !ctx.activeTab.job) {
              ctx.toast('No job posting detected on this tab.', 'info', 5000);
            } else {
              ctx.toast('Job detected — see the Dashboard context card.', 'success');
            }
          } catch (err) {
            ctx.toast('Analyze failed: ' + err.message, 'error');
          }
        })()),
    },
    {
      id: 'harvest',
      label: 'Harvest all open tabs',
      hint: 'Scan every open tab for job postings and rank them',
      enabled: () => true,
      run: () => {
        ctx.prefill = { tab: 'jobs', action: 'harvest' };
        ctx.navigate('jobs');
      },
    },
    {
      id: 'tailor-job',
      label: 'Tailor to this job',
      hint: hasJob ? 'Prefill the Tailor tab from the detected job' : 'Needs a job detected on this tab',
      enabled: () => hasJob && hasProfile,
      reason: !hasProfile ? 'No profile loaded — import your resume first' : 'No job detected on this tab',
      run: () => {
        ctx.prefill = {
          tab: 'tailor',
          jdText: jd.text || '',
          title: jd.title || '',
          company: jd.company || '',
          url: jd.url || job.sourceUrl || tc.url || '',
        };
        ctx.navigate('tailor');
      },
    },
    {
      id: 'autofill',
      label: 'Auto-fill this form',
      hint: hasForm ? 'Fill the detected application form (never submits)' : 'Needs an application form on this tab',
      enabled: () => hasForm && hasProfile,
      reason: !hasProfile ? 'No profile loaded — import your resume first' : 'No application form detected on this tab',
      run: () =>
        ctx.setBusy(null, (async () => {
          try {
            const message = tc.sessionId
              ? { type: 'AUTOFILL_START', sessionId: tc.sessionId }
              : { type: 'AUTOFILL_START' };
            const resp = await ctx.sendMessage(message);
            if (resp && resp.ok === false) {
              ctx.toast(resp.message || 'Auto-fill could not start on this page.', 'error');
              return;
            }
            ctx.toast('Auto-fill running — it never submits for you.', 'info', 5000);
          } catch (err) {
            ctx.toast('Auto-fill failed: ' + err.message, 'error');
          }
        })()),
    },
    {
      id: 'attach',
      label: 'Attach resume',
      hint: hasForm ? 'Generate a .docx and inject it into the file input' : 'Needs an application form on this tab',
      enabled: () => hasForm && hasProfile,
      reason: !hasProfile ? 'No profile loaded — import your resume first' : 'No application form detected on this tab',
      run: () =>
        ctx.setBusy(null, (async () => {
          try {
            const resp = await ctx.sendMessage({ type: 'GENERATE_AND_INJECT', format: 'docx' });
            ctx.toast(
              'Attached ' + (resp.filename || 'resume') + ' to ' + (resp.injectedInto || 'the upload field') +
              (resp.totalInputs ? ' (' + resp.totalInputs + ' input' + (resp.totalInputs === 1 ? '' : 's') + ' found)' : ''),
              'success',
              6000
            );
          } catch (err) {
            ctx.toast('Attach failed: ' + err.message, 'error', 6000);
          }
        })()),
    },
    {
      id: 'score',
      label: 'Score my resume',
      hint: 'Run the ATS check',
      enabled: () => hasProfile,
      reason: 'No profile loaded — import your resume first',
      run: () => {
        ctx.prefill = { tab: 'ats', action: 'score' };
        ctx.navigate('ats');
      },
    },
    {
      id: 'track',
      label: 'Save to tracker',
      hint: hasJob ? 'Track the detected job as an application' : 'Needs a job detected on this tab',
      enabled: () => hasJob,
      reason: 'No job detected on this tab',
      run: () =>
        ctx.setBusy(null, (async () => {
          const app = {
            company: jd.company || 'Unknown company',
            title: jd.title || 'Untitled role',
            url: jd.url || job.sourceUrl || tc.url || '',
            date: new Date().toISOString().slice(0, 10),
            status: 'saved',
          };
          const { saveApplicationWithDupCheck } = await import('./tracker-tab.js');
          const res = await saveApplicationWithDupCheck(ctx, app);
          await ctx.refresh();
          if (res.saved) {
            ctx.toast('Saved to your tracker (status: saved).', 'success');
            ctx.navigate('tracker');
          }
        })()).catch(() => { /* helper already toasted */ }),
    },
    {
      id: 'prep',
      label: 'Generate prep pack',
      hint: tc.sessionId ? 'From the tailoring session on this tab' : 'STAR stories + likely questions + recruiter DM',
      enabled: () => hasProfile,
      reason: 'No profile loaded — import your resume first',
      run: () => {
        ctx.prefill = { tab: 'prep' };
        if (tc.sessionId) ctx.prefill.sessionId = tc.sessionId;
        ctx.navigate('prep');
      },
    },
    {
      id: 'highlight',
      label: highlightOn ? 'Clear page highlights' : 'Highlight on page',
      hint: highlightOn ? 'Remove matched/missing JD highlights' : 'Mark JD phrases you match (green) or miss (red)',
      enabled: () => hasJob && !!tc.sessionId,
      reason: 'Tailor to this job first — highlighting needs a tailoring session on this tab',
      run: () =>
        ctx.setBusy(null, (async () => {
          try {
            await ctx.sendMessage({
              type: 'HIGHLIGHT',
              sessionId: highlightOn ? null : tc.sessionId,
            });
            highlightOn = !highlightOn;
            ctx.toast(highlightOn ? 'JD highlights on — green = matched, red = missing.' : 'Highlights cleared.', 'success');
          } catch (err) {
            ctx.toast('Highlight failed: ' + err.message, 'error');
          }
        })()),
    },
    {
      id: 'record',
      label: recording ? 'Stop teach recording' : 'Record teach mode',
      hint: recording ? 'Stop capturing form steps as a replayable recipe' : 'Capture your form steps once, replay them later',
      enabled: () => true,
      run: () =>
        ctx.setBusy(null, (async () => {
          try {
            await ctx.sendMessage({ type: 'RECORD_TOGGLE', on: !recording });
            recording = !recording;
            ctx.toast(recording ? 'Teach recording on — fill the form as usual.' : 'Teach recording stopped.', 'success');
          } catch (err) {
            ctx.toast('Record toggle failed: ' + err.message, 'error');
          }
        })()),
    },
  ];

  pTabs.forEach((tab) => {
    acts.push({
      id: 'goto-' + tab.id,
      label: 'Go to ' + tab.label,
      hint: 'Open the ' + tab.label + ' tab',
      enabled: () => true,
      run: () => ctx.navigate(tab.id),
    });
  });

  return acts;
}

/* ------------------------------------------------------------------ */
/* Fuzzy filter                                                        */
/* ------------------------------------------------------------------ */

/** Subsequence match + score. Higher = better. -1 = no match.
 *  Bonuses: word-start matches, consecutive letters, exact prefix. */
function fuzzyScore(query, text) {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (!q) return 1;
  if (t === q) return 1000;
  if (t.startsWith(q)) return 500 - t.length;
  let qi = 0;
  let score = 0;
  let streak = 0;
  let prevIdx = -2;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      streak = prevIdx === ti - 1 ? streak + 1 : 1;
      score += 10 + streak * 2;
      if (ti === 0 || /[\s\-/]/.test(t[ti - 1])) score += 8; // word-start
      prevIdx = ti;
      qi++;
    }
  }
  return qi === q.length ? score : -1;
}

/* ------------------------------------------------------------------ */
/* Overlay                                                             */
/* ------------------------------------------------------------------ */

export function openPalette() {
  if (!pCtx || active) return;
  active = true;

  const backdrop = document.createElement('div');
  backdrop.className = 'palette-backdrop';
  backdrop.innerHTML =
    '<div class="palette" role="dialog" aria-modal="true" aria-label="Command palette">' +
    '  <input type="text" class="palette-input" placeholder="Type a command\u2026 (arrow keys + Enter, Esc to close)" autocomplete="off" spellcheck="false">' +
    '  <div class="palette-list" role="listbox"></div>' +
    '  <div class="palette-foot">Ctrl+Shift+K</div>' +
    '</div>';

  document.body.appendChild(backdrop);
  const input = backdrop.querySelector('.palette-input');
  const list = backdrop.querySelector('.palette-list');
  const e = pCtx.escapeHtml;

  let selected = 0;
  let current = actions();

  function renderList() {
    current.forEach((a, i) => {
      const item = document.createElement('div');
      item.className =
        'palette-item' + (i === selected ? ' sel' : '') + (a.enabled() ? '' : ' disabled');
      item.setAttribute('role', 'option');
      item.innerHTML =
        '<span class="palette-item-label">' + e(a.label) + '</span>' +
        '<span class="palette-item-hint">' + e(a.enabled() ? a.hint || '' : a.reason || a.hint || '') + '</span>';
      item.addEventListener('mousemove', () => {
        if (selected !== i) {
          selected = i;
          list.querySelectorAll('.palette-item').forEach((el, j) => el.classList.toggle('sel', j === i));
        }
      });
      item.addEventListener('click', () => run(a));
      list.appendChild(item);
    });
  }

  function filter() {
    const q = input.value.trim();
    let items = actions();
    if (q) {
      items = items
        .map((a) => ({ a, s: Math.max(fuzzyScore(q, a.label), fuzzyScore(q, a.hint || '')) }))
        .filter((x) => x.s >= 0)
        .sort((x, y) => y.s - x.s)
        .map((x) => x.a);
    }
    current = items;
    selected = 0;
    list.innerHTML = '';
    if (!items.length) {
      list.innerHTML = '<div class="palette-empty">No matching commands</div>';
      return;
    }
    renderList();
  }

  function run(a) {
    closePalette();
    try {
      a.run();
    } catch (err) {
      pCtx.toast('Command failed: ' + (err && err.message ? err.message : String(err)), 'error');
    }
  }

  input.addEventListener('input', filter);
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      if (!current.length) return;
      selected = (selected + 1) % current.length;
      updateSel();
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (!current.length) return;
      selected = (selected - 1 + current.length) % current.length;
      updateSel();
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      if (current[selected]) run(current[selected]);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      closePalette();
    }
  });

  function updateSel() {
    list.querySelectorAll('.palette-item').forEach((el, i) => el.classList.toggle('sel', i === selected));
    const sel = list.querySelector('.palette-item.sel');
    if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: 'nearest' });
  }

  backdrop.addEventListener('mousedown', (ev) => {
    if (ev.target === backdrop) closePalette();
  });

  filter();
  input.focus();
}

export function closePalette() {
  const el = document.querySelector('.palette-backdrop');
  if (el) el.remove();
  active = false;
}
