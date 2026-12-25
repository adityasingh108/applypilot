// ApplyPilot — core/dedup.js
// Duplicate-application detection: canonical URL keys, ATS-specific job ids
// (Workday / Greenhouse / Lever / iCIMS / SmartRecruiters / Taleo / Ashby)
// and a normalized company+title fallback. Pure logic module: no chrome.*, no DOM.

const TRACKING_PARAMS = new Set([
  'ref', 'referrer', 'gclid', 'fbclid', 'mc_cid', 'mc_eid'
]);

function parseUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed);
  } catch (err) {
    try {
      return new URL('https://' + trimmed);
    } catch (err2) {
      return null;
    }
  }
}

/**
 * Canonical URL key: lowercase host, no hash, tracking params (utm_*, ref,
 * gclid, ...) removed, trailing slash stripped, remaining params sorted.
 * @param {string} url
 * @returns {string|null} null when the URL cannot be parsed
 */
export function normalizeUrlKey(url) {
  const u = parseUrl(url);
  if (!u || !u.hostname) return null;
  const host = u.hostname.toLowerCase();
  const path = u.pathname.replace(/\/+$/, '');
  const params = [];
  for (const [k, v] of u.searchParams) {
    const kl = k.toLowerCase();
    if (kl.startsWith('utm_') || TRACKING_PARAMS.has(kl)) continue;
    params.push(`${k}=${v}`);
  }
  params.sort();
  return host + path + (params.length ? '?' + params.join('&') : '');
}

/**
 * Extract an ATS-specific job id from a URL.
 * @param {string} url
 * @returns {string|null} e.g. "workday:123456", "greenhouse:1234567",
 *   "lever:<uuid>", "icims:123", "smartrecruiters:74329890", "taleo:19033",
 *   "ashby:<uuid>" — or null when the URL matches no known ATS pattern.
 */
export function atsJobKey(url) {
  const u = parseUrl(url);
  if (!u) return null;
  const host = u.hostname.toLowerCase();
  const path = u.pathname;
  const param = (k) => u.searchParams.get(k);

  // Workday: reqId= param, or the ..._R-<id> segment in the path.
  if (host.includes('workday') || param('reqId')) {
    const reqId = param('reqId') || (path.match(/[-_]R-?(\d{4,})/) || [])[1];
    if (reqId) return 'workday:' + reqId;
  }

  // Greenhouse: gh_jid= param, or /jobs/<digits> on a greenhouse host.
  const ghJid = param('gh_jid');
  if (ghJid) return 'greenhouse:' + ghJid;
  if (host.includes('greenhouse')) {
    const m = path.match(/\/jobs\/(\d+)/);
    if (m) return 'greenhouse:' + m[1];
  }

  // Lever: /posts/<uuid>, or jobs.lever.co/<company>/<uuid>.
  const lever = path.match(/\/posts\/([0-9a-f-]{8,})/i) ||
    (host.includes('lever')
      ? path.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)
      : null);
  if (lever) return 'lever:' + lever[1];

  // iCIMS: jobId= param or /jobs/<digits> on an icims host.
  if (host.includes('icims') || (param('jobId') && !host.includes('taleo'))) {
    const id = param('jobId') || (path.match(/\/jobs\/(\d+)/) || [])[1];
    if (id) return 'icims:' + id;
  }

  // SmartRecruiters: long numeric id in the path.
  if (host.includes('smartrecruiters')) {
    const m = path.match(/(\d{6,})/);
    if (m) return 'smartrecruiters:' + m[1];
  }

  // Taleo: jobId= param or a facetSearch-style URL.
  if (host.includes('taleo')) {
    const id = param('jobId') || param('job') || (path.match(/(\d{5,})/) || [])[1];
    if (id) return 'taleo:' + id;
    if (/facetSearch/i.test(path)) return 'taleo:facet-' + encodeURIComponent(path);
  }

  // Ashby: /job/<hex-or-uuid id> or an ashbyhq host.
  const ashby = path.match(/\/job\/([0-9a-f-]{8,})/i);
  if (ashby || host.includes('ashby')) {
    const id = (ashby && ashby[1]) || path.split('/').filter(Boolean).pop();
    if (id) return 'ashby:' + id;
  }

  return null;
}

// ---------------------------------------------------------------------------
// Company + title normalization
// ---------------------------------------------------------------------------

// Leading seniority words stripped from titles before comparison.
const SENIORITY_LEAD_RE = /^(senior|sr|junior|jr|lead|staff|principal|intern|entry[\s-]level|graduate)\b[\s.,-]*/i;

function normalizeWords(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9+#.\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeTitle(title) {
  let t = normalizeWords(title);
  while (SENIORITY_LEAD_RE.test(t)) {
    t = t.replace(SENIORITY_LEAD_RE, '');
  }
  return t.trim();
}

/** Stable comparison key for company+title pairs; null when either is empty. */
function companyTitleKey(company, title) {
  const c = normalizeWords(company);
  const t = normalizeTitle(title);
  if (!c || !t) return null;
  return c + '|' + t;
}

/**
 * Find a duplicate of `app` among existing tracker applications and visited
 * job history. Priority: exact URL key, then ATS job id, then normalized
 * company+title.
 * @param {{company?:string, title?:string, url?:string}} app candidate
 * @param {Array} applications tracker entries
 * @param {Array} history jobHistory entries
 * @returns {{matchType:"url"|"ats-id"|"company-title", match:object}|null}
 */
export function findDuplicate(app, applications = [], history = []) {
  const lists = [Array.isArray(applications) ? applications : [], Array.isArray(history) ? history : []];

  // 1. Exact URL key.
  const urlKey = normalizeUrlKey(app?.url);
  if (urlKey) {
    for (const list of lists) {
      for (const item of list) {
        if (item && item.url && normalizeUrlKey(item.url) === urlKey) {
          return { matchType: 'url', match: item };
        }
      }
    }
  }

  // 2. ATS job id.
  const ats = atsJobKey(app?.url);
  if (ats) {
    for (const list of lists) {
      for (const item of list) {
        if (item && item.url && atsJobKey(item.url) === ats) {
          return { matchType: 'ats-id', match: item };
        }
      }
    }
  }

  // 3. Normalized company + title.
  const ctKey = companyTitleKey(app?.company, app?.title);
  if (ctKey) {
    for (const list of lists) {
      for (const item of list) {
        if (item && companyTitleKey(item.company, item.title) === ctKey) {
          return { matchType: 'company-title', match: item };
        }
      }
    }
  }

  return null;
}
