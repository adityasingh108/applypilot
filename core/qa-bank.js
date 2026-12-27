// ApplyPilot — core/qa-bank.js
// Q&A Brain: normalize application-form questions to stable keys, match them
// against saved answers, and generate signup credentials (email alias, strong
// password, deterministic security answers). Pure logic module: no chrome.*,
// no DOM. Randomness comes from globalThis.crypto (WebCrypto).
//
// HONESTY RULE: nothing here auto-submits anything. It only suggests text the
// user reviews (the content scripts apply NEEDS REVIEW styling).

// ---------------------------------------------------------------------------
// Known question taxonomy
// ---------------------------------------------------------------------------

/**
 * Known application questions with case-insensitive matcher regexes.
 * Keys are stable storage ids for the qaBank entries.
 */
export const KNOWN_QUESTIONS = {
  github_profile: {
    key: 'github_profile',
    label: 'GitHub profile',
    matchers: [/github.{0,20}(profile|url|link)|git hub/i]
  },
  linkedin_profile: {
    key: 'linkedin_profile',
    label: 'LinkedIn profile',
    matchers: [/linkedin.{0,20}(profile|url|link)|linked in profile/i]
  },
  portfolio_url: {
    key: 'portfolio_url',
    label: 'Portfolio website',
    matchers: [/portfolio.{0,20}(url|website|link)|personal website|website url/i]
  },
  notice_period: {
    key: 'notice_period',
    label: 'Notice period',
    matchers: [/notice period/i, /how soon can you join/i, /earliest start/i]
  },
  current_ctc: {
    key: 'current_ctc',
    label: 'Current CTC',
    matchers: [/current (ctc|compensation|salary)/i]
  },
  expected_ctc: {
    key: 'expected_ctc',
    label: 'Expected CTC',
    matchers: [/expected (ctc|compensation|salary)/i, /salary expectation/i]
  },
  relocation: {
    key: 'relocation',
    label: 'Willingness to relocate',
    matchers: [/will(ing)? to relocat/i, /open to relocat/i]
  },
  sponsorship_requirement: {
    key: 'sponsorship_requirement',
    label: 'Visa sponsorship requirement',
    matchers: [/sponsorship|visa sponsor/i]
  },
  work_authorization: {
    key: 'work_authorization',
    label: 'Work authorization',
    matchers: [/legally authorized|work authorization|eligible to work/i]
  },
  diversity_eeo: {
    key: 'diversity_eeo',
    label: 'Diversity & EEO',
    matchers: [/gender|pronouns|disability|veteran|diversity|eeo|race\/ethnic/i]
  },
  why_company: {
    key: 'why_company',
    label: 'Why this company',
    matchers: [/why (do you|are you).*(join|want)|why this company/i]
  },
  start_date: {
    key: 'start_date',
    label: 'Available start date',
    matchers: [/start date|when can you start|available (to start|from)/i]
  },
  security_clearance: {
    key: 'security_clearance',
    label: 'Security clearance',
    matchers: [/security clearance|clearable|citizenship required/i]
  }
};

/** Lowercase slug of an unknown label, used as its stable key. */
function slugify(label) {
  const s = String(label ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^_+|_+$/g, '');
  return s || 'custom';
}

/**
 * Map a form question label to a stable {key, label}.
 * Known questions win (matched case-insensitively via KNOWN_QUESTIONS
 * matchers); anything else gets a slug key.
 * @param {string} label question text as shown on the form
 * @returns {{key:string, label:string}}
 */
export function normalizeQuestion(label) {
  const text = String(label ?? '');
  for (const q of Object.values(KNOWN_QUESTIONS)) {
    for (const re of q.matchers) {
      if (re.test(text)) {
        return { key: q.key, label: q.label };
      }
    }
  }
  return { key: slugify(text), label: text.trim() };
}

/**
 * Find the qaBank entry answering `label` (also matches by exact key or
 * identical label, case-insensitive).
 * @param {string} label question text
 * @param {Array<{id,key,label,answer,updatedAt,usageCount}>} entries
 * @returns {object|null} the matching entry or null
 */
export function matchQABank(label, entries) {
  if (!Array.isArray(entries) || !entries.length) return null;
  const norm = normalizeQuestion(label);
  const wanted = String(label ?? '').trim().toLowerCase();
  return (
    entries.find(
      (e) =>
        e &&
        (e.key === norm.key ||
          String(e.label ?? '').trim().toLowerCase() === wanted)
    ) || null
  );
}

// ---------------------------------------------------------------------------
// Credential generation
// ---------------------------------------------------------------------------

/**
 * Plus-addressed email alias for one company.
 * "aisha@gmail.com" + "Acme" -> "aisha+acme@gmail.com".
 * An existing +tag on the address is replaced, never stacked.
 * @param {string} email user email
 * @param {string} company target company name
 * @returns {string}
 */
export function generateAlias(email, company) {
  const e = String(email ?? '').trim();
  if (!e.includes('@')) return e;
  const slug = String(company ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (!slug) return e;
  const at = e.indexOf('@');
  const local = e.slice(0, at).replace(/\+.*$/, '');
  return `${local}+${slug}@${e.slice(at + 1)}`;
}

// Password alphabets (ambiguous glyphs like 0/O/1/l deliberately excluded).
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS = '23456789';
const SYMBOLS = '!@#$%^&*()-_=+[]{}';

/** Uniform random int in [0, max) via rejection sampling on crypto bytes. */
function randInt(max) {
  if (max <= 0) return 0;
  const limit = Math.floor(256 / max) * max;
  const b = new Uint8Array(1);
  do {
    globalThis.crypto.getRandomValues(b);
  } while (b[0] >= limit);
  return b[0] % max;
}

/**
 * Strong password: upper + lower + digit + symbol, rest uniform over the full
 * alphabet, Fisher-Yates shuffled with crypto randomness. Never leaves the
 * user's machine — and is NEVER auto-submitted.
 * @param {number} len desired length (clamped to 12..128, default 20)
 * @returns {string}
 */
export function generatePassword(len = 20) {
  const n = Math.max(12, Math.min(Number(len) || 20, 128));
  const pools = [UPPER, LOWER, DIGITS, SYMBOLS];
  const all = pools.join('');
  const chars = pools.map((p) => p[randInt(p.length)]);
  while (chars.length < n) chars.push(all[randInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
}

// ---------------------------------------------------------------------------
// Deterministic security answers
// ---------------------------------------------------------------------------

// Word lists for memorable, re-derivable phrases.
const SA_ADJ = ['brave', 'calm', 'clever', 'eager', 'gentle', 'happy', 'jolly',
  'kind', 'lively', 'merry', 'noble', 'polite', 'proud', 'quiet', 'smart',
  'sunny', 'swift', 'tidy', 'warm', 'witty'];
const SA_ANIMAL = ['badger', 'beaver', 'bison', 'camel', 'crane', 'dolphin',
  'eagle', 'falcon', 'ferret', 'heron', 'ibex', 'koala', 'lemur', 'llama',
  'marten', 'moose', 'otter', 'panda', 'puffin', 'raven'];
const SA_VERB = ['bakes', 'carries', 'delivers', 'guards', 'juggles', 'mends',
  'paints', 'plants', 'repairs', 'sails', 'sketches', 'stacks', 'sweeps',
  'tunes', 'waters', 'weaves', 'welds', 'wraps', 'polishes', 'rafts'];
const SA_PLACE = ['at the bridge', 'by the harbor', 'in the orchard',
  'near the lighthouse', 'on the quay', 'under the maple', 'at the depot',
  'by the windmill', 'in the meadow', 'near the cabin'];

/** FNV-1a 32-bit hash — deterministic, pure function of the input string. */
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Deterministic, memorable security answer derived from a seed (e.g. a
 * master phrase). The user can re-derive the exact same answer at any time;
 * it contains no personal facts the user must remember later.
 * @param {string} seed user's chosen seed phrase
 * @returns {string} e.g. "swift-otter repairs 47 crates by the harbor"
 */
export function generateSecurityAnswer(seed) {
  const s = String(seed ?? '');
  const h1 = fnv1a(s);
  const h2 = fnv1a(s + '#ap2');
  const h3 = fnv1a(s + '#ap3');
  const h4 = fnv1a(s + '#ap4');
  const adj = SA_ADJ[h1 % SA_ADJ.length];
  const animal = SA_ANIMAL[h2 % SA_ANIMAL.length];
  const verb = SA_VERB[h3 % SA_VERB.length];
  const place = SA_PLACE[h4 % SA_PLACE.length];
  const num = (h2 % 89) + 10; // two digits, derived — part of the phrase
  return `${adj}-${animal} ${verb} ${num} crates ${place}`;
}
