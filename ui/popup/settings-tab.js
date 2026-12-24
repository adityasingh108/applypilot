/* ============================================================================
   ApplyPilot — ui/popup/settings-tab.js
   AI endpoint form (tested via the contract-addition message AI_TEST),
   auto-fill toggle, default template, quota limit, double-confirmed data
   wipe and the About block (local heuristic engine by default).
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
    '  <input type="password" id="set-key" value="' + e(saved.aiKey) + '" placeholder="sk-\u2026 (stored locally, never hardcoded)"></div>' +
    '  <div class="field"><label class="field-label">Model</label>' +
    '  <input type="text" id="set-model" value="' + e(saved.aiModel) + '" placeholder="gpt-4o-mini"></div>' +
    '  <div class="row">' +
    '    <button class="btn btn-outline btn-sm" id="set-test">Test connection</button>' +
    '    <span id="set-test-status" class="tiny muted"></span>' +
    '  </div>' +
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
    '  <b>ApplyPilot v1.0</b> \u2014 your AI job-application copilot.<br><br>' +
    '  By default the <b>local heuristic engine</b> does all tailoring and scoring on your machine \u2014 ' +
    'your resume and job descriptions never leave the browser. The optional AI endpoint above is the only ' +
    'network feature, and ApplyPilot falls back to the local engine if it fails.<br><br>' +
    '  Auto-apply always stops before the final submit \u2014 you stay in control. The job feed is demo data; ' +
    'the free-plan quota and \u201CUpgrade\u201D flow are UI demos with no payments wired up.' +
    '</div>';

  /* ---------- wiring ---------- */

  container.querySelectorAll('#set-template [data-tpl]').forEach((pill) => {
    pill.addEventListener('click', () => {
      container.querySelectorAll('#set-template [data-tpl]').forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
      pill.querySelector('input').checked = true;
    });
  });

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
      try {
        // Save the endpoint settings first so the SW tests what is in the form.
        await ctx.sendMessage({ type: 'SAVE_SETTINGS', settings });
        const resp = await ctx.sendMessage({ type: 'AI_TEST' }); // contract addition
        await ctx.refresh();
        status.className = 'ok-text';
        status.textContent = '\u2713 ' + ((resp && resp.message) || 'Connection OK.');
        ctx.toast('AI connection is working.', 'success');
      } catch (err) {
        status.className = 'error-text';
        status.textContent = '\u2717 ' + err.message;
        ctx.toast('AI test failed: ' + err.message, 'error');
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
