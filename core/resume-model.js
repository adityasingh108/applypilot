// ApplyPilot — core/resume-model.js
// Resume JSON model utilities: normalization, plain-text parsing, serialization
// and diffing. Pure logic module: no chrome.* APIs, no DOM access.
//
// Profile shape (contract):
// {
//   basics: { name, email, phone, location, links: [{label, url}] },
//   summary: string,
//   skills: [string],
//   experience: [{ id, company, role, location, start, end,
//                  bullets: [{ id, text }] }],
//   education:  [{ id, school, degree, field, start, end }],
//   projects:   [{ id, name, description }],
//   certifications: [{ id, name, issuer, year }]
// }

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let idCounter = 0;
/** Generate a stable-ish unique id for entities parsed without one. */
function genId(prefix) {
  idCounter += 1;
  return prefix + '-x' + idCounter;
}

function clean(v) {
  return typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

// ---------------------------------------------------------------------------
// normalizeProfile
// ---------------------------------------------------------------------------

/**
 * Bring any (possibly partial / messy) object into a valid profile:
 * fills missing fields with empty defaults, assigns stable ids where absent,
 * trims strings, de-duplicates skills. Never throws.
 */
export function normalizeProfile(raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  const out = {
    basics: {
      name: clean(p.basics?.name),
      email: clean(p.basics?.email),
      phone: clean(p.basics?.phone),
      location: clean(p.basics?.location),
      links: []
    },
    summary: typeof p.summary === 'string' ? p.summary.trim() : '',
    skills: [],
    experience: [],
    education: [],
    projects: [],
    certifications: []
  };

  if (Array.isArray(p.basics?.links)) {
    for (const l of p.basics.links) {
      if (!l || typeof l !== 'object') continue;
      const label = clean(l.label);
      const url = clean(l.url);
      if (label || url) out.basics.links.push({ label, url });
    }
  }

  if (Array.isArray(p.skills)) {
    const seen = new Set();
    for (const s of p.skills) {
      const t = clean(typeof s === 'string' ? s : s?.name);
      if (t) {
        const key = t.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          out.skills.push(t);
        }
      }
    }
  }

  if (Array.isArray(p.experience)) {
    for (const e of p.experience) {
      if (!e || typeof e !== 'object') continue;
      out.experience.push({
        id: clean(e.id) || genId('exp'),
        company: clean(e.company),
        role: clean(e.role),
        location: clean(e.location),
        start: clean(e.start),
        end: clean(e.end),
        bullets: Array.isArray(e.bullets)
          ? e.bullets
              .map((b) => (typeof b === 'string' ? { text: b } : b))
              .filter((b) => b && clean(b.text))
              .map((b) => ({ id: clean(b.id) || genId('b'), text: clean(b.text) }))
          : []
      });
    }
  }

  for (const key of ['education', 'projects', 'certifications']) {
    if (!Array.isArray(p[key])) continue;
    for (const item of p[key]) {
      if (!item || typeof item !== 'object') continue;
      const id = clean(item.id) || genId(key.slice(0, 3));
      if (key === 'education') {
        out.education.push({
          id, school: clean(item.school), degree: clean(item.degree),
          field: clean(item.field), start: clean(item.start), end: clean(item.end)
        });
      } else if (key === 'projects') {
        out.projects.push({
          id, name: clean(item.name),
          description: typeof item.description === 'string' ? item.description.trim() : ''
        });
      } else {
        out.certifications.push({
          id, name: clean(item.name), issuer: clean(item.issuer), year: clean(item.year)
        });
      }
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// parseResumeText
// ---------------------------------------------------------------------------

const SECTION_RES = [
  ['summary', /^(professional\s+)?(summary|profile|objective|about\s+me)\b:?$/i],
  ['skills', /^(technical\s+)?(skills|competencies|technologies|tech\s+stack)\b:?$/i],
  ['experience', /^((work|professional)?\s*(experience|history|employment)|relevant\s+experience)\b:?$/i],
  ['education', /^(education|academic\s+(background|qualifications))\b:?$/i],
  ['projects', /^(projects|selected\s+projects|personal\s+projects|key\s+projects)\b:?$/i],
  ['certifications', /^(certifications?|licenses?|credentials)\b:?$/i]
];

const DATE_RE = /\b((jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*'?\d{2,4}|\b(?:19|20)\d{2}\b)(\s*(?:-|–|—|to|until)\s*)(present|current|now|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*'?\d{2,4}|(?:19|20)\d{2})/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
// Phone candidates: a digit run with separators, 9-14 digits total
// (covers US (3-3-4) and Indian (5-5 / +91 5-5) formats, rejects years).
const PHONE_CAND_RE = /\+?\d[\d\s().-]{8,16}\d/g;
const URL_RE = /(?:https?:\/\/)?(?:www\.)?(linkedin\.com|github\.com|[a-z0-9-]+\.[a-z]{2,})(\/[^\s,;)]*)?/i;

/** True when the string looks like a real phone number (9-14 digits). */
function looksLikePhone(s) {
  const digits = String(s || '').replace(/\D/g, '');
  return digits.length >= 9 && digits.length <= 14;
}

/** First phone-looking candidate in a text block, or ''. */
function findPhone(text) {
  const candidates = text.match(PHONE_CAND_RE) || [];
  for (const cand of candidates) {
    if (looksLikePhone(cand)) return cand.trim();
  }
  return '';
}

/** True when a line contains a phone number anywhere. */
function containsPhone(text) {
  return (text.match(PHONE_CAND_RE) || []).some(looksLikePhone);
}

function detectSection(line) {
  const t = line.trim().replace(/[:\s]+$/, '');
  for (const [name, re] of SECTION_RES) {
    if (re.test(t)) return name;
  }
  return null;
}

function splitBullets(block) {
  // Bullets are lines starting with -, •, * or ▪ (possibly indented).
  return block
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s+/, ''))
    .filter((l) => /^[-•*▪◦‣]\s+/.test(l))
    .map((l) => l.replace(/^[-•*▪◦‣]\s+/, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function nonBulletLines(block) {
  return block
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s+/, ''))
    .filter((l) => l && !/^[-•*▪◦‣]\s+/.test(l));
}

/** Parse "Role — Company" / "Role at Company" / "Company | Role" / plain role. */
function parseRoleCompany(line) {
  let t = line.replace(/\s+/g, ' ').trim();

  // Strip a trailing/leading date range if it shares the line.
  const dateM = t.match(DATE_RE);
  let dates = '';
  if (dateM) {
    dates = dateM[0].trim();
    t = (t.slice(0, dateM.index) + ' ' + t.slice(dateM.index + dateM[0].length)).trim();
    // Drop now-empty parentheses the date range used to live in.
    t = t.replace(/\(\s*\)/g, ' ').replace(/\s{2,}/g, ' ').trim();
  }
  // Strip a trailing location after a comma or pipe (only if no role sep found later).
  const parts = { role: t, company: '', location: '' };

  // Order of patterns matters: em-dash, en-dash, " at ", pipe, comma.
  let m = t.match(/^(.+?)\s*[—–-]\s*(.+)$/); // Role — Company
  if (m) { parts.role = m[1]; parts.company = m[2]; }
  else if ((m = t.match(/^(.+?)\s+at\s+(.+)$/i))) { parts.role = m[1]; parts.company = m[2]; }
  else if ((m = t.match(/^(.+?)\s*\|\s*(.+)$/))) { parts.role = m[2]; parts.company = m[1]; } // Company | Role
  else if ((m = t.match(/^(.+?),\s*(.+)$/))) {
    // "Role, Company" is rare; treat first as role, second may be location.
    parts.role = m[1]; parts.company = m[2];
  }

  // Company part may itself contain ", Location".
  const cm = parts.company.match(/^(.+?),\s*([A-Z][A-Za-z .'-]+)$/);
  if (cm) { parts.company = cm[1]; parts.location = cm[2].trim(); }

  return { ...parts, dates };
}

function parseDateRange(dates) {
  if (!dates) return { start: '', end: '' };
  const m = dates.match(DATE_RE);
  if (!m) return { start: dates, end: '' };
  const [full, start] = m;
  const endPart = full.slice(m.index + m[0].length).trim();
  const end = (m[4] || (/(present|current|now)/i.test(full) ? 'Present' : endPart)) || '';
  const endMatch = full.match(/(?:-|–|—|to|until)\s*(.+)$/i);
  const endText = endMatch ? endMatch[1].trim() : end;
  return { start: start.trim(), end: endText };
}

/**
 * Heuristic plain-text resume parser.
 * Sections are detected by heading lines (SUMMARY, EXPERIENCE/WORK/EMPLOYMENT,
 * EDUCATION, SKILLS/TECHNICAL SKILLS, PROJECTS, CERTIFICATIONS/LICENSES).
 * Experience entries start at a company/role line ("Role — Company",
 * "Role at Company", "Company | Role") optionally with a date range.
 * Bullets are lines starting with -, •, *.
 */
export function parseResumeText(text) {
  const raw = typeof text === 'string' ? text : '';
  const lines = raw.split(/\r?\n/);

  // --- Section segmentation ------------------------------------------------
  const sections = { header: [], summary: [], skills: [], experience: [], education: [], projects: [], certifications: [], other: [] };
  let current = 'header';
  for (const line of lines) {
    const sec = detectSection(line);
    if (sec) { current = sec; continue; }
    sections[current].push(line);
  }

  // --- Header: name, contact ------------------------------------------------
  const headerText = sections.header.join('\n');
  const email = (headerText.match(EMAIL_RE) || [''])[0];
  const phone = findPhone(headerText);

  // Links: any URL on the header that is not the email.
  const links = [];
  const urlRe = new RegExp(EMAIL_RE.source + '|' + URL_RE.source, 'gi');
  let um;
  while ((um = urlRe.exec(headerText)) !== null) {
    if (um[0].includes('@')) continue;
    const url = um[0].replace(/^www\./, '');
    if (/\.(png|jpg|jpeg|gif|svg)$/i.test(url)) continue;
    const label = /linkedin\./i.test(url) ? 'LinkedIn'
      : /github\./i.test(url) ? 'GitHub'
      : 'Portfolio';
    links.push({ label, url });
  }

  // Name: the header line that is not contact info, shortest reasonable line.
  let name = '';
  for (const line of sections.header) {
    const t = clean(line);
    if (!t) continue;
    if (EMAIL_RE.test(t) || containsPhone(t) || /https?:|www\.|linkedin\.|github\./i.test(t)) continue;
    const wordCount = t.split(' ').length;
    if (wordCount >= 1 && wordCount <= 4 && t.length <= 48) { name = t; break; }
  }

  // Location: "City, ST" fragment in a header line (not necessarily at the
  // start — contact lines commonly read "email | phone | City, ST").
  let location = '';
  for (const line of sections.header) {
    const t = clean(line);
    const lm = t.match(/\b([A-Z][A-Za-z .'-]+,\s*[A-Z]{2})\b/);
    // The matched fragment itself must be free of email/phone digits.
    if (lm && !EMAIL_RE.test(lm[0]) && !containsPhone(lm[0])) { location = lm[0]; break; }
  }

  // --- Summary --------------------------------------------------------------
  const summary = nonBulletLines(sections.summary.join('\n')).join(' ').trim();

  // --- Skills ---------------------------------------------------------------
  const skills = [];
  const skillText = sections.skills.join('\n');
  const skillLines = nonBulletLines(skillText);
  for (const line of skillLines) {
    // Strip a leading "Skills:" label if the heading carried over.
    const t = line.replace(/^(technical\s+)?skills\s*[:\-–]\s*/i, '');
    for (const piece of t.split(/[,;•|·]|\s{2,}|\band\b/i)) {
      const s = clean(piece);
      if (s && s.length <= 40 && !/^[-–—]+$/.test(s)) skills.push(s);
    }
  }
  for (const b of splitBullets(skillText)) skills.push(...b.split(/[,;•|·]/).map(clean).filter(Boolean));

  // --- Experience -----------------------------------------------------------
  const experience = [];
  let entry = null;
  const flush = () => {
    if (entry) experience.push(entry);
    entry = null;
  };
  for (const lineRaw of sections.experience) {
    const line = lineRaw.replace(/^\s+/, '');
    if (!line.trim()) continue;
    const isBullet = /^[-•*▪◦‣]\s+/.test(line);
    if (isBullet) {
      const t = line.replace(/^[-•*▪◦‣]\s+/, '').replace(/\s+/g, ' ').trim();
      if (t) {
        if (!entry) entry = newEntry();
        entry.bullets.push({ id: genId('b'), text: t });
      }
      continue;
    }
    const cleaned = clean(line);
    if (DATE_RE.test(cleaned) || /[-—–|]|\bat\b/i.test(cleaned)) {
      // New company/role line: flush previous entry.
      flush();
      const rc = parseRoleCompany(cleaned);
      const { start, end } = parseDateRange(rc.dates);
      entry = newEntry();
      entry.role = rc.role.replace(/[,;]$/, '');
      entry.company = rc.company.replace(/[,;]$/, '');
      entry.location = rc.location;
      entry.start = start;
      entry.end = end;
      continue;
    }
    if (entry) {
      // Continuation of a bullet without a marker (multi-line bullet).
      entry.bullets.push({ id: genId('b'), text: cleaned });
    } else {
      // Free-form line before the first recognizable role line; treat as role.
      flush();
      entry = newEntry();
      entry.role = cleaned.replace(/[,;]$/, '');
    }
  }
  flush();

  // --- Education ------------------------------------------------------------
  const education = [];
  for (const line of nonBulletLines(sections.education.join('\n'))) {
    const t = clean(line);
    if (!t) continue;
    const d = t.match(DATE_RE);
    const dateStr = d ? d[0] : '';
    let rest = dateStr ? t.replace(dateStr, ' ') : t;
    // "School — Degree in Field" / "Degree, School" / "School | Degree".
    let school = '', degree = '', field = '';
    let m = rest.match(/^(.+?)\s*[—–|]\s*(.+)$/);
    if (m) { school = m[1]; degree = m[2]; }
    else if ((m = rest.match(/^(.+?),\s*(.+)$/))) { school = m[2]; degree = m[1]; }
    else school = rest;
    const fm = degree.match(/^(.*?)\s*(?:in|of)\s+(.+)$/i);
    if (fm) { degree = fm[1] || fm[2]; field = fm[2]; }
    const { start, end } = parseDateRange(dateStr);
    education.push({
      id: genId('edu'), school: school.trim(), degree: degree.trim(),
      field: field.trim(), start, end
    });
  }

  // --- Projects --------------------------------------------------------------
  const projects = [];
  for (const line of nonBulletLines(sections.projects.join('\n'))) {
    const t = clean(line);
    if (!t) continue;
    const pm = t.match(/^(.+?)\s*[—–|:-]\s*(.+)$/);
    if (pm && pm[1].length <= 60) {
      projects.push({ id: genId('prj'), name: pm[1].trim(), description: pm[2].trim() });
    } else {
      projects.push({ id: genId('prj'), name: t.slice(0, 60), description: t });
    }
  }
  for (const b of splitBullets(sections.projects.join('\n'))) {
    const pm = b.match(/^(.+?)\s*[—–|:-]\s*(.+)$/);
    projects.push(pm
      ? { id: genId('prj'), name: pm[1].trim(), description: pm[2].trim() }
      : { id: genId('prj'), name: b.slice(0, 60), description: b });
  }

  // --- Certifications ---------------------------------------------------------
  const certifications = [];
  const certLines = nonBulletLines(sections.certifications.join('\n'))
    .concat(splitBullets(sections.certifications.join('\n')));
  for (const line of certLines) {
    const t = clean(line);
    if (!t) continue;
    const y = (t.match(/\b(19|20)\d{2}\b/) || [''])[0];
    const cm = t.match(/^(.+?)(?:\s*[-–—,:]\s*(.+?))?(?:\s*[-–—,:]\s*((19|20)\d{2}))?$/);
    const name = (cm ? cm[1] : t).trim();
    const issuer = (cm && cm[2] ? cm[2] : '').trim();
    certifications.push({ id: genId('cert'), name, issuer, year: y });
  }

  return normalizeProfile({
    basics: { name, email, phone, location, links },
    summary,
    skills,
    experience,
    education,
    projects,
    certifications
  });
}

function newEntry() {
  return { id: genId('exp'), company: '', role: '', location: '', start: '', end: '', bullets: [] };
}

// ---------------------------------------------------------------------------
// serializeResumeText
// ---------------------------------------------------------------------------

/**
 * Render a profile back to plain ATS-friendly text (headings in caps,
 * bullets with "- ", one fact per line).
 */
export function serializeResumeText(profile) {
  const p = normalizeProfile(profile);
  const out = [];

  const headerBits = [p.basics.name, p.basics.location, p.basics.email, p.basics.phone]
    .concat(p.basics.links.map((l) => l.url))
    .filter(Boolean);
  out.push(headerBits.join(' | '));
  out.push('');

  if (p.summary) {
    out.push('SUMMARY');
    out.push(p.summary);
    out.push('');
  }

  if (p.skills.length) {
    out.push('SKILLS');
    out.push(p.skills.join(', '));
    out.push('');
  }

  if (p.experience.length) {
    out.push('EXPERIENCE');
    for (const e of p.experience) {
      const head = [e.role, e.company].filter(Boolean).join(' — ');
      const tail = [e.start, e.end].filter(Boolean).join(' – ');
      const loc = e.location ? `, ${e.location}` : '';
      out.push(`${head}${loc}${tail ? ` (${tail})` : ''}`);
      for (const b of e.bullets) out.push(`- ${b.text}`);
      out.push('');
    }
  }

  if (p.education.length) {
    out.push('EDUCATION');
    for (const e of p.education) {
      const line = [e.school, e.degree, e.field].filter(Boolean).join(' — ');
      const tail = [e.start, e.end].filter(Boolean).join(' – ');
      out.push(tail ? `${line} (${tail})` : line);
    }
    out.push('');
  }

  if (p.projects.length) {
    out.push('PROJECTS');
    for (const pr of p.projects) {
      out.push(pr.description ? `- ${pr.name} — ${pr.description}` : `- ${pr.name}`);
    }
    out.push('');
  }

  if (p.certifications.length) {
    out.push('CERTIFICATIONS');
    for (const c of p.certifications) {
      out.push([c.name, c.issuer, c.year].filter(Boolean).join(' — '));
    }
    out.push('');
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

// ---------------------------------------------------------------------------
// diffResumes
// ---------------------------------------------------------------------------

/**
 * Compare two profiles (original vs tailored) and return a list of
 * {kind: 'same'|'changed'|'added', section, expId, oldText, newText}.
 * Matching is by stable bullet id when present, falling back to text equality.
 */
export function diffResumes(original, tailored) {
  const a = normalizeProfile(original);
  const b = normalizeProfile(tailored);
  const diffs = [];

  // Summary
  if (a.summary !== b.summary) {
    if (!a.summary && b.summary) {
      diffs.push({ kind: 'added', section: 'summary', expId: null, oldText: '', newText: b.summary });
    } else if (a.summary) {
      diffs.push({ kind: 'changed', section: 'summary', expId: null, oldText: a.summary, newText: b.summary });
    }
  } else if (a.summary) {
    diffs.push({ kind: 'same', section: 'summary', expId: null, oldText: a.summary, newText: b.summary });
  }

  // Skills
  if (a.skills.join('|').toLowerCase() !== b.skills.join('|').toLowerCase()) {
    diffs.push({
      kind: a.skills.length ? 'changed' : 'added',
      section: 'skills', expId: null,
      oldText: a.skills.join(', '), newText: b.skills.join(', ')
    });
  }

  // Experience bullets, matched by id.
  for (const expA of a.experience) {
    const expB = b.experience.find((e) => e.id === expA.id) || null;
    const headA = [expA.role, expA.company, expA.start, expA.end].join(' — ');
    const headB = expB ? [expB.role, expB.company, expB.start, expB.end].join(' — ') : headA;
    if (headA !== headB) {
      diffs.push({ kind: 'changed', section: 'experience', expId: expA.id, oldText: headA, newText: headB });
    }
    for (const bulletA of expA.bullets) {
      const bulletB = expB ? expB.bullets.find((x) => x.id === bulletA.id) : null;
      const newB = expB ? expB.bullets.find((x) => x.text === bulletA.text) : null;
      const newText = bulletB ? bulletB.text : (newB ? newB.text : bulletA.text);
      if (newText !== bulletA.text) {
        diffs.push({
          kind: 'changed', section: 'experience', expId: expA.id,
          oldText: bulletA.text, newText
        });
      } else {
        diffs.push({ kind: 'same', section: 'experience', expId: expA.id, oldText: bulletA.text, newText: bulletA.text });
      }
    }
  }

  // Bullets that only exist in the tailored profile (new-bullet edits).
  for (const expB of b.experience) {
    const expA = a.experience.find((e) => e.id === expB.id);
    if (!expA) continue;
    for (const bulletB of expB.bullets) {
      const known = expA.bullets.some((x) => x.id === bulletB.id || x.text === bulletB.text);
      if (!known) {
        diffs.push({ kind: 'added', section: 'experience', expId: expB.id, oldText: '', newText: bulletB.text });
      }
    }
  }

  // Education / projects / certifications: report additions.
  const listDiff = (key, label, itemText) => {
    const lenA = a[key].length;
    for (let i = lenA; i < b[key].length; i++) {
      diffs.push({ kind: 'added', section: label, expId: b[key][i].id, oldText: '', newText: itemText(b[key][i]) });
    }
  };
  listDiff('education', 'education', (e) => [e.school, e.degree, e.field].filter(Boolean).join(' — '));
  listDiff('projects', 'projects', (e) => e.name + (e.description ? ` — ${e.description}` : ''));
  listDiff('certifications', 'certifications', (e) => [e.name, e.issuer, e.year].filter(Boolean).join(' — '));

  return diffs;
}
