/* ============================================================================
   ApplyPilot — ui/popup/builder-tab.js
   Template picker (clean / compact / classic — ids from
   settings.defaultTemplate) with thumbnails rendered by ui/templates.js,
   live iframe preview from the current profile, and PDF / .docx export via
   the contract-addition messages EXPORT_PDF / EXPORT_DOCX (no sessionId =
   export the current profile).
   ============================================================================ */

import { renderTemplate } from '../templates.js';
import { DEMO_PROFILE } from './resume-tab.js';

const TEMPLATES = [
  { id: 'clean', name: 'Clean', blurb: 'Airy, blue accents, modern SaaS look' },
  { id: 'compact', name: 'Compact', blurb: 'Dense \u2014 fits more on one page' },
  { id: 'classic', name: 'Classic', blurb: 'Serif, centered, traditional' },
];

export function renderBuilderTab(container, ctx) {
  const e = ctx.escapeHtml;
  let templateId = (ctx.state.settings && ctx.state.settings.defaultTemplate) || 'clean';
  if (!TEMPLATES.some((t) => t.id === templateId)) templateId = 'clean';

  const hasProfile = !!ctx.state.profile;
  const profile = ctx.state.profile || null;

  container.innerHTML =
    '<h1>Builder</h1>' +
    '<p class="subtitle">ATS-friendly templates, filled from your profile.</p>' +

    (hasProfile
      ? ''
      : '<div class="warn-banner mt-8">\uD83D\uDCC4 No profile loaded yet \u2014 thumbnails below use the demo profile. ' +
        '<a class="inline-link" id="builder-goto-resume">Load your resume</a> to build the real thing.</div>') +

    '<div class="section-title">Template</div>' +
    '<div class="tpl-grid" id="tpl-grid">' +
    TEMPLATES.map(
      (t) =>
        '<div class="tpl-card' + (t.id === templateId ? ' active' : '') + '" data-tpl="' + t.id + '" title="' + e(t.blurb) + '">' +
        '<div class="tpl-thumb"><iframe data-thumb="' + t.id + '" sandbox=""></iframe></div>' +
        '<div class="tpl-name">' + t.name + '</div>' +
        '</div>'
    ).join('') +
    '</div>' +

    '<div class="card mt-12">' +
    '  <div class="row">' +
    '    <div><div class="card-title" style="margin:0">Live preview</div>' +
    '    <div class="card-hint">' + (hasProfile ? 'Filled from your profile' : 'Demo profile') + '</div></div>' +
    '    <button class="btn btn-outline btn-sm" id="builder-refresh">Fill from my profile</button>' +
    '  </div>' +
    '  <div class="hint" id="builder-src-note"></div>' +
    '  <iframe id="builder-preview" class="preview-frame mt-8" sandbox=""></iframe>' +
    '  <div class="row mt-8" style="gap:6px">' +
    '    <button class="btn btn-primary btn-sm" id="builder-pdf" style="flex:1">Export PDF (print)</button>' +
    '    <button class="btn btn-outline btn-sm" id="builder-docx" style="flex:1">Download .docx</button>' +
    '  </div>' +
    '</div>';

  const preview = container.querySelector('#builder-preview');
  const srcNote = container.querySelector('#builder-src-note');

  function renderPreview() {
    const src = ctx.state.profile || DEMO_PROFILE;
    const name = ctx.state.profile && ctx.state.profile.basics ? ctx.state.profile.basics.name : '';
    srcNote.textContent = ctx.state.profile
      ? 'Previewing ' + (name || 'your profile') + ' in the ' + labelOf(templateId) + ' template.'
      : 'Previewing the demo profile in the ' + labelOf(templateId) + ' template.';
    preview.srcdoc = renderTemplate(src, templateId);
  }

  function labelOf(id) {
    const t = TEMPLATES.find((x) => x.id === id);
    return t ? t.name : id;
  }

  function renderThumbs() {
    const src = ctx.state.profile || DEMO_PROFILE;
    TEMPLATES.forEach((t) => {
      const frame = container.querySelector('[data-thumb="' + t.id + '"]');
      if (frame) frame.srcdoc = renderTemplate(src, t.id);
    });
  }

  container.querySelectorAll('[data-tpl]').forEach((card) => {
    card.addEventListener('click', () => {
      templateId = card.dataset.tpl;
      container.querySelectorAll('[data-tpl]').forEach((c) => c.classList.toggle('active', c.dataset.tpl === templateId));
      renderPreview();
    });
  });

  container.querySelector('#builder-refresh').addEventListener('click', async () => {
    try {
      await ctx.refresh();
      renderThumbs();
      renderPreview();
      ctx.toast(
        ctx.state.profile ? 'Preview refreshed from your profile.' : 'Still no profile \u2014 import one in the Resume tab first.',
        ctx.state.profile ? 'success' : 'info'
      );
    } catch (err) {
      ctx.toast('Refresh failed: ' + err.message, 'error');
    }
  });

  container.querySelector('#builder-pdf').addEventListener('click', (ev) => {
    ctx.setBusy(ev.currentTarget, exportVia(ctx, { type: 'EXPORT_PDF' }, 'PDF print view'));
  });

  container.querySelector('#builder-docx').addEventListener('click', (ev) => {
    ctx.setBusy(ev.currentTarget, exportVia(ctx, { type: 'EXPORT_DOCX' }, '.docx download'));
  });

  const gotoResume = container.querySelector('#builder-goto-resume');
  if (gotoResume) gotoResume.addEventListener('click', () => ctx.navigate('resume'));

  renderThumbs();
  renderPreview();
}

async function exportVia(ctx, message, what) {
  try {
    await ctx.sendMessage(message); // no sessionId -> SW exports the current profile
    ctx.toast(what + ' requested \u2014 check your downloads.', 'success');
  } catch (err) {
    ctx.toast('Export failed: ' + err.message, 'error');
  }
}
