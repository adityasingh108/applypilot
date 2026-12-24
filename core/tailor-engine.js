// ApplyPilot — core/tailor-engine.js
// The local, heuristic resume-tailoring engine. Pure logic: no chrome.*, no DOM.
//
// ============================ SAFETY RULES ================================
// This engine REWRITES, it never FABRICATES. Concretely:
//   1. NEVER invent employers, job titles, dates, credentials, metrics,
//      numbers, tools or outcomes that are not already in the profile.
//   2. A "rewrite" edit only reorders words that already exist in the bullet
//      (leading with a JD keyword the bullet already mentions) and swaps a
//      weak verb for a stronger one. Facts are untouched.
//   3. An "add-keyword" edit may only introduce a JD skill that is ALREADY
//      listed in profile.skills — i.e. something the candidate claims.
//   4. A "new-bullet" edit may only surface an existing profile project or
//      certification; it never invents an achievement.
//   5. Role "summary" edits only name the role's domain and JD keywords that
//      genuinely appear inside that role's bullets.
// If the profile gives us nothing to work with, we return no edits — a thin
// honest resume beats a thick fake one.
// ==========================================================================

import { analyzeJD } from './jd-analyzer.js';
import { resolveSkill } from './keywords.js';

// Weak leading phrase -> strong replacement. Applied only at bullet start.
const VERB_STRENGTH = [
  [/^was\s+responsible\s+for\s+/i, 'Owned '],
  [/^responsible\s+for\s+/i, 'Owned '],
  [/^worked\s+on\s+building\s+/i, 'Built '],
  [/^worked\s+on\s+/i, 'Engineered '],
  [/^worked\s+with\s+/i, 'Leveraged '],
  [/^worked\s+/i, 'Engineered '],
  [/^helped\s+(?:cut|reduce|lower)\s+/i, 'Reduced '],
  [/^helped\s+(?:increase|improve|grow|raise)\s+/i, 'Improved '],
  [/^helped\s+(?:build|create|make|launch|deliver|migrate|design|write)\s+/i, 'Built '],
  [/^helped\s+(?:with\s+)?/i, 'Drove '],
  [/^assisted\s+(?:with\s+)?/i, 'Drove '],
  [/^participated\s+in\s+/i, 'Drove '],
  [/^involved\s+in\s+/i, 'Contributed to '],
  [/^was\s+part\s+of\s+(?:the\s+)?(?:team|group|effort)\s+/i, 'Drove '],
  [/^used\s+/i, 'Applied '],
  [/^utilized\s+/i, 'Applied '],
  [/^made\s+/i, 'Built '],
  [/^did\s+/i, 'Executed '],
  [/^handled\s+/i, 'Managed '],
  [/^did\s+testing\s+/i, 'Tested ']
];

/** Replace a weak leading verb phrase with a stronger one. */
export function strengthenVerb(text) {
  for (const [re, strong] of VERB_STRENGTH) {
    if (re.test(text)) {
      return text.replace(re, strong);
    }
  }
  return text;
}

/** Escape a string for literal use inside a RegExp. */
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Word-boundary, case-insensitive "text mentions skill" test. */
function mentionsSkill(text, skill) {
  const plain = skill.replace(/[()]/g, '');
  const re = new RegExp('(^|[^A-Za-z0-9+#])' + escapeRe(plain) + '($|[^A-Za-z0-9+#])', 'i');
  return re.test(text);
}

/** All JD skills a given text mentions, in the order JD weight ranks them. */
function jdSkillsInText(text, jdSkillsRanked) {
  return jdSkillsRanked.filter((s) => mentionsSkill(text, s.skill));
}

/** True when the bullet already leads with the keyword (no rewrite value). */
function leadsWithSkill(text, skill) {
  const first = text.slice(0, skill.length + 1).toLowerCase();
  return first.startsWith(skill.toLowerCase() + ' ') || first === skill.toLowerCase();
}

/** Strip a trailing period for clause splicing. */
function stripTerminal(text) {
  return text.replace(/\s*[.;]\s*$/, '');
}

let editCounter = 0;
function nextEditId() {
  editCounter += 1;
  return 'e' + editCounter;
}

/**
 * Tailor a profile to a job description.
 * @param {object} profile normalized resume model
 * @param {string} jdText  raw job description text
 * @returns {{edits: Array, tailoredResume: object}}
 *   edits: [{id, bulletId, expId, type, oldText, newText, status:'pending'}]
 *   tailoredResume: deep copy with kept+pending edits applied.
 */
export function tailorResume(profile, jdText) {
  editCounter = 0;
  const p = JSON.parse(JSON.stringify(profile));
  const analysis = analyzeJD(jdText);

  // Rank JD skills by keyword weight (desc), tie-break alphabetically.
  const weightOf = new Map(analysis.keywords.map((k) => [k.term, k.weight]));
  const jdSkillsRanked = analysis.skills
    .map((skill) => ({ skill, weight: weightOf.get(skill.toLowerCase()) ?? 1 }))
    .sort((a, b) => b.weight - a.weight || (a.skill < b.skill ? -1 : 1));

  const edits = [];
  // Bullet id -> text AFTER a rewrite edit (so later add-keyword edits chain
  // from the rewritten text instead of reverting the rewrite).
  const rewritten = new Map();

  // --- 1. Rewrite edits: bullets that already support a JD keyword ---------
  // (JD skill NOT in any bullet but present in profile.skills) --------------
  const bulletsWithSkill = new Set();
  for (const exp of p.experience) {
    for (const b of exp.bullets) {
      for (const { skill } of jdSkillsRanked) {
        if (mentionsSkill(b.text, skill)) {
          bulletsWithSkill.add(skill);
          if (!leadsWithSkill(b.text, skill)) {
            const strengthened = strengthenVerb(b.text);
            const newText = `${skill} — ${strengthened.charAt(0).toUpperCase() + strengthened.slice(1)}`;
            if (newText !== b.text) {
              rewritten.set(b.id, newText);
              edits.push({
                id: nextEditId(), bulletId: b.id, expId: exp.id,
                type: 'rewrite', oldText: b.text, newText, status: 'pending'
              });
            }
            break; // one rewrite per bullet (its strongest supported keyword)
          }
        }
      }
    }
  }

  // --- 2. Per-role summary edits --------------------------------------------
  for (const exp of p.experience) {
    const allText = exp.bullets.map((b) => b.text).join(' ');
    const kwsInRole = jdSkillsInText(allText, jdSkillsRanked)
      .slice(0, 3)
      .map((s) => s.skill);
    if (!kwsInRole.length) continue;
    const domain = exp.role || 'Professional';
    const newText = `${domain} with hands-on experience in ${kwsInRole.join(', ')}.`;
    edits.push({
      id: nextEditId(), bulletId: null, expId: exp.id,
      type: 'summary', oldText: '', newText, status: 'pending'
    });
  }

  // --- 3. add-keyword edits: JD skills claimed in profile.skills ------------
  // but never mentioned in any bullet ---------------------------------------
  const profileSkillCanons = new Set(
    p.skills.map((s) => resolveSkill(s)).filter(Boolean)
  );
  const missingSkills = jdSkillsRanked
    .filter(({ skill }) => !bulletsWithSkill.has(skill) && profileSkillCanons.has(skill))
    .map((s) => s.skill);

  // The "most relevant" role = the one whose bullets mention most JD skills;
  // ties broken by order in the profile (deterministic).
  let relevantExp = null;
  let bestOverlap = -1;
  for (const exp of p.experience) {
    const overlap = jdSkillsInText(exp.bullets.map((b) => b.text).join(' '), jdSkillsRanked).length;
    if (overlap > bestOverlap) { bestOverlap = overlap; relevantExp = exp; }
  }

  // Distribute add-keyword edits across the most relevant role's bullets
  // (round-robin) so one bullet does not accumulate every keyword. Chained
  // working text keeps successive edits consistent when applied in order.
  const workingText = new Map(); // bulletId -> current text (as edits accrue)
  let ki = 0;
  for (const skill of missingSkills) {
    if (relevantExp && relevantExp.bullets.length) {
      const target = relevantExp.bullets[ki % relevantExp.bullets.length];
      ki += 1;
      const base = workingText.get(target.id) ?? rewritten.get(target.id) ?? target.text;
      if (mentionsSkill(base, skill)) continue;
      const newText = `${stripTerminal(base).charAt(0).toUpperCase()}${stripTerminal(base).slice(1)}, leveraging ${skill}.`;
      workingText.set(target.id, newText);
      edits.push({
        id: nextEditId(), bulletId: target.id, expId: relevantExp.id,
        type: 'add-keyword', oldText: base, newText, status: 'pending'
      });
    } else if (p.skills.length) {
      // No usable bullet: propose a skills-line addition instead.
      const oldText = p.skills.join(', ');
      const newText = p.skills.includes(skill) ? oldText : [...p.skills, skill].join(', ');
      edits.push({
        id: nextEditId(), bulletId: null, expId: null,
        type: 'add-keyword', oldText, newText, status: 'pending'
      });
    }
  }

  // --- 4. new-bullet edits: only from real profile projects / certifications
  for (const { skill } of jdSkillsRanked) {
    for (const project of p.projects) {
      const projectText = `${project.name} ${project.description || ''}`;
      if (mentionsSkill(projectText, skill) && !bulletsWithSkill.has(skill)) {
        // No skill suffix when the description already names it.
        const suffix = mentionsSkill(project.description || '', skill) ? '' : ` (${skill})`;
        const newText = `Built ${project.name}${project.description ? ` — ${stripTerminal(project.description)}` : ''}${suffix}.`;
        if (relevantExp) {
          edits.push({
            id: nextEditId(), bulletId: null, expId: relevantExp.id,
            type: 'new-bullet', oldText: '', newText, status: 'pending'
          });
        }
        bulletsWithSkill.add(skill);
        break; // one new-bullet per JD skill
      }
    }
  }
  for (const { skill } of jdSkillsRanked) {
    for (const cert of p.certifications) {
      const certText = `${cert.name} ${cert.issuer || ''}`;
      if (mentionsSkill(certText, skill) && !bulletsWithSkill.has(skill)) {
        const newText = `Certified: ${cert.name}${cert.issuer ? ` (${cert.issuer})` : ''}${cert.year ? `, ${cert.year}` : ''}.`;
        if (relevantExp) {
          edits.push({
            id: nextEditId(), bulletId: null, expId: relevantExp.id,
            type: 'new-bullet', oldText: '', newText, status: 'pending'
          });
        }
        bulletsWithSkill.add(skill);
        break;
      }
    }
  }

  // --- 5. Apply kept + pending edits to produce tailoredResume --------------
  // (dismissed edits are excluded later by the service worker at render time,
  //  but the contract's tailoredResume includes pending edits by default.)
  const tailored = JSON.parse(JSON.stringify(p));
  for (const edit of edits) {
    applyEdit(tailored, edit);
  }
  return { edits, tailoredResume: tailored };
}

/**
 * Mutate `profile` by applying one edit (pending or kept semantics).
 * Exported so the service worker can re-apply kept/pending edits after the
 * user changes an edit's status.
 */
export function applyEdit(profile, edit) {
  const exp = profile.experience.find((e) => e.id === edit.expId);
  switch (edit.type) {
    case 'rewrite': {
      if (!exp) return;
      const bullet = exp.bullets.find((b) => b.id === edit.bulletId);
      if (bullet) bullet.text = edit.newText;
      return;
    }
    case 'add-keyword': {
      if (edit.bulletId && exp) {
        const bullet = exp.bullets.find((b) => b.id === edit.bulletId);
        if (!bullet) return;
        if (bullet.text === edit.oldText) {
          bullet.text = edit.newText;
          return;
        }
        // The bullet changed since this edit was computed (e.g. an upstream
        // rewrite was dismissed). Append only the clause this edit adds, so
        // a dismissed upstream edit cannot leak back in through the chain.
        const m = edit.newText.match(/, leveraging (.+)\.$/);
        if (m && !mentionsSkill(bullet.text, m[1])) {
          bullet.text = `${stripTerminal(bullet.text)}, leveraging ${m[1]}.`;
        }
        return;
      }
      // Skills-line addition: append any newly introduced skill names.
      const oldParts = edit.oldText ? edit.oldText.split(',').map((s) => s.trim().toLowerCase()) : [];
      for (const part of edit.newText.split(',')) {
        const t = part.trim();
        if (t && !oldParts.includes(t.toLowerCase()) && !profile.skills.some((s) => s.toLowerCase() === t.toLowerCase())) {
          profile.skills.push(t);
        }
      }
      return;
    }
    case 'summary': {
      if (!exp) return;
      const existing = exp.bullets.find((b) => b.text === edit.newText);
      if (!existing) exp.bullets.unshift({ id: `s-${edit.id}`, text: edit.newText });
      return;
    }
    case 'new-bullet': {
      if (!exp) return;
      const dup = exp.bullets.find((b) => b.text === edit.newText);
      if (!dup) exp.bullets.push({ id: `n-${edit.id}`, text: edit.newText });
      return;
    }
    default:
      return;
  }
}
