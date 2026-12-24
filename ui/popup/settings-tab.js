/* ============================================================================
   ApplyPilot — ui/popup/settings-tab.js
   AI endpoint form (tested via the contract-addition message AI_TEST),
   auto-fill toggle, default template, quota limit, double-confirmed data
   wipe and the About block (local heuristic engine by default).

   v2 §7: live LLM connection status line (rendered after AI_TEST) and a
   warning note under the API-key field (a default key ships with the build —
   the UI only ever shows/edits the stored value; no key is hardcoded here).
   ============================================================================ */

const DEFAULTS = {
  aiEndpoint: '',
  aiKey: '',
  aiModel: '',
  autoFillEnabled: true,
  defaultTemplate: 'clean',
  quotaLimit: 3,
};

const TEMPLATES = [
  { id: 'clean', name: 'Clean' },
  { id: 'compact', name: 'Compact' },
  { id: 'classic', name: 'Classic' },
];

/* Last AI_TEST result — module-level so it survives re-renders while the
 * side panel stays open. null = not tested yet. */
let aiTest = null; // {ok:true, label, model, ms} | {ok:false} | {testing:true}

/** Short human label for the configured provider, e.g. "NVIDIA NIM". */
function providerLabel(endpoint) {
  try {
    const host = new URL(endpoint).hostname;
    if (/nvidia\.com$/i.test(host)) return 'NVIDIA NIM';
    return host;
  } catch (_) {
    return '';
  }
}

export function renderSettingsTab(container, ctx) {
  const e = ctx.escapeHtml;
  const saved = { ...DEFAULTS, ...(ctx.state.settings || {}) };

  container.innerHTML =
    '<h1>Settings</h1>' +
    '<p class="subtitle">Configure ApplyPilot \u2014 everything is stored locally in your browser.</p>' +

    /* ---------- AI backend ---------- */
    '<div class="card">' +
    '  <div class="card-head"><h2 class="card-title">AI backend</h2><span class="badge badge-gray">optional</span></div>' +
    '  <div class="field"><label class="field-label">Endpoint (OpenAI-compatible)</label>' +
    '  <input type="url" id="set-endpoint" value="' + e(saved.aiEndpoint) + '" placeholder="https://api.openai.com/v1"></div>' +
    '  <div class="field"><label class="field-label">API key</label>' +
    '  <input type="password" id="set-key" value="' + e(saved.aiKey) + '" placeholder="sk-\u2026 (stored locally, never hardcoded)">' +
    '  <div class="field-warning">\u26A0\uFE0F A default key was embedded at build time \u2014 replace or rotate it here if you share this build.</div></div>' +
    '  <div class="field"><label class="field-label">Model</label>' +
    '  <input type="text" id="set-model" value="' + e(saved.aiModel) + '" placeholder="gpt-4o-mini"></div>' +
    '  <div class="row">' +
    '    <button class="btn btn-outline btn-sm" id="set-test">Test connection</button>' +
    '    <span id="set-test-status" class="tiny muted"></span>' +
    '  </div>' +
    '  <div class="ai-status-line" id="set-ai-status"></div>' +
    '  <div class="hint">Leave empty to use the built-in local heuristic engine. On any AI error ApplyPilot falls back to heuristics automatically.</div>' +
    '</div>' +

    /* ---------- Preferences ---------- */
    '<div class="card mt-8">' +
    '  <div class="card-head"><h2 class="card-title">Preferences</h2></div>' +
    '  <div class="toggle-row">' +
    '    <div><div class="strong">Auto-fill applications</div>' +
    '    <div class="tiny muted">Copilot fills forms page by page and always stops before the final submit.</div></div>' +
    '    <input type="checkbox" class="toggle" id="set-autofill"' + (saved.autoFillEnabled ? ' checked' : '') + '>' +
    '  </div>' +
    '  <div class="field mt-8"><label class="field-label">Default resume template</label>' +
    '    <div class="radio-row" id="set-template">' +
    TEMPLATES.map(
      (t) =>
        '<label class="radio-pill' + (saved.defaultTemplate === t.id ? ' active' : '') + '" data-tpl="' + t.id + '">' +
        '<input type="radio" name="tpl" value="' + t.id + '"' + (saved.defaultTemplate === t.id ? ' checked' : '') + '>' + t.name + '</label>'
    ).join('') +
    '    </div></div>' +
    '  <div class="field"><label class="field-label">Weekly free tailor limit</label>' +
    '  <input type="number" id="set-quota" min="0" max="99" value="' + e(String(saved.quotaLimit)) + '"></div>' +
    '</div>' +

    /* ---------- Save ---------- */
    '<button class="btn btn-primary btn-block" id="set-save">Save settings</button>' +

    /* ---------- Danger zone ---------- */
    '<div class="section-title" style="color:var(--red)">Danger zone</div>' +
    '<div class="card">' +
    '  <div class="row">' +
    '    <div><div class="strong">Clear all data</div>' +
    '    <div class="tiny muted">Profile, sessions, applications and settings.</div></div>' +
    '    <button class="btn btn-danger btn-sm" id="set-clear">Clear\u2026</button>' +
    '  </div>' +
    '</div>' +

    /* ---------- About ---------- */
    '<div class="section-title">About</div>' +
    '<div class="about-block">' +
    '  <b>ApplyPilot v2.0</b> \u2014 your AI job-application copilot.<br><br>' +
    '  Tailoring and scoring run on the AI backend configured above (NVIDIA NIM by default) and ' +
    '  automatically fall back to the built-in <b>local heuristic engine</b> whenever the AI is unreachable ' +
    '  \u2014 so tailoring always keeps working, even offline. The endpoint above is the only network feature; ' +
    '  your history and profile stay in this browser otherwise.<br><br>' +
    '  Auto-apply always stops before the final submit \u2014 you stay in control. The job feed is demo data; ' +
    '  the free-plan quota and \u201CUpgrade\u201D flow are UI demos with no payments wired up.' +
    '</div>';

  /* ---------- wiring ---------- */

  container.querySelectorAll('#set-template [data-tpl]').forEach((pill) => {
    pill.addEventListener('click', () => {
      container.querySelectorAll('#set-template [data-tpl]').forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
      pill.querySelector('input').checked = true;
    });
  });

  /* Persistent connection status line (v2 §7). */
  function renderAiStatus() {
    const line = container.querySelector('#set-ai-status');
    if (!line) return;
    if (!aiTest) {
      line.innerHTML = '<span class="ai-status-neutral">not tested yet</span>';
      return;
    }
    if (aiTest.testing) {
      line.innerHTML = '<span class="ai-status-neutral">testing\u2026</span>';
      return;
    }
    if (aiTest.ok) {
      const bits = [aiTest.label, aiTest.model, 'connected' + (aiTest.ms != null ? ' (' + aiTest.ms + ' ms)' : '')];
      line.innerHTML = '<span class="ai-status-ok">\u25CF ' + e(bits.filter(Boolean).join(' \u00B7 ')) + '</span>';
      return;
    }
    line.innerHTML = '<span class="ai-status-err">\u25CF unreachable \u2014 falling back to local engine</span>';
  }
  renderAiStatus();

  function collect() {
    const endpoint = container.querySelector('#set-endpoint').value.trim();
    return {
      aiEndpoint: endpoint,
      aiKey: container.querySelector('#set-key').value.trim(),
      aiModel: container.querySelector('#set-model').value.trim(),
      autoFillEnabled: container.querySelector('#set-autofill').checked,
      defaultTemplate:
        (container.querySelector('#set-template input:checked') || {}).value || 'clean',
      quotaLimit: Math.max(0, Math.min(99, Number(container.querySelector('#set-quota').value) || 0)),
    };
  }

  container.querySelector('#set-save').addEventListener('click', (ev) => {
    const settings = collect();
    ctx.setBusy(ev.currentTarget, (async () => {
      try {
        await ctx.sendMessage({ type: 'SAVE_SETTINGS', settings });
        await ctx.refresh();
        ctx.toast('Settings saved.', 'success');
      } catch (err) {
        ctx.toast('Could not save settings: ' + err.message, 'error');
      }
    })());
  });

  container.querySelector('#set-test').addEventListener('click', (ev) => {
    const status = container.querySelector('#set-test-status');
    const settings = collect();
    ctx.setBusy(ev.currentTarget, (async () => {
      status.className = 'tiny muted';
      status.textContent = 'Testing\u2026';
      aiTest = { testing: true };
      renderAiStatus();
      const startedAt = Date.now();
      try {
        if (!settings.aiEndpoint || !settings.aiKey) {
          aiTest = { ok: false };
          renderAiStatus();
          status.className = 'tiny muted';
          status.textContent = 'No endpoint or key configured \u2014 local engine active.';
          return;
        }
        // Save the endpoint settings first so the SW tests what is in the form.
        await ctx.sendMessage({ type: 'SAVE_SETTINGS', settings });
        const resp = await ctx.sendMessage({ type: 'AI_TEST' }); // contract addition
        await ctx.refresh();
        if (!resp || resp.ok === false) {
          aiTest = { ok: false };
          renderAiStatus();
          status.className = 'error-text';
          status.textContent = '\u2717 ' + ((resp && resp.message) || 'unreachable');
          ctx.toast('AI test failed \u2014 falling back to the local engine.', 'error');
          return;
        }
        const ms =
          resp && Number.isFinite(resp.latencyMs) ? Math.round(resp.latencyMs) : Date.now() - startedAt;
        aiTest = {
          ok: true,
          label: providerLabel(settings.aiEndpoint),
          model: (resp && resp.model) || settings.aiModel || '',
          ms,
        };
        renderAiStatus();
        status.className = 'ok-text';
        status.textContent = '\u2713 ' + ((resp && resp.message) || 'Connection OK.');
        ctx.toast('AI connection is working.', 'success');
      } catch (err) {
        aiTest = { ok: false };
        renderAiStatus();
        status.className = 'error-text';
        status.textContent = '\u2717 ' + err.message;
        ctx.toast('AI test failed \u2014 falling back to the local engine.', 'error');
      }
    })());
  });

  container.querySelector('#set-clear').addEventListener('click', async () => {
    const first = await ctx.confirmDialog({
      title: 'Clear all data?',
      messageHTML:
        '<p>This deletes your <b>profile, tailoring sessions, applications and settings</b> from this browser.</p>',
      confirmLabel: 'Continue',
      danger: true,
    });
    if (!first) return;
    const second = await ctx.confirmDialog({
      title: 'Really clear everything?',
      messageHTML: '<p>This cannot be undone. Are you absolutely sure?</p>',
      confirmLabel: 'Yes, delete everything',
      danger: true,
    });
    if (!second) return;

    try {
      // Preferred path: the SW wipes storage.
      await ctx.sendMessage({ type: 'CLEAR_DATA' });
      await ctx.refresh();
      ctx.toast('All data cleared.', 'success');
      return;
    } catch (_) {
      /* SW does not implement CLEAR_DATA in contract v1 — fall back to the
         v1 messages: empty profile + default settings, then report honestly. */
    }
    try {
      await ctx.sendMessage({
        type: 'SAVE_PROFILE',
        profile: {
          basics: { name: '', email: '', phone: '', location: '', links: [] },
          summary: '',
          skills: [],
          experience: [],
          education: [],
          projects: [],
          certifications: [],
        },
      });
      await ctx.sendMessage({ type: 'SAVE_SETTINGS', settings: { ...DEFAULTS } });
      await ctx.refresh();
      ctx.toast('Profile and settings reset. (Sessions/applications keep until the SW supports a full wipe.)', 'info', 5000);
    } catch (err) {
      ctx.toast('Could not clear data: ' + err.message, 'error');
    }
  });
}
