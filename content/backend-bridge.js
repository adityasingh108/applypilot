// ApplyPilot v3.2.0 — Backend Bridge & Smart Form Memory Content Helper
// Connects the Chrome extension directly to your local Flask backend (http://127.0.0.1:8765)
// so resume parsing, tailoring, Ollama status, and smart form memory run reliably on the backend.
(() => {
  if (window.__applypilotBackendBridge) return;
  window.__applypilotBackendBridge = true;

  const DEFAULT_BACKEND = 'http://127.0.0.1:8765';
  const SENSITIVE_RE = /pass(word)?|pwd|cvv|cvc|card|credit|debit|expir|ssn|otp|pin\b/i;

  function labelFor(el) {
    if (!el) return '';
    if (el.id) {
      try {
        const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl && lbl.textContent) return lbl.textContent.trim().slice(0, 120);
      } catch (_e) {
        // Ignore invalid selector edge cases
      }
    }
    const parentLabel = el.closest('label');
    if (parentLabel && parentLabel.textContent) return parentLabel.textContent.trim().slice(0, 120);
    return (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.name || el.id || '').trim().slice(0, 120);
  }

  async function getBackendUrl() {
    try {
      const data = await chrome.storage.local.get('settings');
      return ((data.settings && data.settings.companionUrl) || DEFAULT_BACKEND).replace(/\/+$/, '');
    } catch {
      return DEFAULT_BACKEND;
    }
  }

  // Learn user inputs automatically on blur/change and save to Flask Form Memory
  async function learnField(el) {
    if (!el || !['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) return;
    if (['password', 'hidden', 'checkbox', 'radio', 'file', 'submit', 'button'].includes(el.type)) return;
    const value = String(el.value || '').trim();
    const label = labelFor(el);
    if (!value || value.length > 400 || !label) return;
    if (SENSITIVE_RE.test(`${label} ${el.name || ''}`)) return;

    const base = await getBackendUrl();
    try {
      await fetch(`${base}/api/form-memory/learn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label,
          name: el.name || el.id || '',
          value,
          type: el.type || 'text',
          site: location.hostname,
        }),
      });
    } catch {
      // Backend offline — fail silently without interrupting the job form
    }
  }

  // Fetch learned answers from Flask and autofill matching empty inputs
  async function autofillFromBackend() {
    const inputs = Array.from(document.querySelectorAll('input, textarea')).filter((el) => {
      if (['password', 'hidden', 'checkbox', 'radio', 'file', 'submit', 'button'].includes(el.type)) return false;
      return !String(el.value || '').trim();
    });
    if (!inputs.length) return 0;

    const payload = inputs.map((el, idx) => ({
      fieldId: String(idx),
      label: labelFor(el),
      name: el.name || el.id || '',
      placeholder: el.getAttribute('placeholder') || '',
      type: el.type || 'text',
    }));

    const base = await getBackendUrl();
    const res = await fetch(`${base}/api/form-memory/match`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: payload, bumpUsage: true }),
    });
    if (!res.ok) return 0;
    const data = await res.json();
    let filled = 0;
    for (const m of data.matches || []) {
      const val = m.value || (m.entry && m.entry.value);
      if (!m.matched || !val) continue;
      const el = inputs[Number(m.fieldId)];
      if (!el) continue;
      const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, val);
      else el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      filled += 1;
    }
    return filled;
  }

  document.addEventListener('change', (ev) => learnField(ev.target), true);
  document.addEventListener('blur', (ev) => learnField(ev.target), true);

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === 'BACKEND_AUTOFILL_MEMORY') {
      autofillFromBackend()
        .then((count) => sendResponse({ ok: true, filled: count }))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }
    return false;
  });
})();
