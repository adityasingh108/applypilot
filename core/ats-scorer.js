// ApplyPilot — core/ats-scorer.js
// ATS (Applicant Tracking System) resume scoring: 0-100 with a weighted
// breakdown, human-readable issues and optional one-click fixes.
// Pure logic module: no chrome.* APIs, no DOM access.
//
// Breakdown weights: contact 20, headings 15, keywords 25, bullets 25,
// format 15. Fixes never fabricate facts: they only clean, split or rephrase
// content that already exists in the profile.

import { normalizeProfile, serializeResumeText } from './resume-model.js';
import { isKnownSkill, resolveSkill } from './keywords.js';
import { strengthenVerb } from './tailor-engine.js';

const WEAK_STARTS = [
  'worked', 'helped', 'assisted', 'used', 'utilized', 'made', 'did',
  'handled', 'participated', 'involved', 'responsible', 'was', 'tried',
  'attempted'
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// Phone candidates: a digit run with separators, 9-14 digits total
// (covers US and Indian formats; rejects 4-digit years and date ranges).
const PHONE_CAND_RE = /\+?\d[\d\s().-]{8,16}\d/g;

/** True when the string looks like a real phone number (9-14 digits). */
function looksLikePhone(s) {
  const digits = String(s || '').replace(/\D/g, '');
  return digits.length >= 9 && digits.length <= 14;
}

/** True when a text contains a phone number anywhere. */
function containsPhone(s) {
  return (String(s || '').match(PHONE_CAND_RE) || []).some(looksLikePhone);
}

/** First phone-looking candidate in a text, or ''. */
function findPhoneIn(text) {
  return (String(text || '').match(PHONE_CAND_RE) || []).find(looksLikePhone) || '';
}
const DATE_CLEAN_RE = /\b((jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*'?\d{2,4}|(?:19|20)\d{2}\b)(\s*(?:-|–|—|to)\s*)(present|current|now|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*'?\d{2,4}|(?:19|20)\d{2})/i;

/** Words in a bullet (used for the too-long check). */
function wordCount(text) {
  return (text.match(/\S+/g) || []).length;
}

/** True when the first word of the bullet is a known weak verb. */
function startsWeak(text) {
  const first = (text.match(/^[A-Za-z]+/) || [''])[0].toLowerCase();
  return WEAK_STARTS.includes(first);
}

/** Deep copy helper (fixes must not mutate the caller's profile). */
function copy(profile) {
  return JSON.parse(JSON.stringify(profile));
}

/** All experience bullets flattened. */
function allBullets(profile) {
  return profile.experience.flatMap((e) => e.bullets);
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

/**
 * Score a resume profile for ATS readiness.
 * @param {object} rawProfile profile (any shape; normalized internally)
 * @returns {{score:number, grade:string, issues:Array, breakdown:object}}
 */
export function scoreATS(rawProfile) {
  const p = normalizeProfile(rawProfile);
  const issues = [];

  // --- Contact (20) ---------------------------------------------------------
  let contact = 0;
  if (p.basics.name) contact += 5;
  else {
    issues.push({ id: 'contact-name', severity: 'critical', message: 'No candidate name found. Add your full name at the top of the resume.' });
  }
  if (p.basics.email && EMAIL_RE.test(p.basics.email)) contact += 5;
  else {
    issues.push({ id: 'contact-email', severity: 'critical', message: 'No valid email address found. ATS parsers and recruiters both need it.' });
  }
  if (p.basics.phone && looksLikePhone(p.basics.phone)) contact += 5;
  else {
    issues.push({ id: 'contact-phone', severity: 'warning', message: 'No phone number found. Add one so recruiters can reach you.' });
  }
  if (p.basics.location) contact += 3;
  if (p.basics.links.length) contact += 2;

  // --- Headings (15) ---------------------------------------------------------
  let headings = 0;
  if (p.summary) headings += 3;
  else {
    issues.push({
      id: 'headings-summary', severity: 'warning',
      message: 'No summary section. A short neutral summary helps ATS keyword matching.',
      fix: {
        label: 'Generate summary',
        apply(profile) {
          const np = copy(profile);
          const role = np.experience[0]?.role || 'Professional';
          const skillNames = np.skills.filter((s) => isKnownSkill(s)).slice(0, 4);
          const skillPart = skillNames.length ? ` with experience in ${skillNames.join(', ')}` : '';
          np.summary = `${role}${skillPart}.`;
          if (skillPart) np.summary = `${role}${skillPart}, focused on delivering measurable results.`;
          else np.summary = `${role} with a track record of delivering results.`;
          return np;
        }
      }
    });
  }
  if (p.skills.length) headings += 3;
  else {
    issues.push({ id: 'headings-skills', severity: 'warning', message: 'No skills section. List your core skills so ATS keyword filters can match them.' });
  }
  if (p.experience.length) headings += 6;
  else {
    issues.push({ id: 'headings-experience', severity: 'critical', message: 'No experience entries found. ATS systems expect an EXPERIENCE section with role, company and dates.' });
  }
  if (p.education.length) headings += 3;
  else {
    issues.push({ id: 'headings-education', severity: 'info', message: 'No education section. Add your school and degree if you have one.' });
  }

  // --- Keywords (25) -----------------------------------------------------------
  let keywords = 0;
  const knownSkills = p.skills.filter((s) => isKnownSkill(s));
  keywords += Math.round(Math.min(1, knownSkills.length / 6) * 10);
  const bullets = allBullets(p);
  const bulletsWithKeyword = bullets.filter((b) => {
    // A bullet counts as keyword-bearing when any taxonomy skill is mentioned.
    const words = b.text.match(/[A-Za-z][A-Za-z+#./_-]*/g) || [];
    return words.some((w) => resolveSkill(w) !== null);
  });
  if (bullets.length) {
    keywords += Math.round((bulletsWithKeyword.length / bullets.length) * 15);
  }
  const keywordless = bullets.length - bulletsWithKeyword.length;
  if (keywordless > 0) {
    issues.push({
      id: 'bullets-no-keyword', severity: 'info',
      message: `${keywordless} bullet${keywordless === 1 ? '' : 's'} mention${keywordless === 1 ? 's' : ''} no recognizable skills. Weave relevant technologies or methods into them.`
    });
  }

  // --- Bullets (25) ---------------------------------------------------------------
  let bulletScore = 0;
  if (p.experience.length) {
    const target = p.experience.length * 3;
    bulletScore += Math.round(Math.min(1, bullets.length / target) * 10);
  }
  const weakBullets = bullets.filter((b) => startsWeak(b.text));
  if (bullets.length) {
    bulletScore += Math.round(((bullets.length - weakBullets.length) / bullets.length) * 15);
  }
  if (weakBullets.length) {
    issues.push({
      id: 'weak-verbs', severity: 'warning',
      message: `${weakBullets.length} bullet${weakBullets.length === 1 ? '' : 's'} start${weakBullets.length === 1 ? 's' : ''} with a weak verb (e.g. "worked on", "helped"). Start with strong action verbs instead.`,
      fix: {
        label: 'Strengthen first weak verb',
        apply(profile) {
          const np = copy(profile);
          for (const exp of np.experience) {
            for (const b of exp.bullets) {
              if (startsWeak(b.text)) {
                const t = strengthenVerb(b.text);
                if (t !== b.text) { b.text = t; return np; }
              }
            }
          }
          return np;
        }
      }
    });
  }

  // --- Format (15) ----------------------------------------------------------------
  let format = 15;

  // Merged contact line: name field swallowing email/phone/links (parse artifact).
  const mergedContact = p.basics.name.includes('@') || containsPhone(p.basics.name) ||
    p.basics.name.includes('|') || p.basics.email.includes('|') ||
    p.basics.phone.includes('@');
  if (mergedContact) {
    format -= 5;
    issues.push({
      id: 'format-contact-merged', severity: 'warning',
      message: 'Contact details appear merged into one line (e.g. name containing an email or phone). ATS parsers split on separate lines — split them out.',
      fix: {
        label: 'Split contact fields',
        apply(profile) {
          const np = copy(profile);
          const blob = `${np.basics.name} ${np.basics.email}`;
          const email = (blob.match(/[^\s@|]+@[^\s@|]+\.[^\s@|]{2,}/) || [''])[0];
          const phone = findPhoneIn(blob);
          if (email) np.basics.email = email;
          if (phone) np.basics.phone = phone;
          np.basics.name = np.basics.name
            .replace(/[^\s@|]+@[^\s@|]+\.[^\s@|]{2,}/g, '')
            .replace(PHONE_CAND_RE, ' ')
            .replace(/\|\s*$/, '')
            .replace(/[|,;]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          return np;
        }
      }
    });
  }

  // Too-long bullets (> 40 words).
  const longBullets = bullets.filter((b) => wordCount(b.text) > 40);
  if (longBullets.length) {
    format -= 4;
    issues.push({
      id: 'bullets-too-long', severity: 'info',
      message: `${longBullets.length} bullet${longBullets.length === 1 ? '' : 's'} exceed${longBullets.length === 1 ? 's' : ''} 40 words. Trim them to one achievement per line.`
    });
  }

  // Malformed experience heading lines (dates/roles in wrong fields).
  const malformedEntries = p.experience.filter((e) =>
    DATE_CLEAN_RE.test(e.company) || DATE_CLEAN_RE.test(e.role) ||
    (!e.company && !e.role) ||
    (e.start && !e.role)
  );
  if (malformedEntries.length) {
    format -= 3;
    issues.push({
      id: 'format-headings', severity: 'warning',
      message: `${malformedEntries.length} experience entr${malformedEntries.length === 1 ? 'y has' : 'ies have'} malformed heading lines (dates inside role/company or empty fields), which serialize badly for ATS.`,
      fix: {
        label: 'Normalize headings',
        apply(profile) {
          const np = copy(profile);
          for (const e of np.experience) {
            for (const field of ['role', 'company']) {
              const d = e[field].match(DATE_CLEAN_RE);
              if (d) {
                if (!e.start || !e.end) {
                  const parts = d[0].split(/\s*(?:-|–|—|to)\s*/i);
                  if (!e.start && parts[0]) e.start = parts[0].trim();
                  if (!e.end && parts[1]) e.end = parts[1].trim();
                }
                e[field] = e[field].replace(d[0], ' ').replace(/\s+/g, ' ').trim();
              }
            }
            e.role = e.role.replace(/^[\s—–|,;:.\-]+|[\s—–|,;:.\-]+$/g, '');
            e.company = e.company.replace(/^[\s—–|,;:.\-]+|[\s—–|,;:.\-]+$/g, '');
          }
          return np;
        }
      }
    });
  }

  const breakdown = { contact, headings, keywords, bullets: bulletScore, format: Math.max(0, format) };
  const score = Math.max(
    0,
    Math.min(100, breakdown.contact + breakdown.headings + breakdown.keywords + breakdown.bullets + breakdown.format)
  );
  const grade = score >= 90 ? 'Excellent' : score >= 75 ? 'Good' : score >= 50 ? 'Fair' : 'Needs work';

  return { score, grade, issues, breakdown };
}

// ---------------------------------------------------------------------------
// projectedScore
// ---------------------------------------------------------------------------

/**
 * Score the profile as it would look AFTER the given issue fixes are applied.
 * Fixes are applied in-memory to a copy; the input profile is never mutated.
 * @param {object} profile resume model
 * @param {string[]} issueIdsFixed ids of issues whose fix should be applied
 * @returns {number} projected 0-100 score
 */
export function projectedScore(profile, issueIdsFixed) {
  const ids = new Set(Array.isArray(issueIdsFixed) ? issueIdsFixed : []);
  if (!ids.size) return scoreATS(profile).score;

  let current = copy(normalizeProfile(profile));
  const { issues } = scoreATS(current);
  for (const issue of issues) {
    if (ids.has(issue.id) && issue.fix) {
      current = normalizeProfile(issue.fix.apply(current));
    }
  }
  return scoreATS(current).score;
}

// Re-export for convenience so the service worker can serialize consistently.
export { serializeResumeText };
