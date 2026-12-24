// ApplyPilot — core/jd-analyzer.js
// Deterministic job-description analysis: title, company, weighted keywords,
// taxonomy skills, seniority, word count. Pure logic (no chrome.*, no DOM).
//
// Determinism: fixed iteration order, stable tie-breaks (weight desc, then
// alphabetical term), no randomness anywhere.

import { SKILL_TAXONOMY, resolveSkill } from './keywords.js';

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'for', 'from',
  'has', 'have', 'in', 'is', 'it', 'its', 'of', 'on', 'or', 'our', 'the',
  'their', 'they', 'to', 'was', 'we', 'were', 'will', 'with', 'you', 'your',
  'this', 'that', 'these', 'those', 'who', 'what', 'which', 'than', 'then',
  'them', 'there', 'here', 'about', 'into', 'over', 'under', 'more', 'most',
  'other', 'such', 'can', 'may', 'should', 'must', 'shall', 'would', 'could',
  'job', 'role', 'team', 'work', 'working', 'years', 'year', 'experience',
  'looking', 'join', 'us', 'new', 'using', 'use', 'used', 'across', 'within',
  'including', 'also', 'all', 'any', 'each', 'if', 'not', 'do', 'does', 'did',
  'ability', 'strong', 'good', 'great', 'plus', 'etc', 'per', 'via', 'one',
  'two', 'three', 'amp', 'e', 'g', 'non', 'well', 'best', 'able', 'make',
  'making', 'based', 'help', 'helping', 'ensure', 'ensuring', 'support',
  'supporting', 'build', 'building', 'developer', 'engineer', 'company',
  'candidate', 'candidates', 'applicant', 'applicants', 'position', 'please',
  'apply', 'application', 'requirements', 'responsibilities', 'qualifications',
  'preferred', 'required', 'related', 'field', 'degree', 'equivalent'
]);

const SENIORITY_PATTERNS = [
  ['intern', /\bintern(ship)?\b|summer (intern|associate)/i],
  ['junior', /\bjunior\b|\bentry[- ]level\b|\bgraduate\b|\bjr\.?\b/i],
  ['senior', /\bsenior\b|\bsr\.?\b/i],
  ['lead', /\blead(ing)?\b|\bteam lead\b|\bmanager\b|\bmanagement\b|\bhead of\b|\bdirector\b|\bvp\b|\bvice president\b/i],
  ['staff', /\bstaff\b/i],
  ['principal', /\bprincipal\b/i]
];

// Higher rank wins when several level words appear in the body text.
const LEVEL_RANK = { intern: 0, junior: 1, mid: 2, senior: 3, lead: 4, staff: 5, principal: 5 };

const ROLE_TITLE_RE = /\b(?:senior|junior|lead|staff|principal|associate|assistant)?\s*(?:software|frontend|front-end|front end|backend|back-end|full[- ]?stack|web|mobile|ios|android|data|ml|machine learning|devops|site reliability|security|qa|test|test automation|product|project|program|ux|ui|ux\/ui|design|graphic|content|copy|marketing|growth|sales|business|systems)?\s*(?:engineer|developer|architect|analyst|scientist|manager|designer|specialist|consultant|administrator|technician|recruiter|coordinator|associate|strategist|writer|editor|nurse|accountant|lawyer|paralegal|intern)\b/i;

const MONTH_YEAR_RE = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{4}\b|\b(19|20)\d{2}\b/;

/**
 * Clean a single line of boilerplate: bullets, numbering, trailing punctuation,
 * emoji-free plain text.
 */
function cleanLine(line) {
  return line
    .replace(/^[\s•▪◦‣·*\-–—]+/, '')
    .replace(/^\(?\d+[\).:]?\s*/, '')
    .replace(/[#*_`>|]+/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[\s:•,|–—-]+$/g, '')
    .trim();
}

/** True when a line looks like noise for title detection. */
function isNoiseLine(line) {
  if (!line) return true;
  const n = line.toLowerCase();
  return (
    n.length < 4 ||
    n.length > 90 ||
    /^(about|job|apply|we|our|company|location|salary|benefits|what|why|who|requirements?|qualifications?|responsibilities?|the role|role|position|description|overview|summary|skills?|experience|education)\b/.test(n) ||
    n.includes('http://') || n.includes('https://') ||
    n.includes('@') ||
    MONTH_YEAR_RE.test(line) ||
    /^[•]/.test(line)
  );
}

/** Extract a plausible job title from the JD text. */
function extractTitle(jdText) {
  const lines = jdText.split(/\r?\n/).map(cleanLine).filter(Boolean);

  // 1. Explicit "Job Title: X" pattern (first occurrence wins).
  const labelRe = /^(?:job\s*title|position|role|title)\s*[:\-–]\s*(.+)$/i;
  for (const line of lines.slice(0, 40)) {
    const m = line.match(labelRe);
    if (m && m[1].trim()) return m[1].trim().replace(/[.]$/, '');
  }

  // 2. First line that contains a known role word, if it is title-like.
  for (const line of lines.slice(0, 8)) {
    if (!isNoiseLine(line) && ROLE_TITLE_RE.test(line)) {
      return line.replace(/[.]$/, '');
    }
  }

  // 3. First non-noise line at all (JD dumps often start with the title).
  for (const line of lines.slice(0, 6)) {
    if (!isNoiseLine(line)) return line.replace(/[.]$/, '');
  }

  return '';
}

const TITLE_STOP = new Set([
  'about', 'we', 'our', 'the', 'company', 'job', 'role', 'position',
  'requirements', 'qualifications', 'responsibilities', 'description',
  'benefits', 'skills', 'who', 'what', 'why', 'apply', 'opportunity'
]);

/** Clean a company candidate: strip a title embedded in it, validate. */
function cleanCompany(cand, title) {
  if (!cand) return '';
  let t = cand.replace(/[\s:;.]+$/, '').trim();
  // If the candidate merely contains/swallows the job title, cut the title out.
  if (title) {
    const tl = title.toLowerCase();
    if (t.toLowerCase() === tl) return '';
    if (t.toLowerCase().endsWith(tl)) t = t.slice(0, t.length - title.length).trim();
    else if (t.toLowerCase().includes(tl)) t = t.split(title).join(' ').trim();
  }
  if (!t || t.length < 2 || t.length > 60) return '';
  if (TITLE_STOP.has(t.split(/\s+/)[0].toLowerCase())) return '';
  return t.replace(/\s+/g, ' ');
}

/**
 * Guess the hiring company from common JD phrasings. Works line-by-line so
 * the job title on a previous line is not swallowed. Returns '' when unknown.
 */
function extractCompany(jdText, title) {
  const lines = jdText.split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);

  // 1. "About <Company>" section line (with or without a trailing colon).
  for (const line of lines) {
    const m = line.match(/^about\s+(.+)$/i);
    if (!m) continue;
    if (/^(us|the (company|team)|this role)\b/i.test(m[1])) continue;
    const cand = cleanCompany(m[1].split(/\s+(?:is|are|we)\b/i)[0], title);
    if (cand) return cand;
  }

  // 2. "<Company> is hiring / looking for / seeking / recruiting" (line start).
  for (const line of lines) {
    const m = line.match(/^([A-Z][A-Za-z0-9&.'\-]*(?:\s+[A-Z][A-Za-z0-9&.'\-]*){0,3})\s+is\s+(?:hiring|looking for|seeking|recruiting)\b/);
    if (!m) continue;
    const cand = cleanCompany(m[1], title);
    if (cand) return cand;
  }

  // 3. "… at <Company>" anywhere.
  const at = jdText.match(/(?:^|[^A-Za-z])at\s+([A-Z][A-Za-z0-9&.'\-]+(?:\s+[A-Z][A-Za-z0-9&.'\-]+){0,2})\b/);
  if (at) {
    const cand = cleanCompany(at[1], title);
    if (cand) return cand;
  }

  // 4. "Join <Company>" / "Welcome to <Company>".
  const join = jdText.match(/\b(?:join|welcome to)\s+([A-Z][A-Za-z0-9&.'\-]+(?:\s+[A-Z][A-Za-z0-9&.'\-]+){0,2})\b/);
  if (join) {
    const cand = cleanCompany(join[1], title);
    if (cand) return cand;
  }

  return '';
}

/** Escape a string for literal use inside a RegExp. */
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Find every taxonomy skill mentioned in the text.
 * Multi-word skills are matched as literal phrases with word boundaries;
 * single-word skills and aliases are matched token-by-token.
 * Returns canonical names in first-seen order (stable, deterministic).
 */
function extractSkills(text) {
  const found = [];
  const seen = new Set();
  const add = (canonical) => {
    if (!seen.has(canonical)) {
      seen.add(canonical);
      found.push(canonical);
    }
  };

  // 1. Phrase matches for multi-word taxonomy entries (e.g. "Machine Learning").
  for (const skills of Object.values(SKILL_TAXONOMY)) {
    for (const skill of skills) {
      if (skill.includes(' ') || skill.includes('.') || skill.includes('/') || skill.includes('(')) {
        const re = new RegExp('\\b' + escapeRe(skill.replace(/[()]/g, '')) + '\\b', 'i');
        if (re.test(text)) add(skill);
      }
    }
  }

  // 2. Token/alias matches ("js", "k8s", "react", ...).
  const tokens = text.match(/[A-Za-z][A-Za-z+#./_-]*/g) || [];
  for (const token of tokens) {
    const canonical = resolveSkill(token);
    if (canonical) add(canonical);
  }
  return found;
}

/** Count occurrences of a phrase (case-insensitive, word boundaries). */
function countPhrase(text, phrase) {
  const re = new RegExp('\\b' + escapeRe(phrase) + '\\b', 'gi');
  return (text.match(re) || []).length;
}

/** All seniority levels a text snippet mentions. */
function seniorityMentions(s) {
  const found = [];
  for (const [name, re] of SENIORITY_PATTERNS) {
    if (re.test(s)) found.push(name);
  }
  return found;
}

/**
 * Detect seniority: the level named in the TITLE wins; otherwise the highest
 * level mentioned anywhere in the body ("mentoring junior developers" must
 * not downgrade a senior role). Falls back to "X+ years" heuristics, then 'mid'.
 */
function detectSeniority(text, title) {
  const titleHits = seniorityMentions(String(title || ''));
  if (titleHits.length) {
    return titleHits.reduce((best, name) =>
      (LEVEL_RANK[name] ?? 2) > (LEVEL_RANK[best] ?? 2) ? name : best, titleHits[0]);
  }
  const bodyHits = seniorityMentions(text);
  if (bodyHits.length) {
    return bodyHits.reduce((best, name) =>
      (LEVEL_RANK[name] ?? 2) > (LEVEL_RANK[best] ?? 2) ? name : best, bodyHits[0]);
  }
  // "X+ years" heuristics: 0-1 intern/junior, 2-4 mid, 5-7 senior, 8+ lead.
  const yearsM = text.match(/\b(\d{1,2})\s*\+?\s*(?:-|to)?\s*\d{0,2}\s*\+?\s*years?\b/i);
  if (yearsM) {
    const y = parseInt(yearsM[1], 10);
    if (y >= 8) return 'lead';
    if (y >= 5) return 'senior';
    if (y >= 2) return 'mid';
    return 'junior';
  }
  return 'mid';
}

/**
 * Analyze a job description.
 * @param {string} jdText raw JD text
 * @returns {{title:string, company:string, keywords:{term:string,weight:number}[],
 *            skills:string[], seniority:string, wordCount:number}}
 */
export function analyzeJD(jdText) {
  const raw = typeof jdText === 'string' ? jdText : '';
  const text = raw.replace(/\r\n/g, '\n');
  const lower = text.toLowerCase();

  const title = extractTitle(text);
  const company = extractCompany(text, title);
  const skills = extractSkills(lower);

  // --- Keyword extraction: weighted frequency -------------------------------
  // Skills found in the text get weight = occurrences * 3 (strong signal).
  // Non-stopword unigrams get weight = occurrences; bigrams occurrences * 1.5.
  const counts = new Map(); // term -> weight
  const bump = (term, w) => counts.set(term, (counts.get(term) || 0) + w);

  for (const skill of skills) {
    bump(skill.toLowerCase(), countPhrase(lower, skill) * 3);
  }

  const tokens = lower.match(/[a-z][a-z+#./_-]{1,}/g) || [];
  const unigramCounts = new Map();
  for (const t of tokens) {
    if (STOPWORDS.has(t) || t.length < 3) continue;
    unigramCounts.set(t, (unigramCounts.get(t) || 0) + 1);
  }
  for (const [t, c] of unigramCounts) bump(t, c);

  for (let i = 0; i + 1 < tokens.length; i++) {
    const a = tokens[i];
    const b = tokens[i + 1];
    if (STOPWORDS.has(a) || STOPWORDS.has(b) || a.length < 3 || b.length < 3) continue;
    bump(a + ' ' + b, 1.5);
  }

  // Deterministic ordering: weight desc, then term asc.
  const keywords = Array.from(counts.entries())
    .map(([term, weight]) => ({ term, weight: Math.round(weight * 100) / 100 }))
    .sort((x, y) => y.weight - x.weight || (x.term < y.term ? -1 : x.term > y.term ? 1 : 0))
    .slice(0, 15);

  const wordCount = (raw.match(/\S+/g) || []).length;

  return {
    title,
    company,
    keywords,
    skills,
    seniority: detectSeniority(text, title),
    wordCount
  };
}
