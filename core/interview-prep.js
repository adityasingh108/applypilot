// ApplyPilot — core/interview-prep.js
// Interview prep pack builder: STAR stories, likely questions and short
// outreach notes. Pure logic module: no chrome.*, no DOM.
//
// HONESTY RULES (same spirit as tailor-engine):
//   1. STAR stories are mapped ONLY from real experience bullets — the action
//      line is the bullet text, verbatim.
//   2. Situation/task lines are derived only from the real role + company.
//   3. The result line either quotes the bullet's own metric clause or is the
//      placeholder "quantify with your metric when asked" — numbers are
//      NEVER invented.

import { analyzeJD } from './jd-analyzer.js';

const MAX_STORIES = 6;
const NOTE_MAX = 300;
const RESULT_PLACEHOLDER =
  'Quantify with your metric when asked (hours saved, % improved, revenue added).';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeJd(jd, analysis) {
  // jd may be: the JD text, or {title, company, text|jdText} (job context /
  // tailor session shape).
  if (typeof jd === 'string') {
    return { title: analysis?.title || '', company: analysis?.company || '', text: jd };
  }
  const j = jd && typeof jd === 'object' ? jd : {};
  return {
    title: String(j.title || j.jobTitle || analysis?.title || ''),
    company: String(j.company || analysis?.company || ''),
    text: String(j.text || j.jdText || j.jd || '')
  };
}

/** JD skills the candidate can genuinely support (claimed or evidenced). */
function foundSkills(profile, analysis) {
  const profileSkills = new Set((profile.skills || []).map((s) => s.toLowerCase()));
  const bulletsText = (profile.experience || [])
    .map((e) => (e.bullets || []).map((b) => b.text).join(' '))
    .join(' ')
    .toLowerCase();
  const jdSkills = Array.isArray(analysis?.skills) ? analysis.skills : [];
  return jdSkills.filter(
    (s) => profileSkills.has(s.toLowerCase()) || bulletsText.includes(s.toLowerCase())
  );
}

/** The clause of a bullet that carries its metric, or null. */
function metricClause(text) {
  const clauses = String(text ?? '')
    .split(/(?<=[,;])\s+|\s+and\s+/i)
    .map((c) => c.trim());
  return clauses.find((c) => /\d/.test(c)) || null;
}

function capNote(s) {
  if (s.length <= NOTE_MAX) return s;
  const cut = s.slice(0, NOTE_MAX);
  const sp = cut.lastIndexOf(' ');
  return (sp > NOTE_MAX - 60 ? cut.slice(0, sp) : cut).trim();
}

// ---------------------------------------------------------------------------
// buildPrepPack
// ---------------------------------------------------------------------------

/**
 * Build an interview prep pack for a job.
 * @param {object} profile resume model
 * @param {string|{title,company,text?}} jd job description text or context
 * @param {{skills:string[],seniority:string,title:string,company:string}?} analysis
 *   analyzeJD result (computed from jd text when omitted)
 * @returns {{starStories:[], technicalQuestions:[], behavioralQuestions:[],
 *            recruiterNote:string, connectionNote:string, grounded:true}}
 */
export function buildPrepPack(profile, jd, analysis) {
  const p = profile && typeof profile === 'object' ? profile : {};
  const exps = Array.isArray(p.experience) ? p.experience : [];
  const job = normalizeJd(jd, analysis);
  const ana = analysis && typeof analysis === 'object' ? analysis
    : job.text ? analyzeJD(job.text) : { skills: [], seniority: 'mid' };

  const skills = foundSkills(p, ana);
  const skillsLower = new Set(skills.map((s) => s.toLowerCase()));

  // --- STAR stories: rank bullets that mention a JD skill first ------------
  const candidates = [];
  for (const exp of exps) {
    const bullets = Array.isArray(exp.bullets) ? exp.bullets : [];
    bullets.forEach((b, idx) => {
      const lower = (b.text || '').toLowerCase();
      const skill = skills.find((s) => lower.includes(s.toLowerCase())) || null;
      candidates.push({ exp, bullet: b, idx, skill });
    });
  }
  candidates.sort((a, b) => {
    const aS = a.skill ? 1 : 0;
    const bS = b.skill ? 1 : 0;
    if (aS !== bS) return bS - aS; // skill-matched first
    return 0; // stable within groups (Array.sort is stable in modern V8)
  });

  const starStories = candidates.slice(0, MAX_STORIES).map(({ exp, bullet, skill }) => {
    const role = exp.role || 'my role';
    const company = exp.company || 'my employer';
    const metric = metricClause(bullet.text);
    return {
      title: skill ? `${skill} impact at ${company}` : `${role} highlight`,
      situation: `During my time as ${role} at ${company}, this came up as a real, day-to-day challenge.`,
      task: `As ${role}, I was responsible for delivering this outcome.`,
      action: bullet.text, // the REAL bullet — verbatim, never rewritten
      result: metric || RESULT_PLACEHOLDER,
      sourceBulletId: bullet.id,
      expId: exp.id
    };
  });

  // --- Technical questions from found skills + role ------------------------
  const title = job.title || ana.title || 'this role';
  const technicalQuestions = [];
  const seen = new Set();
  const push = (q) => {
    if (q && !seen.has(q)) { seen.add(q); technicalQuestions.push(q); }
  };
  for (const s of skills.slice(0, 5)) {
    push(`Walk me through how you used ${s} on a real project. What trade-offs did you make?`);
  }
  for (const s of skills.slice(0, 2)) {
    push(`How would you debug or scale a ${s} system in production?`);
  }
  if (skills.length) {
    push(`How do you test the ${skills[0]} parts of your stack?`);
  }
  push(`What does a typical production incident look like for a ${title}, and how would you handle one?`);

  // --- Behavioral questions filtered by seniority ---------------------------
  const behavioralQuestions = [
    'Tell me about a time you disagreed with a teammate about a technical decision. How did you resolve it?',
    'Describe a project you delivered under a tight deadline. What did you cut?',
    'Tell me about something you had to learn quickly for a project.',
    'Give an example of tough feedback you received and what you changed afterward.',
    'Tell me about a project that failed or slipped. What would you do differently?',
    'How do you prioritize when everything is urgent?'
  ];
  const level = ana.seniority || 'mid';
  if (['senior', 'lead', 'staff', 'principal'].includes(level)) {
    behavioralQuestions.push('Tell me about a time you mentored a colleague or led a project end to end.');
  }
  if (['lead', 'staff', 'principal'].includes(level)) {
    behavioralQuestions.push('Tell me about a technical decision that shaped your team or product roadmap.');
  }

  // --- Recruiter note + connection note (grounded, ≤300 chars) --------------
  const s1 = skills[0] || '';
  const s2 = skills[1] || '';
  const myCompany = exps.length && exps[0].company ? exps[0].company : 'my current company';
  const company = job.company || ana.company || 'your company';
  const skillsPhrase = s1 && s2 ? `${s1} and ${s2}` : s1;

  let recruiterNote;
  if (skillsPhrase) {
    recruiterNote = `Hi — I'm applying for the ${title} role at ${company}. My ${skillsPhrase} background lines up with the core requirements, and I'd love to walk through how my work at ${myCompany} maps to this role.`;
  } else {
    recruiterNote = `Hi — I'm applying for the ${title} role at ${company}. I'd love to walk through how my experience at ${myCompany} maps to what the team needs.`;
  }

  let connectionNote;
  if (skillsPhrase) {
    connectionNote = `Interested in the ${title} role at ${company}: my ${s1} work at ${myCompany} maps directly to what the JD asks for. Would love to connect.`;
  } else {
    connectionNote = `Interested in the ${title} role at ${company}. My experience at ${myCompany} looks like a strong fit — would love to connect.`;
  }

  return {
    starStories,
    technicalQuestions,
    behavioralQuestions,
    recruiterNote: capNote(recruiterNote),
    connectionNote: capNote(connectionNote),
    grounded: true
  };
}
