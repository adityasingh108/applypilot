/* ============================================================================
   ApplyPilot — ui/templates.js
   Exported signature (per EXTENSION_CONTRACT.md):
     renderTemplate(profile, templateId) -> full HTML document string
   templateId: "clean" | "compact" | "classic" (matches settings.defaultTemplate)
   All templates: single column, standard headings, ATS-friendly text order,
   inline styles only (rendered in an iframe srcdoc or print window).
   ============================================================================ */

function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function contactLine(b) {
  const parts = [b.email, b.phone, b.location].filter(Boolean);
  const links = (b.links || []).map((l) => l.label || l.url).filter(Boolean);
  return parts.concat(links).join(' \u00B7 ');
}

function section(name, inner) {
  if (!inner || !String(inner).replace(/<[^>]*>/g, '').trim()) return '';
  return '<section><h2>' + esc(name) + '</h2>' + inner + '</section>';
}

function renderExperience(profile) {
  if (!profile.experience || !profile.experience.length) return '';
  return profile.experience
    .map((xp) => {
      const dates = [xp.start, xp.end].filter(Boolean).join(' \u2013 ');
      const place = [xp.company, xp.location].filter(Boolean).join(', ');
      const bullets = (xp.bullets || [])
        .map((b) => '<li>' + esc(b.text || '') + '</li>')
        .join('');
      return (
        '<div class="item">' +
        '<div class="item-head"><span class="role">' + esc(xp.role || '') + '</span>' +
        (dates ? '<span class="dates">' + esc(dates) + '</span>' : '') + '</div>' +
        (place ? '<div class="place">' + esc(place) + '</div>' : '') +
        (bullets ? '<ul>' + bullets + '</ul>' : '') +
        '</div>'
      );
    })
    .join('');
}

function renderEducation(profile) {
  if (!profile.education || !profile.education.length) return '';
  return profile.education
    .map((ed) => {
      const what = [ed.degree, ed.field].filter(Boolean).join(', ');
      const dates = [ed.start, ed.end].filter(Boolean).join(' \u2013 ');
      return (
        '<div class="item">' +
        '<div class="item-head"><span class="role">' + esc(ed.school || '') + '</span>' +
        (dates ? '<span class="dates">' + esc(dates) + '</span>' : '') + '</div>' +
        (what ? '<div class="place">' + esc(what) + '</div>' : '') +
        '</div>'
      );
    })
    .join('');
}

function renderProjects(profile) {
  if (!profile.projects || !profile.projects.length) return '';
  return profile.projects
    .map((p) =>
      '<div class="item"><div class="item-head"><span class="role">' + esc(p.name || '') +
      '</span></div>' + (p.description ? '<div class="place">' + esc(p.description) + '</div>' : '') + '</div>'
    )
    .join('');
}

function renderCerts(profile) {
  if (!profile.certifications || !profile.certifications.length) return '';
  return '<ul>' + profile.certifications
    .map((c) =>
      '<li>' + esc(c.name || '') +
      (c.issuer ? ' \u2014 ' + esc(c.issuer) : '') +
      (c.year ? ' (' + esc(c.year) + ')' : '') + '</li>'
    )
    .join('') + '</ul>';
}

function docShell(title, css, body) {
  return (
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
    '<title>' + esc(title) + '</title><style>' + css + '</style></head>' +
    '<body>' + body + '</body></html>'
  );
}

function commonBody(profile, cls) {
  const b = profile.basics || {};
  const name = esc(b.name || 'Your Name');
  const contact = esc(contactLine(b));
  return (
    '<div class="page ' + cls + '">' +
    '<header><h1>' + name + '</h1>' + (contact ? '<p class="contact">' + contact + '</p>' : '') + '</header>' +
    section('Summary', profile.summary ? '<p class="summary">' + esc(profile.summary) + '</p>' : '') +
    section('Skills', (profile.skills || []).length ? '<p class="skills">' + (profile.skills || []).map(esc).join(' \u00B7 ') + '</p>' : '') +
    section('Experience', renderExperience(profile)) +
    section('Education', renderEducation(profile)) +
    section('Projects', renderProjects(profile)) +
    section('Certifications', renderCerts(profile)) +
    '</div>'
  );
}

/* ---------- Template: clean ---------- */
const CSS_CLEAN = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
         color: #1e293b; font-size: 13px; line-height: 1.5; background: #fff; }
  .page { max-width: 720px; margin: 0 auto; padding: 40px 44px; }
  h1 { font-size: 26px; font-weight: 800; color: #0f172a; letter-spacing: -0.01em; }
  .contact { color: #64748b; font-size: 12px; margin-top: 3px; }
  header { margin-bottom: 22px; padding-bottom: 14px; border-bottom: 2px solid #2563eb; }
  h2 { font-size: 12px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.09em;
       color: #2563eb; margin: 20px 0 8px; }
  .summary { color: #334155; }
  .skills { color: #334155; font-weight: 500; }
  .item { margin-bottom: 12px; }
  .item-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
  .role { font-size: 14px; font-weight: 700; color: #0f172a; }
  .dates { font-size: 11.5px; color: #64748b; white-space: nowrap; }
  .place { font-size: 12.5px; color: #475569; margin: 1px 0 3px; font-weight: 500; }
  ul { padding-left: 17px; margin-top: 2px; }
  li { margin-bottom: 2px; color: #334155; }
  @media print { .page { padding: 0; } }
`;

/* ---------- Template: compact ---------- */
const CSS_COMPACT = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
         color: #111827; font-size: 11.5px; line-height: 1.38; background: #fff; }
  .page { max-width: 720px; margin: 0 auto; padding: 30px 36px; }
  h1 { font-size: 20px; font-weight: 800; color: #111827; display: inline; }
  .contact { color: #4b5563; font-size: 10.5px; margin-top: 2px; }
  header { margin-bottom: 12px; padding-bottom: 8px; border-bottom: 1px solid #2563eb; }
  h2 { font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em;
       color: #1d4ed8; margin: 13px 0 5px; border-bottom: 1px solid #e5e7eb; padding-bottom: 2px; }
  .summary, .skills { color: #1f2937; }
  .skills { font-weight: 500; }
  .item { margin-bottom: 8px; }
  .item-head { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; }
  .role { font-size: 12px; font-weight: 700; color: #111827; }
  .dates { font-size: 10px; color: #6b7280; white-space: nowrap; }
  .place { font-size: 11px; color: #374151; margin: 0 0 2px; font-weight: 500; }
  ul { padding-left: 15px; margin-top: 1px; }
  li { margin-bottom: 1px; color: #1f2937; }
  @media print { .page { padding: 0; } }
`;

/* ---------- Template: classic ---------- */
const CSS_CLASSIC = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: Georgia, "Times New Roman", serif; color: #1a1a1a;
         font-size: 13px; line-height: 1.5; background: #fff; }
  .page { max-width: 700px; margin: 0 auto; padding: 42px 48px; }
  header { text-align: center; margin-bottom: 20px; }
  h1 { font-size: 24px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; }
  .contact { font-size: 11.5px; color: #444; margin-top: 4px; }
  h2 { font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.12em;
       text-align: center; margin: 20px 0 8px; }
  h2::before, h2::after { content: " \u2014 "; color: #666; }
  .summary, .skills { text-align: justify; color: #222; }
  .skills { font-style: italic; }
  .item { margin-bottom: 12px; }
  .item-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
  .role { font-size: 13.5px; font-weight: 700; font-style: italic; }
  .dates { font-size: 11px; color: #555; white-space: nowrap; }
  .place { font-size: 12.5px; margin: 1px 0 3px; }
  ul { padding-left: 18px; margin-top: 2px; }
  li { margin-bottom: 2px; }
  @media print { .page { padding: 0; } }
`;

/**
 * renderTemplate(profile, templateId) -> HTML string.
 * Unknown template ids fall back to "clean".
 */
export function renderTemplate(profile, templateId) {
  const p = profile || {};
  const name = (p.basics && p.basics.name) || 'Resume';
  switch (templateId) {
    case 'compact':
      return docShell(name, CSS_COMPACT, commonBody(p, 'compact'));
    case 'classic':
      return docShell(name, CSS_CLASSIC, commonBody(p, 'classic'));
    case 'clean':
    default:
      return docShell(name, CSS_CLEAN, commonBody(p, 'clean'));
  }
}

export const TEMPLATE_IDS = ['clean', 'compact', 'classic'];
