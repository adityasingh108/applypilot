// ApplyPilot — core/jd-scanner.js
// Job-description red-flag scanner and dealbreaker matcher. Deterministic:
// fixed regexes, stable ordering, no randomness (only JD age depends on the
// current date, by design). Pure logic module: no chrome.*, no DOM.

const STALE_DAYS = 60;

// ---------------------------------------------------------------------------
// Sentence splitting + requirement classification
// ---------------------------------------------------------------------------

/** Split text into trimmed, bullet-marker-free sentences. */
function sentences(text) {
  const out = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*[-•*▪◦‣]\s*/, '').trim();
    if (!line) continue;
    for (const piece of line.split(/(?<=[.!?])\s+/)) {
      const t = piece.trim();
      if (t.length > 2) out.push(t);
    }
  }
  return out;
}

const MUST_RE =
  /\bmust have\b|\brequire[ds]?\b|\brequirements?\b|\bminimum\s+\d+\s*\+?\s*years?\b|\byou will need\b/i;
const NICE_RE = /\bnice to have\b|\bbonus\b|\bpreferred\b|\bplus\b/i;

function classify(sentencesList, re, cap) {
  const out = [];
  const seen = new Set();
  for (const s of sentencesList) {
    if (!re.test(s)) continue;
    const t = s.length > 240 ? s.slice(0, 240).trim() + '…' : s;
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= cap) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Numeric facts from the JD
// ---------------------------------------------------------------------------

const YEARS_RES = [
  /(\d{1,2})\s*\+?\s*(?:-|–|to)\s*(\d{1,2})\s*\+?\s*years?/i,
  /(?:minimum|at least|over|more than)?\s*(\d{1,2})\s*\+?\s+years?\b/i
];

/** Maximum years-of-experience the JD demands, or null. */
function extractYears(text) {
  let max = null;
  for (const re of YEARS_RES) {
    const rx = new RegExp(re.source, 'gi');
    let m;
    while ((m = rx.exec(text)) !== null) {
      for (const g of [m[1], m[2]]) {
        const v = g == null ? null : parseInt(g, 10);
        if (v != null && v >= 1 && v <= 45 && (max == null || v > max)) max = v;
      }
    }
  }
  return max;
}

const SENIORITY_PATTERNS = [
  ['intern', /intern/i],
  ['junior', /junior|\bjr\b|entry[- ]level/i],
  ['lead', /\blead(ing)?\b|\bhead of\b|\bmanager\b/i],
  ['staff', /staff/i],
  ['principal', /principal/i],
  ['senior', /senior|\bsr\b/i]
];

// Years of experience that would still be plausible for a level (a JD
// demanding more than this looks like a mismatch or a padded posting).
const LEVEL_MAX_YEARS = { intern: 1, junior: 2, mid: 5, senior: 8, lead: 10, staff: 12, principal: 15 };

function detectSeniority(text) {
  const titleArea = String(text ?? '').slice(0, 300);
  for (const [level, re] of SENIORITY_PATTERNS) {
    if (re.test(titleArea)) return level;
  }
  return null;
}

const REMOTE_RE = /\bremote\b|\bhybrid\b|\bwork from home\b|\bwfh\b|\banywhere\b/i;
const COMPETITIVE_PAY_RE = /competitive (salary|compensation|pay)|salary is negotiable/i;
const PAY_WORD_RE = /\b(salary|compensation|pay|ctc)\b/i;
const NUMBER_RE = /\d/;
const NOTICE_RES = [
  [/(\d{1,3})\s*[-\s]?\s*(?:business\s+)?days?['’]?\s*(?:of\s+)?notice/i, 1],
  [/(\d{1,2})\s*months?['’]?\s*(?:of\s+)?notice/i, 30]
];

function extractNoticeDays(text) {
  let days = null;
  for (const [re, mult] of NOTICE_RES) {
    const m = re.exec(text);
    if (m) {
      const v = parseInt(m[1], 10) * mult;
      if (v >= 1 && (days == null || v > days)) days = v;
    }
  }
  return days;
}

const LOCATION_RES = [
  /(?:^|\n)\s*(?:location|based in|office in|relocation to|situated in)\s*[:\-–]\s*([^\n]+)/gi,
  /(?:^|\n)\s*(?:location|based in|office in)\s+(?:is\s+)?([A-Z][A-Za-z .,'-]{2,40})/g
];

function extractLocations(text) {
  const out = [];
  for (const re of LOCATION_RES) {
    let m;
    while ((m = re.exec(text)) !== null) {
      const t = m[1].trim().replace(/\s{2,}/g, ' ');
      if (t && !out.includes(t)) out.push(t);
      if (out.length >= 5) return out;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Visa / sponsorship flags
// ---------------------------------------------------------------------------

const VISA_PATTERNS = [
  ['no_sponsorship',
    /no (?:visa |job )?sponsorship|not (?:be )?(?:offer|provid(?:e|ing)|sponsor)[^.]{0,40}sponsorship|unable to (?:provide|offer) sponsorship|will not sponsor|cannot sponsor/i,
    'No visa sponsorship offered.'],
  ['authorization_required',
    /must be (?:legally )?authorized|authorized to work (?:in|for)|work authorization (?:required|needed)|eligib(?:le|ility) to work/i,
    'Existing work authorization required.'],
  ['clearance_required',
    /security clearance (?:is )?(?:required|needed)|must (?:be able to )?obtain (?:a )?security clearance|citizenship required/i,
    'Security clearance required.']
];

// ---------------------------------------------------------------------------
// scanJD
// ---------------------------------------------------------------------------

function daysBetween(a, b) {
  return Math.floor((a - b) / 86400000);
}

function parseDate(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  if (typeof v === 'string') {
    const d = new Date(v);
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/**
 * Scan a job description for must-haves, nice-to-haves and red flags.
 * @param {string} jdText raw JD text (already zero-width-stripped by caller
 *   when it comes from the content script)
 * @param {{datePosted?:string, validThrough?:string, baseSalary?:object}?} jdJsonLd
 *   JSON-LD JobPosting fields when available
 * @returns {{mustHaves:string[], niceToHaves:string[],
 *            redFlags:[{id,severity,message}], staleRepost:boolean,
 *            vaguePay:boolean, visaFlags:string[], seniorityMismatch?:{level,years,message},
 *            yearsRequired:number|null, remoteOk:boolean, noticeDays:number|null,
 *            locations:string[]}}
 *   (last four are extra fields consumed by checkDealbreakers)
 */
export function scanJD(jdText, jdJsonLd) {
  const text = String(jdText ?? '');
  const jsonLd = jdJsonLd && typeof jdJsonLd === 'object' ? jdJsonLd : {};
  const allSentences = sentences(text);

  const mustHaves = classify(allSentences, MUST_RE, 15);
  const niceToHaves = classify(allSentences, NICE_RE, 10);

  const redFlags = [];

  // --- Stale repost (via JSON-LD dates) -----------------------------------
  let staleRepost = false;
  const posted = parseDate(jsonLd.datePosted);
  const validThrough = parseDate(jsonLd.validThrough);
  const now = new Date();
  let staleMessage = '';
  if (posted && daysBetween(now, posted) > STALE_DAYS) {
    staleRepost = true;
    staleMessage = `Posted ${daysBetween(now, posted)} days ago (${jsonLd.datePosted}) — possibly a stale repost.`;
  } else if (validThrough && validThrough.getTime() < now.getTime()) {
    staleRepost = true;
    staleMessage = `Apply-by date (${jsonLd.validThrough}) is already in the past — possibly a stale repost.`;
  }
  if (staleRepost) {
    redFlags.push({ id: 'stale_repost', severity: 'medium', message: staleMessage });
  }

  // --- Vague pay -----------------------------------------------------------
  // Missing pay entirely is information, not a red flag; vague pay
  // (mentioned but no concrete figures) is.
  const hasNumericBase = (jsonLd.baseSalary?.value &&
    (Number.isFinite(Number(jsonLd.baseSalary.value.minValue)) ||
      Number.isFinite(Number(jsonLd.baseSalary.value.maxValue)))) || false;
  const paySentences = allSentences.filter((s) => PAY_WORD_RE.test(s));
  const payHasNumbers = paySentences.some((s) => NUMBER_RE.test(s)) || hasNumericBase;
  let vaguePay = false;
  if (COMPETITIVE_PAY_RE.test(text)) {
    vaguePay = true;
  } else if (paySentences.length && !payHasNumbers) {
    vaguePay = true;
  }
  if (vaguePay) {
    redFlags.push({
      id: 'vague_pay',
      severity: 'low',
      message: 'Pay is mentioned but no concrete salary figures are given.'
    });
  }

  // --- Visa / sponsorship --------------------------------------------------
  const visaFlags = [];
  for (const [id, re, message] of VISA_PATTERNS) {
    if (re.test(text)) {
      visaFlags.push(id);
      redFlags.push({ id: 'visa_' + id, severity: 'high', message });
    }
  }

  // --- Seniority vs years demanded -----------------------------------------
  const yearsRequired = extractYears(text);
  const level = detectSeniority(text);
  let seniorityMismatch;
  if (level && yearsRequired != null && yearsRequired > (LEVEL_MAX_YEARS[level] ?? 8)) {
    seniorityMismatch = {
      level,
      years: yearsRequired,
      message: `JD is titled ${level} but demands ${yearsRequired}+ years of experience — check whether this is a real ${level} role.`
    };
    redFlags.push({
      id: 'seniority_mismatch',
      severity: 'medium',
      message: seniorityMismatch.message
    });
  }

  return {
    mustHaves,
    niceToHaves,
    redFlags,
    staleRepost,
    vaguePay,
    visaFlags,
    ...(seniorityMismatch ? { seniorityMismatch } : {}),
    yearsRequired,
    remoteOk: REMOTE_RE.test(text),
    noticeDays: extractNoticeDays(text),
    locations: extractLocations(text)
  };
}

// ---------------------------------------------------------------------------
// checkDealbreakers
// ---------------------------------------------------------------------------

/** Best-effort years extraction from a scan that lacks yearsRequired. */
function scanYears(scan) {
  if (scan && Number.isFinite(scan.yearsRequired)) return scan.yearsRequired;
  return extractYears(scanTexts(scan));
}

function scanLocations(scan) {
  return Array.isArray(scan?.locations) ? scan.locations : [];
}

function scanRemote(scan) {
  return Boolean(scan && scan.remoteOk);
}

function scanTexts(scan) {
  return ((scan && scan.mustHaves) || []).concat((scan && scan.niceToHaves) || []);
}

/**
 * Match a scanJD result against the user's dealbreaker rules.
 * @param {object} scan scanJD result
 * @param {{minYoe?:number|null, maxYoe?:number|null, requireRemoteOk?:boolean,
 *          targetCities?:string[], bannedStack?:string[], maxNoticeDays?:number|null}=} rules
 * @returns {{triggered:[{rule,message}]}}
 */
export function checkDealbreakers(scan, rules) {
  const r = rules && typeof rules === 'object' ? rules : {};
  const triggered = [];
  const years = scanYears(scan);

  if (r.minYoe != null && years != null && years < r.minYoe) {
    triggered.push({
      rule: 'minYoe',
      message: `JD asks for only ${years} years of experience — below your minimum of ${r.minYoe}.`
    });
  }
  if (r.maxYoe != null && years != null && years > r.maxYoe) {
    triggered.push({
      rule: 'maxYoe',
      message: `JD demands ${years} years of experience — above your maximum of ${r.maxYoe}.`
    });
  }
  if (r.requireRemoteOk && !scanRemote(scan)) {
    triggered.push({
      rule: 'requireRemoteOk',
      message: 'Job is not clearly remote/hybrid-friendly and you require remote work.'
    });
  }
  if (Array.isArray(r.targetCities) && r.targetCities.length) {
    const locations = scanLocations(scan);
    const wantsRemote = scanRemote(scan);
    if (locations.length && !wantsRemote) {
      const targets = r.targetCities.map((c) => String(c).trim().toLowerCase()).filter(Boolean);
      const hay = locations.join(' ').toLowerCase();
      const matches = targets.some((t) => hay.includes(t));
      if (!matches) {
        triggered.push({
          rule: 'targetCities',
          message: `Job location (${locations[0]}) is outside your target cities (${r.targetCities.join(', ')}).`
        });
      }
    }
  }
  if (Array.isArray(r.bannedStack) && r.bannedStack.length) {
    const hay = scanTexts(scan).join(' ').toLowerCase();
    for (const item of r.bannedStack) {
      const t = String(item).trim().toLowerCase();
      if (t && hay.includes(t)) {
        triggered.push({
          rule: 'bannedStack',
          message: `JD requires ${item} — it is on your banned-stack list.`
        });
      }
    }
  }
  if (r.maxNoticeDays != null && scan?.noticeDays != null && scan.noticeDays > r.maxNoticeDays) {
    triggered.push({
      rule: 'maxNoticeDays',
      message: `JD expects a notice period of ${scan.noticeDays} days — longer than your ${r.maxNoticeDays}-day limit.`
    });
  }

  return { triggered };
}
