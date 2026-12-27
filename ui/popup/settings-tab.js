/* ============================================================================
   ApplyPilot — ui/popup/settings-tab.js
   AI endpoint form (tested via the contract-addition message AI_TEST),
   auto-fill toggle, default template, quota limit, double-confirmed data
   wipe and the About block.

   v2 §7: live LLM connection status line + a warning note under the API-key
   field.

   v3 sections (existing ones kept):
   - Domains: paused-domains list editor + "Add current site" (GET_TAB_CONTEXT
     url host). Paused hosts get no detection, no auto-fill, no injection.
   - Q&A Brain: known-questions notice + entries list (label/answer,
     add/edit/delete) via GET_QA_BANK / SAVE_QA_ENTRY / DELETE_QA_ENTRY —
     auto-fill reuses these answers.
   - Dealbreakers: minYoe / maxYoe / requireRemoteOk / targetCities /
     bannedStack / maxNoticeDays (saved into settings.dealbreakers).
   - Vault: initialize / unlock / credentials list (reveal-on-click) /
     generate alias+password+security answers for a company (VAULT_ADD_CRED) /
     delete / lock — AES-GCM encrypted at rest, key only in SW memory.
   - Backup & Restore: export JSON (GET_BACKUP), import JSON (RESTORE_BACKUP),
     export CSV (EXPORT_CSV), auto-snapshot status line.
   - Companion: local bridge URL + COMPANION_TEST.
   All settings-key sections persist via SAVE_SETTINGS (settings now also
   carries pausedDomains / dealbreakers / companionUrl).
   v3.1: Preferences gains the editable daily application goal (dailyGoal).
   ============================================================================ */

import { chatCompletion, isLocalAiEndpoint } from '../../background/llm-pipeline.js';

const DEFAULTS = {
  aiProvider: '',
  aiEndpoint: '',
  aiKey: '',
  aiModel: '',
  autoFillEnabled: true,
  defaultTemplate: 'clean',
  quotaLimit: 3,
  // v3
  activeVariantId: 'master',
  pausedDomains: [],
  dealbreakers: { minYoe: null, maxYoe: null, requireRemoteOk: false, targetCities: [], bannedStack: [], maxNoticeDays: null },
  dailyGoal: 15,
  companionUrl: '',
  snapshotEvery: 25,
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
  if (!saved.aiProvider) {
    if (isLocalAiEndpoint(saved.aiEndpoint) && !saved.aiKey) saved.aiProvider = 'ollama';
    else if (saved.aiKey && /(^|\.)anthropic\.com$/i.test((() => {
      try { return new URL(saved.aiEndpoint).hostname; } catch (_) { return ''; }
    })())) saved.aiProvider = 'anthropic';
    else if (saved.aiKey) saved.aiProvider = 'openai_compatible';
  }
  if (!saved.aiProvider) saved.aiProvider = 'heuristic';
  saved.dealbreakers = { ...DEFAULTS.dealbreakers, ...(saved.dealbreakers || {}) };

  /* ---------- local editable state for the v3 sections ---------- */
  const pausedDomains = Array.isArray(saved.pausedDomains) ? saved.pausedDomains.slice() : [];
  const db = {
    minYoe: saved.dealbreakers.minYoe,
    maxYoe: saved.dealbreakers.maxYoe,
    requireRemoteOk: !!saved.dealbreakers.requireRemoteOk,
    targetCities: (saved.dealbreakers.targetCities || []).join(', '),
    bannedStack: (saved.dealbreakers.bannedStack || []).join(', '),
    maxNoticeDays: saved.dealbreakers.maxNoticeDays,
  };

  container.innerHTML =
    '<h1>Settings</h1>' +
    '<p class="subtitle">Configure ApplyPilot \u2014 everything is stored locally in your browser.</p>' +

    /* ---------- AI backend ---------- */
    '<div class="card">' +
    '  <div class="card-head"><h2 class="card-title">AI engine</h2><span class="badge badge-gray">choose one</span></div>' +
    '  <div class="field"><label class="field-label">Mode</label>' +
    '  <select id="set-provider">' +
    '    <option value="heuristic"' + (saved.aiProvider === 'heuristic' ? ' selected' : '') + '>Normal engine (local heuristics)</option>' +
    '    <option value="ollama"' + (saved.aiProvider === 'ollama' ? ' selected' : '') + '>Local Ollama</option>' +
    '    <option value="openai_compatible"' + (saved.aiProvider === 'openai_compatible' ? ' selected' : '') + '>Remote OpenAI-compatible API</option>' +
    '    <option value="anthropic"' + (saved.aiProvider === 'anthropic' ? ' selected' : '') + '>Anthropic API</option>' +
    '  </select></div>' +
    '  <div class="field"><label class="field-label">API endpoint</label>' +
    '  <input type="url" id="set-endpoint" value="' + e(saved.aiEndpoint) + '" placeholder="Select a mode above"></div>' +
    '  <div class="field"><label class="field-label">API key</label>' +
    '  <input type="password" id="set-key" value="' + e(saved.aiKey) + '" placeholder="Required for remote endpoints; blank for local Ollama">' +
    '  <div class="hint">Stored locally and sent only to the configured endpoint. Keyless access is allowed for localhost.</div></div>' +
    '  <div class="field"><label class="field-label">Model</label>' +
    '  <input type="text" id="set-model" value="' + e(saved.aiModel) + '" placeholder="gpt-4o-mini"></div>' +
    '  <div class="row">' +
    '    <button class="btn btn-outline btn-sm" id="set-local-ollama">Use local Ollama</button>' +
    '    <button class="btn btn-outline btn-sm" id="set-test">Test connection</button>' +
    '    <span id="set-test-status" class="tiny muted"></span>' +
    '  </div>' +
    '  <div class="ai-status-line" id="set-ai-status"></div>' +
    '  <div class="row mt-8">' +
    '    <button class="btn btn-outline btn-sm" id="set-backend-check">Check local backend</button>' +
    '    <span id="set-backend-status" class="tiny muted">Not checked yet</span>' +
    '  </div>' +
    '  <div class="hint">Normal engine runs locally without an AI service. Ollama requests stay on this device. Remote OpenAI-compatible and Anthropic calls go directly from the extension to the provider; keys stay in Chrome storage. AI job detection sends extracted page text only after you choose Analyze this page.</div>' +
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
    '  <div class="field"><label class="field-label">Daily application goal</label>' +
    '  <input type="number" id="set-goal" min="1" max="100" value="' + e(String(saved.dailyGoal != null ? saved.dailyGoal : 15)) + '">' +
    '  <div class="tiny muted">Shown on the Home tab after each application.</div></div>' +
    '</div>' +

    /* ---------- Domains (v3) ---------- */
    '<div class="card mt-8">' +
    '  <div class="card-head"><h2 class="card-title">Domains</h2><span class="badge badge-gray">paused sites</span></div>' +
    '  <div class="tiny muted">Paused sites get no job detection, no auto-fill and no resume injection. Great for banking or internal pages.</div>' +
    '  <div class="chips mt-8" id="set-domains-list"></div>' +
    '  <div class="chip-input mt-8">' +
    '    <input type="text" id="set-domain-input" placeholder="bank.example.com">' +
    '    <button class="btn btn-outline btn-sm" id="set-domain-add">Add</button>' +
    '  </div>' +
    '  <button class="btn btn-outline btn-sm mt-4" id="set-domain-current">Add current site</button>' +
    '</div>' +

    /* ---------- Dealbreakers (v3) ---------- */
    '<div class="card mt-8">' +
    '  <div class="card-head"><h2 class="card-title">Dealbreakers</h2><span class="badge badge-gray">auto-scanned</span></div>' +
    '  <div class="tiny muted">Every detected job is scanned against these rules \u2014 triggered rules surface as a red alert on the Dashboard and in the Tailor JD scan.</div>' +
    '  <div class="grid-2 mt-8">' +
    '    <div class="field"><label class="field-label">Min years of experience</label>' +
    '    <input type="number" min="0" max="50" id="set-db-minyoe" value="' + e(db.minYoe == null ? '' : String(db.minYoe)) + '" placeholder="any"></div>' +
    '    <div class="field"><label class="field-label">Max years of experience</label>' +
    '    <input type="number" min="0" max="50" id="set-db-maxyoe" value="' + e(db.maxYoe == null ? '' : String(db.maxYoe)) + '" placeholder="any"></div>' +
    '  </div>' +
    '  <div class="toggle-row">' +
    '    <div><div class="strong">Must allow remote</div>' +
    '    <div class="tiny muted">Flag jobs that are not remote-friendly.</div></div>' +
    '    <input type="checkbox" class="toggle" id="set-db-remote"' + (db.requireRemoteOk ? ' checked' : '') + '>' +
    '  </div>' +
    '  <div class="field mt-8"><label class="field-label">Target cities <span class="opt">(comma-separated)</span></label>' +
    '  <input type="text" id="set-db-cities" value="' + e(db.targetCities) + '" placeholder="San Francisco, Remote"></div>' +
    '  <div class="field"><label class="field-label">Banned stack <span class="opt">(comma-separated)</span></label>' +
    '  <input type="text" id="set-db-stack" value="' + e(db.bannedStack) + '" placeholder="PHP, Salesforce"></div>' +
    '  <div class="field"><label class="field-label">Max notice period (days)</label>' +
    '  <input type="number" min="0" max="365" id="set-db-notice" value="' + e(db.maxNoticeDays == null ? '' : String(db.maxNoticeDays)) + '" placeholder="any"></div>' +
    '</div>' +

    /* ---------- Q&A Brain (v3) ---------- */
    '<div class="card mt-8">' +
    '  <div class="card-head"><h2 class="card-title">Q&amp;A Brain</h2><span class="badge badge-gray">form memory</span></div>' +
    '  <div class="tiny muted">ApplyPilot knows the common application questions \u2014 notice period, current / expected CTC, relocation, work authorization, sponsorship, diversity &amp; EEO, why-this-company, start date, security clearance \u2014 and auto-fills your saved answers. It also learns from your manual corrections while filling forms.</div>' +
    '  <div id="qa-brain-body" class="mt-8"><div class="tiny muted">Loading your answers\u2026</div></div>' +
    '</div>' +

    /* ---------- Vault (v3) ---------- */
    '<div class="card mt-8">' +
    '  <div class="card-head"><h2 class="card-title">Vault</h2><span class="badge badge-gray">AES-GCM encrypted</span></div>' +
    '  <div class="tiny muted">Credentials are encrypted with your passphrase (PBKDF2 + AES-GCM). The key lives only in the service worker\u2019s memory while unlocked \u2014 nothing is stored in plain text.</div>' +
    '  <div id="vault-body" class="mt-8"><div class="tiny muted">Checking vault status\u2026</div></div>' +
    '</div>' +

    /* ---------- Backup & Restore (v3) ---------- */
    '<div class="card mt-8">' +
    '  <div class="card-head"><h2 class="card-title">Backup &amp; Restore</h2></div>' +
    '  <div class="row" style="gap:6px">' +
    '    <button class="btn btn-outline btn-sm" id="set-backup-json">Export JSON</button>' +
    '    <button class="btn btn-outline btn-sm" id="set-backup-csv">Export CSV (tracker)</button>' +
    '    <button class="btn btn-outline btn-sm" id="set-restore">Import JSON</button>' +
    '    <input type="file" id="set-restore-file" accept=".json" style="display:none">' +
    '  </div>' +
    '  <div class="hint" id="set-snapshot-status">Auto-snapshot: loading\u2026</div>' +
    '</div>' +

    /* ---------- Companion (v3) ---------- */
    '<div class="card mt-8">' +
    '  <div class="card-head"><h2 class="card-title">Companion</h2><span class="badge badge-gray">local bridge</span></div>' +
    '  <div class="tiny muted">Optional local bridge (e.g. http://127.0.0.1:8765). ApplyPilot posts saved applications and harvest results to it \u2014 nothing leaves your machine otherwise.</div>' +
    '  <div class="chip-input mt-8">' +
    '    <input type="url" id="set-companion-url" value="' + e(saved.companionUrl || '') + '" placeholder="http://127.0.0.1:8765">' +
    '    <button class="btn btn-outline btn-sm" id="set-companion-test">Test</button>' +
    '  </div>' +
    '  <div class="tiny" id="set-companion-status"></div>' +
    '</div>' +

    /* ---------- Save ---------- */
    '<button class="btn btn-primary btn-block mt-8" id="set-save">Save settings</button>' +
    '<div class="hint" style="text-align:center;margin-top:4px">Saves AI, preferences, paused domains, dealbreakers and the companion URL. Vault and Q&amp;A entries save on their own.</div>' +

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
    '  <b>ApplyPilot v3.0</b> \u2014 your AI job-application copilot.<br><br>' +
    '  Tailoring and scoring run on the AI backend configured above (NVIDIA NIM by default) and ' +
    '  automatically fall back to the built-in <b>local heuristic engine</b> whenever the AI is unreachable ' +
    '  \u2014 so tailoring always keeps working, even offline. The endpoint above is the only network feature; ' +
    '  your history and profile stay in this browser otherwise.<br><br>' +
    '  Auto-apply always stops before the final submit \u2014 you stay in control. The job feed is demo data; ' +
    '  the free-plan quota and \u201CUpgrade\u201D flow are UI demos with no payments wired up.' +
    '</div>';

  /* ================= wiring ================= */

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
    const cities = csv(container.querySelector('#set-db-cities').value);
    const stack = csv(container.querySelector('#set-db-stack').value);
    const minYoe = numOrNull(container.querySelector('#set-db-minyoe').value);
    const maxYoe = numOrNull(container.querySelector('#set-db-maxyoe').value);
    const maxNoticeDays = numOrNull(container.querySelector('#set-db-notice').value);
    const aiProvider = container.querySelector('#set-provider').value;
    return {
      aiProvider,
      aiEndpoint: aiProvider === 'heuristic' ? '' : endpoint,
      aiKey: container.querySelector('#set-key').value.trim(),
      aiModel: container.querySelector('#set-model').value.trim(),
      autoFillEnabled: container.querySelector('#set-autofill').checked,
      defaultTemplate:
        (container.querySelector('#set-template input:checked') || {}).value || 'clean',
      quotaLimit: Math.max(0, Math.min(99, Number(container.querySelector('#set-quota').value) || 0)),
      dailyGoal: Math.max(1, Math.min(100, Number(container.querySelector('#set-goal').value) || 15)),
      // v3
      pausedDomains: pausedDomains.slice(),
      companionUrl: container.querySelector('#set-companion-url').value.trim(),
      dealbreakers: {
        minYoe,
        maxYoe,
        requireRemoteOk: container.querySelector('#set-db-remote').checked,
        targetCities: cities,
        bannedStack: stack,
        maxNoticeDays,
      },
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

  container.querySelector('#set-provider').addEventListener('change', (ev) => {
    if (ev.target.value === 'ollama') {
      container.querySelector('#set-endpoint').value = 'http://localhost:11434/v1';
      container.querySelector('#set-key').value = '';
      container.querySelector('#set-model').value = 'llama3.1:latest';
    } else if (ev.target.value === 'anthropic') {
      container.querySelector('#set-endpoint').value = 'https://api.anthropic.com/v1';
      container.querySelector('#set-model').value = 'claude-sonnet-4-20250514';
    } else if (ev.target.value === 'openai_compatible') {
      container.querySelector('#set-endpoint').value = 'https://api.openai.com/v1';
      container.querySelector('#set-model').value = 'gpt-4o-mini';
    }
    aiTest = null;
    renderAiStatus();
  });

  container.querySelector('#set-backend-check').addEventListener('click', (ev) => {
    const status = container.querySelector('#set-backend-status');
    ctx.setBusy(ev.currentTarget, (async () => {
      status.className = 'tiny muted';
      status.textContent = 'Checking localhost\u2026';
      try {
        const response = await fetch('http://127.0.0.1:8765/api/health', {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(3000)
        });
        const health = await response.json();
        if (!response.ok || health.status !== 'ok') {
          throw new Error(health.error || 'Backend is not ready.');
        }
        status.className = 'ok-text';
        status.textContent = '\u2713 Local backend ready (resume parser, ' + Math.round(health.uptime_s || 0) + 's uptime).';
      } catch (err) {
        status.className = 'error-text';
        status.textContent = '\u2717 Local backend unavailable: ' + err.message;
      }
    })());
  });

  container.querySelector('#set-local-ollama').addEventListener('click', () => {
    container.querySelector('#set-provider').value = 'ollama';
    container.querySelector('#set-endpoint').value = 'http://localhost:11434/v1';
    container.querySelector('#set-key').value = '';
    container.querySelector('#set-model').value = 'llama3.1:latest';
    const status = container.querySelector('#set-test-status');
    status.className = 'tiny muted';
    status.textContent = 'Local Ollama selected. Click Test connection to save and check it.';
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
        if (settings.aiProvider === 'heuristic') {
          await ctx.sendMessage({ type: 'SAVE_SETTINGS', settings });
          await ctx.refresh();
          aiTest = { ok: true, label: 'Normal engine', model: 'Local heuristics', ms: 0 };
          renderAiStatus();
          status.className = 'ok-text';
          status.textContent = '\u2713 Normal local engine is ready.';
          return;
        }
        if (!settings.aiEndpoint) throw new Error('Enter an endpoint for the selected AI mode.');
        if (settings.aiProvider === 'ollama' && !isLocalAiEndpoint(settings.aiEndpoint)) {
          throw new Error('Local Ollama must use localhost or 127.0.0.1.');
        }
        if (settings.aiProvider !== 'ollama' && !settings.aiKey) {
          throw new Error('An API key is required for remote AI providers.');
        }
        await ctx.sendMessage({ type: 'SAVE_SETTINGS', settings });
        await ctx.refresh();
        const result = await chatCompletion(settings, [
          { role: 'user', content: 'Reply with exactly: ok' }
        ], { maxTokens: 16 });
        if (!result.ok) {
          throw new Error(result.error || 'AI provider did not respond.');
        }
        if (!result.content || !result.content.trim()) {
          aiTest = { ok: false };
          renderAiStatus();
          status.className = 'error-text';
          status.textContent = '\u2717 AI provider returned an empty response.';
          ctx.toast('AI provider test failed.', 'error');
          return;
        }
        const ms = Date.now() - startedAt;
        aiTest = {
          ok: true,
          label: providerLabel(settings.aiEndpoint),
          model: settings.aiModel || '',
          ms,
        };
        renderAiStatus();
        status.className = 'ok-text';
        status.textContent = '\u2713 Provider responded.';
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

  /* ================= Domains (v3) ================= */

  function renderDomains() {
    const host = container.querySelector('#set-domains-list');
    host.innerHTML = pausedDomains.length
      ? pausedDomains
          .map(
            (d, i) =>
              '<span class="chip chip-plain">' + e(d) +
              '<button class="chip-x" data-del-domain="' + i + '" title="Remove">\u00D7</button></span>'
          )
          .join('')
      : '<span class="tiny muted">No paused domains \u2014 ApplyPilot runs everywhere you browse.</span>';
    host.querySelectorAll('[data-del-domain]').forEach((btn) => {
      btn.addEventListener('click', () => {
        pausedDomains.splice(Number(btn.dataset.delDomain), 1);
        renderDomains();
      });
    });
  }

  function addDomain(raw) {
    let d = String(raw || '').trim().toLowerCase();
    if (!d) return;
    try {
      d = new URL(d.includes('://') ? d : 'https://' + d).hostname.replace(/^www\./, '');
    } catch (_) {
      /* keep the raw string */
    }
    if (!d) return;
    if (pausedDomains.includes(d)) {
      ctx.toast(d + ' is already paused.', 'info');
      return;
    }
    pausedDomains.push(d);
    renderDomains();
  }

  renderDomains();
  container.querySelector('#set-domain-add').addEventListener('click', () => {
    const input = container.querySelector('#set-domain-input');
    addDomain(input.value);
    input.value = '';
  });
  container.querySelector('#set-domain-input').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      const input = ev.currentTarget;
      addDomain(input.value);
      input.value = '';
    }
  });
  container.querySelector('#set-domain-current').addEventListener('click', (ev) => {
    ctx.setBusy(ev.currentTarget, (async () => {
      try {
        const resp = await ctx.sendMessage({ type: 'GET_TAB_CONTEXT' });
        const host = resp && resp.url ? safeHost(resp.url) : '';
        if (!host) {
          ctx.toast('No site detected on the current tab.', 'error');
          return;
        }
        addDomain(host);
        ctx.toast('Added ' + host + ' \u2014 press \u201CSave settings\u201D to apply.', 'success');
      } catch (err) {
        ctx.toast('Could not read the current tab: ' + err.message, 'error');
      }
    })());
  });

  /* ================= Q&A Brain (v3) ================= */

  let qaEntries = [];
  let qaEditingId = null; // entry currently being edited inline

  async function loadQaBank() {
    const body = container.querySelector('#qa-brain-body');
    try {
      const resp = await ctx.sendMessage({ type: 'GET_QA_BANK' });
      qaEntries = Array.isArray(resp && resp.entries) ? resp.entries : [];
    } catch (_) {
      qaEntries = [];
    }
    renderQaBank();
  }

  function renderQaBank() {
    const body = container.querySelector('#qa-brain-body');
    if (!body) return;

    const rows = qaEntries
      .map((en, i) => {
        if (qaEditingId === en.id) {
          return (
            '<div class="edit-card" data-qa="' + e(en.id) + '">' +
            '  <div class="field"><label class="field-label">Question</label>' +
            '  <input type="text" data-qa-edit-label value="' + e(en.label) + '"></div>' +
            '  <div class="field"><label class="field-label">Answer</label>' +
            '  <textarea rows="2" data-qa-edit-answer>' + e(en.answer) + '</textarea></div>' +
            '  <div class="row" style="gap:6px">' +
            '    <button class="btn btn-primary btn-sm" data-qa-save="' + e(en.id) + '">Save</button>' +
            '    <button class="btn btn-ghost btn-sm" data-qa-cancel>Cancel</button>' +
            '  </div>' +
            '</div>'
          );
        }
        return (
          '<div class="qa-row" data-qa="' + e(en.id) + '">' +
          '  <div style="min-width:0">' +
          '    <div class="strong">' + e(en.label) + '</div>' +
          '    <div class="tiny muted" style="overflow-wrap:anywhere">' + e(en.answer) + '</div>' +
          (en.usageCount ? '<div class="tiny muted">used ' + en.usageCount + '\u00D7 in auto-fill</div>' : '') +
          '  </div>' +
          '  <div class="row" style="gap:4px">' +
          '    <button class="btn btn-ghost btn-sm" data-qa-edit="' + i + '" title="Edit this answer">Edit</button>' +
          '    <button class="btn btn-ghost btn-sm" data-qa-del="' + e(en.id) + '" title="Delete this answer">\uD83D\uDDD1</button>' +
          '  </div>' +
          '</div>'
        );
      })
      .join('');

    body.innerHTML =
      (rows || '<div class="tiny muted">No saved answers yet \u2014 add one below or let auto-fill learn from your corrections.</div>') +
      '<div class="edit-card mt-8">' +
      '  <div class="field"><label class="field-label">New question</label>' +
      '  <input type="text" id="qa-new-label" placeholder="e.g. What is your notice period?"></div>' +
      '  <div class="field"><label class="field-label">Your answer</label>' +
      '  <textarea id="qa-new-answer" rows="2" placeholder="e.g. 30 days"></textarea></div>' +
      '  <button class="btn btn-primary btn-sm" id="qa-new-save">Add answer</button>' +
      '</div>';

    /* wire rows */
    body.querySelectorAll('[data-qa-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        qaEditingId = qaEntries[Number(btn.dataset.qaEdit)].id;
        renderQaBank();
      });
    });
    body.querySelectorAll('[data-qa-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await ctx.sendMessage({ type: 'DELETE_QA_ENTRY', id: btn.dataset.qaDel });
          qaEntries = qaEntries.filter((en) => en.id !== btn.dataset.qaDel);
          renderQaBank();
          ctx.toast('Answer deleted.', 'success');
        } catch (err) {
          ctx.toast('Could not delete: ' + err.message, 'error');
        }
      });
    });
    body.querySelectorAll('[data-qa-save]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const card = btn.closest('[data-qa]');
        const label = card.querySelector('[data-qa-edit-label]').value.trim();
        const answer = card.querySelector('[data-qa-edit-answer]').value.trim();
        if (!label || !answer) {
          ctx.toast('Both the question and the answer are needed.', 'error');
          return;
        }
        const entry = qaEntries.find((en) => en.id === btn.dataset.qaSave);
        try {
          await ctx.sendMessage({
            type: 'SAVE_QA_ENTRY',
            entry: { ...entry, label, answer },
          });
          entry.label = label;
          entry.answer = answer;
          qaEditingId = null;
          renderQaBank();
          ctx.toast('Answer saved.', 'success');
        } catch (err) {
          ctx.toast('Could not save: ' + err.message, 'error');
        }
      });
    });
    body.querySelectorAll('[data-qa-cancel]').forEach((btn) => {
      btn.addEventListener('click', () => {
        qaEditingId = null;
        renderQaBank();
      });
    });
    body.querySelector('#qa-new-save').addEventListener('click', async (ev) => {
      const label = body.querySelector('#qa-new-label').value.trim();
      const answer = body.querySelector('#qa-new-answer').value.trim();
      if (!label || !answer) {
        ctx.toast('Both the question and the answer are needed.', 'error');
        return;
      }
      await ctx.setBusy(ev.currentTarget, (async () => {
        try {
          const resp = await ctx.sendMessage({ type: 'SAVE_QA_ENTRY', entry: { label, answer } });
          qaEntries.unshift(
            (resp && resp.entry) || { id: ctx.uid('qa'), label, answer, usageCount: 0 }
          );
          renderQaBank();
          ctx.toast('Answer saved \u2014 auto-fill will use it for matching questions.', 'success');
        } catch (err) {
          ctx.toast('Could not save: ' + err.message, 'error');
        }
      })());
    });
  }

  loadQaBank();

  /* ================= Vault (v3) ================= */

  let vault = { initialized: false, unlocked: false, credentials: [] };
  let vaultGen = null; // generated preview {site, emailAlias, password, securityAnswers}

  async function loadVault() {
    try {
      const resp = await ctx.sendMessage({ type: 'VAULT_STATUS' });
      vault = {
        initialized: !!(resp && resp.initialized),
        unlocked: !!(resp && resp.unlocked),
        credentials: (resp && resp.credentials) || [],
      };
    } catch (_) {
      vault = { initialized: false, unlocked: false, credentials: [], unavailable: true };
    }
    renderVault();
  }

  function renderVault() {
    const body = container.querySelector('#vault-body');
    if (!body) return;
    const e2 = e;

    if (vault.unavailable) {
      body.innerHTML =
        '<div class="tiny muted">Vault is not available in this build of the service worker.</div>';
      return;
    }

    if (!vault.initialized) {
      body.innerHTML =
        '<div class="field"><label class="field-label">Choose a passphrase</label>' +
        '<input type="password" id="vault-pass1" placeholder="at least 8 characters"></div>' +
        '<div class="field"><label class="field-label">Confirm passphrase</label>' +
        '<input type="password" id="vault-pass2" placeholder="repeat it"></div>' +
        '<div class="field-warning">There is no recovery \u2014 if you forget the passphrase, the vault cannot be opened.</div>' +
        '<button class="btn btn-primary btn-sm" id="vault-init">Initialize vault</button>';
      body.querySelector('#vault-init').addEventListener('click', (ev) =>
        ctx.setBusy(ev.currentTarget, (async () => {
          const p1 = body.querySelector('#vault-pass1').value;
          const p2 = body.querySelector('#vault-pass2').value;
          if (p1.length < 8) {
            ctx.toast('Use at least 8 characters.', 'error');
            return;
          }
          if (p1 !== p2) {
            ctx.toast('The passphrases do not match.', 'error');
            return;
          }
          try {
            await ctx.sendMessage({ type: 'VAULT_INIT', passphrase: p1 });
            vault = { initialized: true, unlocked: false, credentials: [] };
            renderVault();
            ctx.toast('Vault initialized \u2014 unlock it to add credentials.', 'success');
          } catch (err) {
            ctx.toast('Vault init failed: ' + err.message, 'error');
          }
        })())
      );
      return;
    }

    if (!vault.unlocked) {
      body.innerHTML =
        '<div class="field"><label class="field-label">Passphrase</label>' +
        '<input type="password" id="vault-pass" placeholder="vault passphrase"></div>' +
        '<div id="vault-error" class="error-text" style="display:none"></div>' +
        '<button class="btn btn-primary btn-sm" id="vault-unlock">Unlock vault</button>';
      const errLine = body.querySelector('#vault-error');
      body.querySelector('#vault-unlock').addEventListener('click', (ev) =>
        ctx.setBusy(ev.currentTarget, (async () => {
          const pass = body.querySelector('#vault-pass').value;
          try {
            const resp = await ctx.sendMessage({ type: 'VAULT_UNLOCK', passphrase: pass });
            vault = { initialized: true, unlocked: true, credentials: (resp && resp.credentials) || [] };
            renderVault();
            ctx.toast('Vault unlocked.', 'success');
          } catch (err) {
            errLine.style.display = '';
            errLine.textContent = '\u2717 Wrong passphrase \u2014 try again.';
            ctx.toast('Unlock failed: wrong passphrase.', 'error');
          }
        })())
      );
      return;
    }

    /* unlocked: credentials + generate + lock */
    const creds = vault.credentials
      .map(
        (c, i) =>
          '<div class="qa-row" data-cred="' + e(c.id) + '">' +
          '  <div style="min-width:0">' +
          '    <div class="strong">' + e(c.site || 'Unknown site') + '</div>' +
          '    <div class="tiny muted" style="overflow-wrap:anywhere">' + e(c.emailAlias || '') + ' \u00B7 ' +
          '<button class="vault-reveal" data-reveal="' + i + '" title="Show / hide the password">\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022</button></div>' +
          ((c.securityAnswers || []).length
            ? '<div class="tiny muted">' + (c.securityAnswers.length) + ' security answer' + (c.securityAnswers.length === 1 ? '' : 's') + ' saved</div>'
            : '') +
          '  </div>' +
          '  <div class="row" style="gap:4px">' +
          '    <button class="btn btn-ghost btn-sm" data-cred-copy="' + i + '" title="Copy the password">Copy</button>' +
          '    <button class="btn btn-ghost btn-sm" data-cred-del="' + e(c.id) + '" title="Delete">\uD83D\uDDD1</button>' +
          '  </div>' +
          '</div>'
      )
      .join('');

    body.innerHTML =
      '<div id="vault-cred-list">' +
      (creds || '<div class="tiny muted">No credentials saved yet \u2014 generate one below.</div>') +
      '</div>' +

      '<div class="tracker-edit-head mt-8">Generate credentials</div>' +
      '<div class="chip-input">' +
      '  <input type="text" id="vault-gen-company" placeholder="Company (e.g. Acme)">' +
      '  <button class="btn btn-outline btn-sm" id="vault-generate">Generate</button>' +
      '</div>' +
      '<div id="vault-gen-preview" class="mt-8"></div>' +

      '<div class="row mt-8">' +
      '  <button class="btn btn-outline btn-sm" id="vault-lock">Lock vault</button>' +
      '  <span class="tiny muted">The vault locks automatically when the service worker sleeps.</span>' +
      '</div>';

    body.querySelectorAll('[data-reveal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const c = vault.credentials[Number(btn.dataset.reveal)];
        if (!c) return;
        btn.textContent = btn.dataset.shown === '1' ? '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022' : c.password || '';
        btn.dataset.shown = btn.dataset.shown === '1' ? '0' : '1';
      });
    });
    body.querySelectorAll('[data-cred-copy]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const c = vault.credentials[Number(btn.dataset.credCopy)];
        if (!c) return;
        try {
          await navigator.clipboard.writeText(c.password || '');
          const prev = btn.textContent;
          btn.textContent = 'Copied!';
          setTimeout(() => (btn.textContent = prev), 1200);
        } catch (err) {
          ctx.toast('Copy failed: ' + err.message, 'error');
        }
      });
    });
    body.querySelectorAll('[data-cred-del]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const go = await ctx.confirmDialog({
          title: 'Delete credential?',
          messageHTML: '<p>Remove this credential from the vault?</p>',
          confirmLabel: 'Delete',
          danger: true,
        });
        if (!go) return;
        try {
          await ctx.sendMessage({ type: 'VAULT_DELETE_CRED', id: btn.dataset.credDel });
          vault.credentials = vault.credentials.filter((c) => c.id !== btn.dataset.credDel);
          renderVault();
          ctx.toast('Credential deleted.', 'success');
        } catch (err) {
          ctx.toast('Could not delete: ' + err.message, 'error');
        }
      });
    });

    body.querySelector('#vault-generate').addEventListener('click', (ev) =>
      ctx.setBusy(ev.currentTarget, (async () => {
        const company = body.querySelector('#vault-gen-company').value.trim();
        if (!company) {
          ctx.toast('Type a company name first.', 'error');
          return;
        }
        const gen = await generateCredential(company);
        vaultGen = gen;
        renderGenPreview();
      })())
    );

    function renderGenPreview() {
      const host = body.querySelector('#vault-gen-preview');
      if (!vaultGen) {
        host.innerHTML = '';
        return;
      }
      host.innerHTML =
        '<div class="edit-card">' +
        '  <div class="field"><label class="field-label">Email alias</label>' +
        '  <input type="text" data-gen="emailAlias" value="' + e2(vaultGen.emailAlias) + '"></div>' +
        '  <div class="field"><label class="field-label">Password</label>' +
        '  <input type="text" data-gen="password" value="' + e2(vaultGen.password) + '"></div>' +
        '  <div class="field"><label class="field-label">Security answer <span class="opt">(seeded from the company name)</span></label>' +
        '  <input type="text" data-gen="answer" value="' + e2(vaultGen.answer) + '"></div>' +
        '  <button class="btn btn-primary btn-sm" id="vault-gen-save">Save to vault</button>' +
        '</div>';
      host.querySelectorAll('[data-gen]').forEach((input) => {
        input.addEventListener('input', () => {
          vaultGen[input.dataset.gen] = input.value;
        });
      });
      host.querySelector('#vault-gen-save').addEventListener('click', (ev) =>
        ctx.setBusy(ev.currentTarget, (async () => {
          try {
            const resp = await ctx.sendMessage({
              type: 'VAULT_ADD_CRED',
              cred: {
                site: vaultGen.site,
                emailAlias: vaultGen.emailAlias,
                password: vaultGen.password,
                securityAnswers: [{ q: 'Your seeded security answer', a: vaultGen.answer }],
              },
            });
            vault.credentials.unshift({
              id: (resp && resp.id) || ctx.uid('cred'),
              site: vaultGen.site,
              emailAlias: vaultGen.emailAlias,
              password: vaultGen.password,
              securityAnswers: [{ q: 'Your seeded security answer', a: vaultGen.answer }],
            });
            vaultGen = null;
            renderVault();
            ctx.toast('Credential saved to the vault.', 'success');
          } catch (err) {
            ctx.toast('Could not save the credential: ' + err.message, 'error');
          }
        })())
      );
    }
  }

  /** Company → {site, emailAlias, password, answer}. Prefers core/qa-bank.js
   *  (pure module) with a local fallback so the feature always works. */
  async function generateCredential(company) {
    const email = (ctx.state.profile && ctx.state.profile.basics && ctx.state.profile.basics.email) || '';
    let alias = '';
    let password = '';
    let answer = '';
    try {
      const mod = await import('../../core/qa-bank.js');
      alias = mod.generateAlias(email, company);
      password = mod.generatePassword(20);
      answer = mod.generateSecurityAnswer(company);
    } catch (_) {
      alias = localAlias(email, company);
      password = localPassword(20);
      answer = localAnswer(company);
    }
    return { site: company, emailAlias: alias, password, answer };
  }

  function localAlias(email, company) {
    if (!email || !email.includes('@')) return company.toLowerCase().replace(/[^a-z0-9]/g, '') + '@example.com';
    const [user, domain] = email.split('@');
    return user + '+' + company.toLowerCase().replace(/[^a-z0-9]/g, '') + '@' + domain;
  }

  function localPassword(len) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*';
    let out = '';
    const rnd = new Uint32Array(len);
    (globalThis.crypto || { getRandomValues: (a) => a.fill(0) }).getRandomValues(rnd);
    for (let i = 0; i < len; i++) out += chars[rnd[i] % chars.length];
    return out;
  }

  function localAnswer(seed) {
    const words = ['amber', 'harbor', 'canyon', 'meadow', 'quartz', 'willow', 'ember', 'falcon', 'orchid', 'tundra'];
    const s = String(seed || '').toLowerCase();
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return [words[h % 10], words[(h >> 3) % 10], words[(h >> 6) % 10]].join('-');
  }

  loadVault();

  /* ================= Backup & Restore (v3) ================= */

  function download(filename, text, mime) {
    const blob = new Blob([text], { type: mime || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function renderSnapshotStatus() {
    const line = container.querySelector('#set-snapshot-status');
    const every = Math.max(1, Number(saved.snapshotEvery) || 25);
    const count = ctx.state.snapshotCount;
    const lastAt = ctx.state.lastSnapshotAt;
    if (count == null) {
      line.textContent = 'Auto-snapshot: every ' + every + ' applications (none taken yet).';
      return;
    }
    const bits = ['Auto-snapshot: every ' + every + ' applications \u2014 ' + count + ' since the last one'];
    if (lastAt) {
      const t = Date.parse(lastAt);
      bits.push('last at ' + (Number.isFinite(t) ? new Date(t).toLocaleString() : String(lastAt)));
    }
    line.textContent = bits.join(' \u00B7 ') + '.';
  }
  renderSnapshotStatus();

  container.querySelector('#set-backup-json').addEventListener('click', (ev) =>
    ctx.setBusy(ev.currentTarget, (async () => {
      try {
        const resp = await ctx.sendMessage({ type: 'GET_BACKUP' });
        const stamp = new Date().toISOString().slice(0, 10);
        download('applypilot-backup-' + stamp + '.json', JSON.stringify(resp, null, 2), 'application/json');
        ctx.toast('Backup exported \u2014 check your downloads.', 'success');
      } catch (err) {
        ctx.toast('Backup failed: ' + err.message, 'error');
      }
    })())
  );

  container.querySelector('#set-backup-csv').addEventListener('click', (ev) =>
    ctx.setBusy(ev.currentTarget, (async () => {
      try {
        const resp = await ctx.sendMessage({ type: 'EXPORT_CSV' });
        const stamp = new Date().toISOString().slice(0, 10);
        download('applypilot-applications-' + stamp + '.csv', resp.csv || '', 'text/csv');
        ctx.toast('CSV exported \u2014 check your downloads.', 'success');
      } catch (err) {
        ctx.toast('CSV export failed: ' + err.message, 'error');
      }
    })())
  );

  container.querySelector('#set-restore').addEventListener('click', () => {
    container.querySelector('#set-restore-file').click();
  });
  container.querySelector('#set-restore-file').addEventListener('change', (ev) => {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = ''; // allow re-picking the same file
    if (!file) return;
    const reader = new FileReader();
    reader.onerror = () => ctx.toast('Could not read that file.', 'error');
    reader.onload = async () => {
      let json = null;
      try {
        json = JSON.parse(String(reader.result || ''));
      } catch (err) {
        ctx.toast('Invalid JSON backup: ' + err.message, 'error');
        return;
      }
      const go = await ctx.confirmDialog({
        title: 'Restore backup?',
        messageHTML:
          '<p>ApplyPilot will merge this backup into your current data (invalid keys are skipped; your API key is never overwritten).</p>',
        confirmLabel: 'Restore',
      });
      if (!go) return;
      try {
        const resp = await ctx.sendMessage({ type: 'RESTORE_BACKUP', json });
        const counts = (resp && resp.counts) || {};
        const parts = Object.keys(counts).map((k) => counts[k] + ' ' + k);
        const errors = (resp && resp.errors) || [];
        ctx.toast(
          'Restored' + (parts.length ? ': ' + parts.join(', ') : '.') +
          (errors.length ? ' (' + errors.length + ' skipped)' : ''),
          errors.length ? 'info' : 'success',
          6000
        );
        await ctx.refresh();
      } catch (err) {
        ctx.toast('Restore failed: ' + err.message, 'error');
      }
    };
    reader.readAsText(file);
  });

  /* ================= Companion (v3) ================= */

  const companionStatus = container.querySelector('#set-companion-status');
  if (saved.companionUrl) {
    companionStatus.className = 'tiny muted';
    companionStatus.textContent = 'Saved \u2014 press Test to check the bridge.';
  }
  container.querySelector('#set-companion-test').addEventListener('click', (ev) => {
    const url = container.querySelector('#set-companion-url').value.trim();
    if (!url) {
      companionStatus.className = 'tiny muted';
      companionStatus.textContent = 'No companion URL set.';
      return;
    }
    ctx.setBusy(ev.currentTarget, (async () => {
      companionStatus.className = 'tiny muted';
      companionStatus.textContent = 'Testing ' + url + '\u2026';
      try {
        // Save first so the SW tests what is in the input.
        await ctx.sendMessage({ type: 'SAVE_SETTINGS', settings: collect() });
        await ctx.refresh();
        const resp = await ctx.sendMessage({ type: 'COMPANION_TEST' });
        if (resp && resp.ok) {
          companionStatus.className = 'ok-text';
          companionStatus.textContent = '\u2713 ' + ((resp && resp.message) || 'Companion reachable.');
          ctx.toast('Companion bridge reachable.', 'success');
        } else {
          throw new Error((resp && resp.message) || 'no response');
        }
      } catch (err) {
        companionStatus.className = 'error-text';
        companionStatus.textContent = '\u2717 ' + err.message;
        ctx.toast('Companion test failed: ' + err.message, 'error');
      }
    })());
  });

  /* ================= Danger zone (unchanged) ================= */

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

/* ------------------------------------------------------------------ */

function csv(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function numOrNull(value) {
  const n = Number(value);
  return value === '' || !Number.isFinite(n) ? null : n;
}

function safeHost(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch (_) {
    return '';
  }
}
