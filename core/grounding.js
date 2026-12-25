// ApplyPilot — core/grounding.js
// Source attribution ("grounding") for tailor edits: every edit gains a
// source chip pointing at the real resume item it came from, and edits that
// introduce metrics not present in the original resume are flagged for
// verification. Pure logic module: no chrome.*, no DOM.

// ---------------------------------------------------------------------------
// addSources
// ---------------------------------------------------------------------------

/**
 * Resolve every edit's provenance from the profile via edit.bulletId/expId.
 * @param {Array} edits tailor-engine style edits
 * @param {object} profile resume model
 * @returns {Array} shallow copies of edits, each gaining
 *   source: {kind:"bullet"|"skills"|"project"|"certification"|"summary",
 *            ref:"Backend Intern · bullet #2"}
 */
export function addSources(edits, profile) {
  const list = Array.isArray(edits) ? edits : [];
  const p = profile && typeof profile === 'object' ? profile : {};
  const exps = Array.isArray(p.experience) ? p.experience : [];
  const projects = Array.isArray(p.projects) ? p.projects : [];
  const certs = Array.isArray(p.certifications) ? p.certifications : [];
  const newText = (e) => (typeof e.newText === 'string' ? e.newText : '');

  const findExp = (id) => exps.find((e) => e && e.id === id) || null;

  const bulletRef = (exp, bulletId) => {
    const bullets = Array.isArray(exp.bullets) ? exp.bullets : [];
    const idx = bullets.findIndex((b) => b && b.id === bulletId);
    const n = idx >= 0 ? idx + 1 : '?';
    return { kind: 'bullet', ref: `${exp.role || 'Role'} · bullet #${n}` };
  };

  return list.map((edit) => {
    const e = edit || {};
    const exp = findExp(e.expId);
    let source;

    switch (e.type) {
      case 'rewrite':
      case 'add-keyword': {
        if (e.bulletId && exp) {
          source = bulletRef(exp, e.bulletId);
        } else {
          source = { kind: 'skills', ref: 'Skills line' };
        }
        break;
      }
      case 'summary': {
        source = exp
          ? { kind: 'summary', ref: `${exp.role || 'Role'} · role summary` }
          : { kind: 'summary', ref: 'Profile summary' };
        break;
      }
      case 'new-bullet': {
        // new-bullet edits are only synthesized from real projects or
        // certifications — resolve which one by name mention.
        const text = newText(e);
        const proj = projects.find((pr) => pr && pr.name && text.includes(pr.name));
        if (proj) {
          source = { kind: 'project', ref: `${proj.name} · project` };
        } else {
          const cert = certs.find((c) => c && c.name && text.includes(c.name));
          if (cert) {
            source = { kind: 'certification', ref: `${cert.name} · certification` };
          } else if (exp) {
            source = { kind: 'bullet', ref: `${exp.role || 'Role'} · new bullet` };
          } else {
            source = { kind: 'skills', ref: 'Skills line' };
          }
        }
        break;
      }
      default: {
        source = exp
          ? { kind: 'bullet', ref: `${exp.role || 'Role'} · bullet` }
          : { kind: 'skills', ref: 'Profile' };
      }
    }

    return { ...e, source };
  });
}

// ---------------------------------------------------------------------------
// needsVerification
// ---------------------------------------------------------------------------

/** Extract metric tokens: numbers, percents, currency amounts, 50k style. */
const METRIC_RE = /[$₹€£]?\s*\d+(?:\.\d+)?\s*[kK%+]?/g;

function metricTokens(text) {
  const out = [];
  const re = new RegExp(METRIC_RE.source, 'g');
  let m;
  while ((m = re.exec(String(text ?? ''))) !== null) {
    const raw = m[0].trim();
    const numM = raw.match(/\d+(?:\.\d+)?/);
    if (!numM) continue;
    let value = parseFloat(numM[0]);
    if (/[kK]$/.test(raw)) value *= 1000;
    out.push({ raw, value });
  }
  return out;
}

/**
 * True when newText contains a number/percent/metric that appears in NONE of
 * the provided original texts (as a raw token or as a parsed value). Such
 * metrics must be confirmed by the user before keeping the edit.
 * @param {string} newText the edit's new text
 * @param {string|string[]} originalTexts the edit's oldText + any other
 *   original resume text (bullet texts, summary, skills, ...)
 * @returns {boolean}
 */
export function needsVerification(newText, originalTexts) {
  const originals = (Array.isArray(originalTexts) ? originalTexts : [originalTexts])
    .map((t) => String(t ?? ''));
  const newTokens = metricTokens(newText);
  if (!newTokens.length) return false;

  const oldTokens = [];
  for (const o of originals) oldTokens.push(...metricTokens(o));

  for (const nt of newTokens) {
    const rawPresent = originals.some((o) => o.includes(nt.raw));
    const valuePresent = oldTokens.some((ot) => Math.abs(ot.value - nt.value) < 1e-9);
    if (!rawPresent && !valuePresent) return true;
  }
  return false;
}
