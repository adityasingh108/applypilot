// ApplyPilot — content/job-detector.js
// Runs on http(s) pages (document_idle, ALL frames in v3). Detects job
// descriptions via site-specific adapters (LinkedIn, Indeed, Naukri,
// Internshala, Workday) plus a generic fallback that scores text blocks by
// JD marker phrases. Strictly read-only for the page: it never modifies the
// page or its styles (the only exceptions are the v3 fixed overlays — the
// dealbreaker banner and the keyword-heatmap legend — which are fixed-position
// and never affect layout).
// Guarded against double injection (SW may re-inject on demand).
//
// v3 additions:
//   - Paused domains: settings.pausedDomains (chrome.storage.local) is read
//     BEFORE any listener is armed; a matching host exits cleanly. The cache
//     is kept fresh via chrome.storage.onChanged.
//   - JSON-LD X-Ray: script[type="application/ld+json"] + __NEXT_DATA__-style
//     embedded JobPosting JSON → jdJsonLd in the JD_DETECTED payload.
//   - SHOW_BANNER: dismissible red dealbreaker banner (top frame only).
//   - HIGHLIGHT_JD: keyword heatmap via the CSS Custom Highlight API
//     (ap-match / ap-miss) with a chips fallback — no DOM mutation either way.
//   - Responds to JD_SCAN_REQ in ALL frames (a JD may live in an iframe);
//     only the frame that found a JD answers JD_DETECTED (delayed JD_NONE so
//     a JD-bearing frame always wins the response race).

(() => {
  if (window.__applypilotJobDetector) return;
  window.__applypilotJobDetector = true;

  const IS_TOP_FRAME = (() => {
    try { return window.top === window; } catch (_e) { return false; }
  })();

  const JD_MARKER_PATTERNS = [
    /responsibilit(y|ies)/i,
    /qualification(s)?/i,
    /requirements?/i,
    /we are looking for/i,
    /we're looking for/i,
    /about the role/i,
    /what you'?ll do/i,
    /what you will do/i,
    /job description/i,
    /who you are/i,
    /preferred (skills|qualifications)/i,
    /minimum (qualifications|requirements)/i,
    /key responsibilities/i,
    /(desired|required) skills/i,
    /nice to have/i,
    /benefits/i,
    /apply now/i
  ];

  const MIN_WORDS = 150;
  const MIN_MARKERS = 2;
  const MAX_TEXT_CHARS = 120000;
  const SCAN_DEBOUNCE_MS = 400;
  // How long a frame without a JD waits before answering JD_NONE on a scan
  // request — lets a JD-bearing frame (e.g. top frame or an iframe) win the
  // multi-frame response race.
  const SCAN_NONE_DELAY_MS = 300;

  // -------------------------------------------------------------------------
  // Site adapters — best-effort selectors per site (they change over time,
  // so every adapter falls back to the generic detector if selectors miss).
  // -------------------------------------------------------------------------

  const SITE_ADAPTERS = [
    {
      site: 'linkedin',
      match: (url) => /(^|\.)linkedin\.com$/i.test(url.hostname) && /\/jobs\//.test(url.pathname),
      extract(doc) {
        const title = textOf(doc, [
          'h1.top-card-layout__title',
          '.job-details-jobs-unified-top-card__job-title',
          'h2.top-card-layout__title',
          'h1'
        ]);
        const company = textOf(doc, [
          '.job-details-jobs-unified-top-card__primary-description a',
          '.top-card-layout__subtitle .app-aware-link',
          'a[href*="/company/"]'
        ]);
        const r = textElOf(doc, [
          '.show-more-less-html__markup',
          '.jobs-description-content__text',
          '.description__text',
          '.jobs-box__html-content'
        ]);
        return { title, company, text: r.text, container: r.el };
      }
    },
    {
      site: 'indeed',
      match: (url) => /(^|\.)indeed\.com$/i.test(url.hostname) && /\/(viewjob|job)\//.test(url.pathname),
      extract(doc) {
        const title = textOf(doc, [
          'h2[data-testid="jobsearch-JobInfoHeader-title"]',
          'h1.jobsearch-JobInfoHeader-title',
          'h1',
          'h2'
        ]);
        const company = textOf(doc, [
          '[data-testid="inlineHeader-companyName"]',
          '[data-testid="companyName"]',
          '.jobsearch-CompanyInfoContainer a',
          'a[href*="/cmp/"]'
        ]);
        const r = textElOf(doc, [
          '#jobDescriptionText',
          '[data-testid="jobDescriptionText"]',
          '.jobsearch-JobComponentDescription'
        ]);
        return { title, company, text: r.text, container: r.el };
      }
    },
    {
      site: 'naukri',
      match: (url) => /(^|\.)naukri\.com$/i.test(url.hostname) && /\/job\//.test(url.pathname),
      extract(doc) {
        const title = textOf(doc, ['h1', '[class*="job-title"]', 'title']);
        const company = textOf(doc, [
          'a[class*="company-name"]',
          '[class*="company"]',
          'a[href*="/jobs-by-"]'
        ]);
        const r = textElOf(doc, [
          '[class*="detailed-description"]',
          '[class*="job-description"]',
          '.jd-description',
          'styles_JDC__detailed-description__content'
        ]);
        return { title, company, text: r.text, container: r.el };
      }
    },
    {
      site: 'internshala',
      match: (url) => /(^|\.)internshala\.com$/i.test(url.hostname) && /\/jobs?\//.test(url.pathname),
      extract(doc) {
        const title = textOf(doc, ['h1', '.specific_job', 'title']);
        const company = textOf(doc, ['a[class*="company"]', '.company-name', 'a[href*="/company/"]']);
        const r = textElOf(doc, ['.tabs_container', '[class*="description"]', '.internship_details']);
        return { title, company, text: r.text, container: r.el };
      }
    },
    {
      site: 'workday',
      match: (url) => /(^|\.)myworkdayjobs\.com$/i.test(url.hostname),
      extract(doc) {
        const title = textOf(doc, [
          '[data-automation-id="jobPostingHeader"]',
          'h1',
          'title'
        ]);
        const company = textOf(doc, ['[data-automation-id="companyName"]', 'title']);
        const r = textElOf(doc, [
          '[data-automation-id="jobPostingDescription"]',
          '[class*="job-description"]'
        ]);
        return { title, company, text: r.text, container: r.el };
      }
    }
  ];

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /** Zero-width + control characters — stripped from every extracted text. */
  const ZERO_WIDTH_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u2028\u2029\u202a-\u202e\ufeff]/g;

  function stripZeroWidth(s) {
    return String(s || '').replace(ZERO_WIDTH_RE, '');
  }

  function cleanText(s) {
    return stripZeroWidth(s).replace(/\s+/g, ' ').trim();
  }

  /** First element matching any selector that yields non-trivial text. */
  function textElOf(doc, selectors) {
    for (const sel of selectors) {
      try {
        const el = doc.querySelector(sel);
        const t = el ? cleanText(el.textContent || '') : '';
        if (t) return { el, text: t };
      } catch (_e) {
        /* invalid selector — skip */
      }
    }
    return { el: null, text: '' };
  }

  /** First selector that yields non-trivial text. */
  function textOf(doc, selectors) {
    return textElOf(doc, selectors).text;
  }

  function wordCount(s) {
    return (s.match(/\S+/g) || []).length;
  }

  function countMarkers(text) {
    let n = 0;
    for (const re of JD_MARKER_PATTERNS) {
      if (re.test(text)) n += 1;
    }
    return n;
  }

  // -------------------------------------------------------------------------
  // Apply-link extraction (v2 §3): best apply target + all matches.
  // -------------------------------------------------------------------------

  // Known ATS/apply destinations, in priority order.
  const ATS_APPLY_RE = /myworkday|greenhouse\.io|lever\.co|smartrecruiters|workdayjobs|icims|jobvite|ashby|bamboohr|\/apply(\b|\/)/i;
  // "Apply"-labelled controls: "Apply", "Apply now", "Apply for this job", …
  const APPLY_LABEL_RE = /^apply(\s+(now|here|today|for this job( role)?|for this role|on (the )?(company )?website|online))?$/i;

  function absoluteUrl(href) {
    try {
      return new URL(href, location.href).href;
    } catch (_e) {
      return '';
    }
  }

  function isApplyLabelled(el) {
    try {
      const label = [
        el.getAttribute && el.getAttribute('aria-label'),
        el.getAttribute && el.getAttribute('title'),
        el instanceof HTMLInputElement ? el.value : '',
        el.textContent || ''
      ].filter(Boolean).map((s) => String(s).replace(/\s+/g, ' ').trim()).join(' ');
      return label.length > 0 && label.length <= 40 && APPLY_LABEL_RE.test(label);
    } catch (_e) {
      return false;
    }
  }

  /**
   * Priority 1: anchor hrefs pointing at known ATS/apply destinations.
   * Priority 2: "Apply"-labelled anchors (their href) or buttons (their
   * closest anchor's href, else their form action). null when nothing found.
   * Returns unique absolute URLs.
   */
  function collectApplyLinks(doc) {
    const ats = [];
    const labelled = [];
    const seen = new Set();
    const push = (list, url) => {
      if (url && !seen.has(url)) {
        seen.add(url);
        list.push(url);
      }
    };

    try {
      for (const a of doc.querySelectorAll('a[href]')) {
        const href = a.getAttribute('href') || '';
        if (!href || /^javascript:/i.test(href) || href === '#') continue;
        if (ATS_APPLY_RE.test(href)) push(ats, absoluteUrl(href));
        if (isApplyLabelled(a)) push(labelled, absoluteUrl(href));
      }
      for (const el of doc.querySelectorAll('button, input[type=submit], input[type=button], [role=button]')) {
        if (!isApplyLabelled(el)) continue;
        const anchor = typeof el.closest === 'function' ? el.closest('a[href]') : null;
        if (anchor) {
          push(labelled, absoluteUrl(anchor.getAttribute('href') || ''));
          continue;
        }
        const form = el.form || (typeof el.closest === 'function' ? el.closest('form') : null);
        const action = form ? form.getAttribute('action') : '';
        if (action) push(labelled, absoluteUrl(action));
      }
    } catch (_e) {
      /* best effort — a broken link scan must never break detection */
    }

    return { applyUrl: ats[0] || labelled[0] || null, applyLinks: [...ats, ...labelled] };
  }

  // -------------------------------------------------------------------------
  // Generic fallback: score candidate blocks by marker density + length
  // -------------------------------------------------------------------------

  function genericExtract(doc) {
    let best = null;
    let bestScore = 0;

    const candidates = doc.querySelectorAll(
      'main, article, section, div, td, [role="main"], [class*="job"], [class*="description"]'
    );
    const limit = Math.min(candidates.length, 5000);
    for (let i = 0; i < limit; i++) {
      const el = candidates[i];
      // Skip tiny containers; we want the deepest text-rich block.
      if (el.children.length > 40) continue;
      const text = cleanText(el.textContent || '');
      const words = wordCount(text);
      if (words < MIN_WORDS || text.length > 60000) continue;
      const markers = countMarkers(text);
      if (markers < MIN_MARKERS) continue;
      // Prefer more markers and longer (but not absurd) text; deterministic.
      const score = markers * 100 + Math.min(words, 1200) / 10;
      if (score > bestScore) {
        bestScore = score;
        best = { el, text, markers };
      }
    }

    if (!best) return { title: '', company: '', text: '', container: null };

    // Title: page <h1>, else <title> before separators.
    let title = '';
    const h1 = doc.querySelector('h1');
    if (h1) {
      const t = cleanText(h1.textContent || '');
      if (t && t.length <= 90) title = t;
    }
    if (!title) {
      const t = cleanText(doc.title || '').split(/\s*[|\u2013\u2014-]\s*/)[0];
      if (t) title = t;
    }

    // Company: "… at <Company>" near the top of the detected block, else ''.
    let company = '';
    const at = best.text.match(/\bat\s+([A-Z][A-Za-z0-9&.'\-]+(?:\s+[A-Z][A-Za-z0-9&.'\-]+){0,2})/);
    if (at) company = at[1].trim();
    if (!company) {
      const og = doc.querySelector('meta[property="og:site_name"]');
      if (og) company = cleanText(og.getAttribute('content') || '');
    }

    return { title, company, text: best.text, container: best.el };
  }

  // -------------------------------------------------------------------------
  // JSON-LD X-Ray (v3): find an embedded JobPosting object — DOM parse only,
  // never any network. Looks at script[type="application/ld+json"] directly
  // and in @graph arrays, plus __NEXT_DATA__-style blobs in other <script>
  // texts (targeted "@type":"JobPosting" probe → JSON.parse attempt).
  // -------------------------------------------------------------------------

  const JOBPOSTING_PROBE_RE = /"@type"\s*:\s*"JobPosting"/i;
  const MAX_SCRIPT_TEXT_CHARS = 400000;
  const MAX_BACKTRACK_STEPS = 60;

  function isJobPostingNode(node) {
    if (!node || typeof node !== 'object') return false;
    const t = node['@type'];
    if (typeof t === 'string') return t.toLowerCase() === 'jobposting';
    if (Array.isArray(t)) return t.some((x) => String(x).toLowerCase() === 'jobposting');
    return false;
  }

  /** Recursively find a JobPosting object (direct, in @graph, or nested). */
  function deepFindJobPosting(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 12) return null;
    if (isJobPostingNode(node)) return node;
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = deepFindJobPosting(item, depth + 1);
        if (found) return found;
      }
      return null;
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') {
        const found = deepFindJobPosting(value, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  /**
   * Extract a balanced, string-aware {…} slice that CONTAINS the probe match:
   * walk backward from the match to candidate '{' positions and take the
   * forward depth-scan for its matching '}'. First JSON.parse-able slice wins.
   */
  function extractBalancedAround(text, matchIdx) {
    const forward = (start) => {
      let depth = 0;
      let inStr = false;
      let esc = false;
      for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === '"') { inStr = !inStr; continue; }
        if (inStr) continue;
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) return i;
        }
      }
      return -1;
    };
    let brace = text.lastIndexOf('{', matchIdx);
    for (let step = 0; brace !== -1 && step < MAX_BACKTRACK_STEPS; step++) {
      const end = forward(brace);
      if (end !== -1) {
        const slice = text.slice(brace, end + 1);
        try {
          return JSON.parse(slice);
        } catch (_e) { /* try an outer brace */ }
      }
      brace = text.lastIndexOf('{', brace - 1);
    }
    return null;
  }

  /** Normalize a raw JobPosting node into the jdJsonLd payload shape. */
  function normalizeJobPosting(jp) {
    if (!jp) return null;
    const out = {};
    const keep = (key, v) => {
      const s = cleanText(String(v || ''));
      if (s) out[key] = s;
    };
    keep('datePosted', jp.datePosted);
    keep('validThrough', jp.validThrough);
    if (jp.employmentType) {
      const list = Array.isArray(jp.employmentType) ? jp.employmentType : [jp.employmentType];
      keep('employmentType', list.join(', '));
    }
    // baseSalary: {value:{minValue,maxValue,currency}} | {value:{...text}} | {text}
    try {
      const v = jp.baseSalary && (jp.baseSalary.value || jp.baseSalary);
      if (v && typeof v === 'object') {
        const salary = {};
        const num = (x) => (x == null ? '' : String(x));
        if (num(v.minValue)) salary.minValue = num(v.minValue);
        if (num(v.maxValue)) salary.maxValue = num(v.maxValue);
        if (v.unitText) salary.unitText = cleanText(String(v.unitText));
        // JSON-LD puts currency on the MonetaryAmount (jp.baseSalary),
        // though some sites put it on the value object — accept both.
        const cur = v.currency || (jp.baseSalary && jp.baseSalary.currency);
        if (cur) salary.currency = cleanText(String(cur));
        const txt = cleanText(String(v.text || v.value || ''));
        if (txt) salary.text = txt;
        if (Object.keys(salary).length) out.baseSalary = salary;
      } else if (typeof jp.baseSalary === 'string' || typeof jp.baseSalary === 'number') {
        out.baseSalary = { text: cleanText(String(jp.baseSalary)) };
      }
    } catch (_e) { /* best effort */ }
    const org = jp.hiringOrganization && jp.hiringOrganization.name;
    if (org) out.hiringOrganization = cleanText(String(org));
    if (jp.applicantCount != null) keep('applicantCount', jp.applicantCount);
    if (jp.directApply != null) keep('directApply', jp.directApply);
    return Object.keys(out).length ? out : null;
  }

  /** Scan the page's <script> texts for an embedded JobPosting. */
  function extractJsonLd(doc) {
    try {
      // 1) Explicit JSON-LD scripts.
      for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
        const text = stripZeroWidth(script.textContent || '');
        if (!text) continue;
        try {
          const found = deepFindJobPosting(JSON.parse(text));
          if (found) return normalizeJobPosting(found);
        } catch (_e) { /* malformed JSON-LD — try the generic probe below */ }
        if (JOBPOSTING_PROBE_RE.test(text)) {
          const m = text.match(JOBPOSTING_PROBE_RE);
          const parsed = extractBalancedAround(text, m.index + m[0].length);
          const found = parsed && deepFindJobPosting(parsed);
          if (found) return normalizeJobPosting(found);
        }
      }
      // 2) Other script blobs (__NEXT_DATA__ style): targeted probe first so
      //    we never JSON.parse every script on the page.
      for (const script of doc.querySelectorAll('script:not([type="application/ld+json"])')) {
        const type = (script.getAttribute('type') || '').toLowerCase();
        if (type && !/^(text|application)\/(javascript|json|ld\+json)/.test(type)) continue;
        const text = stripZeroWidth(script.textContent || '');
        if (!text || text.length > MAX_SCRIPT_TEXT_CHARS) continue;
        if (!JOBPOSTING_PROBE_RE.test(text)) continue;
        try {
          const found = deepFindJobPosting(JSON.parse(text));
          if (found) return normalizeJobPosting(found);
        } catch (_e) { /* fall through to the balanced-slice extraction */ }
        const m = text.match(JOBPOSTING_PROBE_RE);
        const parsed = extractBalancedAround(text, m.index + m[0].length);
        const found = parsed && deepFindJobPosting(parsed);
        if (found) return normalizeJobPosting(found);
      }
    } catch (_e) { /* never break detection over JSON-LD */ }
    return null;
  }

  // -------------------------------------------------------------------------
  // Scanning
  // -------------------------------------------------------------------------

  let lastSentHash = '';
  let lastJd = null;        // last detected JD (so JD_SCAN_REQ can re-serve it)
  let lastContainer = null; // element that contained the last detected JD text

  function detect() {
    try {
      const url = new URL(location.href);
      let title = '';
      let company = '';
      let text = '';
      let container = null;

      for (const adapter of SITE_ADAPTERS) {
        if (!adapter.match(url)) continue;
        const r = adapter.extract(document);
        title = r.title;
        company = r.company;
        text = r.text;
        container = r.container;
        break;
      }

      if (!text || wordCount(text) < MIN_WORDS) {
        const r = genericExtract(document);
        if (!r.title && !title) title = r.title;
        if (!company) company = r.company;
        // Prefer adapter text; only fall back when the adapter found little.
        if (wordCount(text) < MIN_WORDS) {
          text = r.text;
          container = r.container;
        }
      }

      if (!text || wordCount(text) < MIN_WORDS) return null;

      title = cleanText(title).slice(0, 120);
      company = cleanText(company).slice(0, 80);
      text = text.slice(0, MAX_TEXT_CHARS);

      const hash = title + '|' + company + '|' + text.slice(0, 2000);
      if (hash === lastSentHash) return 'unchanged';
      lastSentHash = hash;
      lastContainer = container;
      lastJd = {
        title,
        company,
        text,
        url: location.href,
        site: detectSite(url),
        jdJsonLd: extractJsonLd(document),
        ...collectApplyLinks(document)
      };
      return lastJd;
    } catch (_e) {
      return null; // never break the page
    }
  }

  function detectSite(url) {
    for (const adapter of SITE_ADAPTERS) {
      if (adapter.match(url)) return adapter.site;
    }
    return 'generic';
  }

  function report() {
    const jd = detect();
    if (jd === 'unchanged') return;
    if (jd) {
      try {
        // Notification only — .catch so a momentarily unavailable SW never
      // surfaces an unhandled rejection on the page (same as auto-fill.js).
        chrome.runtime.sendMessage({ type: 'JD_DETECTED', jd }).catch(() => {});
      } catch (_e) { /* SW unavailable — ignore */ }
    }
  }

  // -------------------------------------------------------------------------
  // Dealbreaker banner (v3, SHOW_BANNER) — top frame only, fixed overlay.
  // -------------------------------------------------------------------------

  function removeBanner() {
    const old = document.getElementById('applypilot-dealbreaker-banner');
    if (old) old.remove();
  }

  function showBanner(triggered) {
    if (!IS_TOP_FRAME) return;
    try {
      removeBanner();
      const list = Array.isArray(triggered) ? triggered : [];
      if (!list.length) return;

      const banner = document.createElement('div');
      banner.id = 'applypilot-dealbreaker-banner';
      banner.className = 'ap-banner';
      banner.style.cssText =
        'position:fixed;top:0;left:0;right:0;z-index:2147483647;margin:0;' +
        'background:#dc2626;color:#fff;padding:10px 34px 10px 14px;' +
        'font:13px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;' +
        'border-bottom:2px solid #991b1b;box-shadow:0 4px 14px rgba(15,23,42,.35);' +
        'pointer-events:auto;';

      const title = document.createElement('div');
      title.className = 'ap-banner-title';
      title.textContent = 'ApplyPilot — dealbreaker alert';
      banner.appendChild(title);

      for (const t of list.slice(0, 8)) {
        const item = document.createElement('div');
        item.className = 'ap-banner-item';
        const parts = [];
        if (t && typeof t === 'object') {
          if (t.rule) parts.push(String(t.rule));
          if (t.message) parts.push(String(t.message));
        }
        item.textContent = `• ${(parts.join(': ') || String(t)).trim()}`;
        banner.appendChild(item);
      }

      const close = document.createElement('button');
      close.className = 'ap-banner-close';
      close.type = 'button';
      close.textContent = 'Dismiss';
      close.style.cssText =
        'position:absolute;top:6px;right:10px;border:0;border-radius:6px;' +
        'background:rgba(255,255,255,.18);color:#fff;font-weight:600;font-size:12px;' +
        'padding:3px 10px;cursor:pointer;';
      close.addEventListener('click', removeBanner);
      banner.appendChild(close);

      document.documentElement.appendChild(banner);
    } catch (_e) { /* never break the page */ }
  }

  // -------------------------------------------------------------------------
  // Keyword heatmap (v3, HIGHLIGHT_JD) — CSS Custom Highlight API when
  // available; chips fallback otherwise. Neither path mutates the JD text.
  // -------------------------------------------------------------------------

  const HIGHLIGHT_STYLE_ID = 'applypilot-jd-highlight-style';

  function injectHighlightStyles() {
    if (document.getElementById(HIGHLIGHT_STYLE_ID)) return;
    try {
      const style = document.createElement('style');
      style.id = HIGHLIGHT_STYLE_ID;
      style.textContent =
        '::highlight(ap-match){background-color:#bbf7d0;color:#14532d}' +
        '::highlight(ap-miss){background-color:#fecaca;text-decoration:underline 2px #b91c1c}';
      (document.head || document.documentElement).appendChild(style);
    } catch (_e) { /* ignore */ }
  }

  /** Case-insensitive first-occurrence Range for each phrase in container. */
  function findRanges(container, phrases) {
    const ranges = [];
    const texts = [];
    try {
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) texts.push(walker.currentNode);
    } catch (_e) {
      return ranges;
    }
    for (const phrase of phrases) {
      const needle = String(phrase || '').toLowerCase().trim();
      if (!needle) continue;
      for (const node of texts) {
        const hay = (node.nodeValue || '').toLowerCase();
        const idx = hay.indexOf(needle);
        if (idx !== -1) {
          try {
            const r = document.createRange();
            r.setStart(node, idx);
            r.setEnd(node, idx + needle.length);
            ranges.push(r);
          } catch (_e) { /* skip this phrase */ }
          break; // first occurrence only
        }
      }
    }
    return ranges;
  }

  function clearHighlights() {
    try {
      if (CSS.highlights) {
        CSS.highlights.delete('ap-match');
        CSS.highlights.delete('ap-miss');
      }
      removeLegend();
    } catch (_e) { /* ignore */ }
  }

  function removeLegend() {
    const old = document.getElementById('applypilot-jd-chips-legend');
    if (old) old.remove();
  }

  /** Chips row used by both fallback renderings. */
  function buildChipsRow(kind, phrases) {
    const row = document.createElement('div');
    row.className = 'ap-chip-row';
    for (const p of phrases.slice(0, 20)) {
      const chip = document.createElement('span');
      chip.className = 'ap-chip ' + kind;
      chip.textContent = String(p || '').trim().slice(0, 40);
      row.appendChild(chip);
    }
    return row;
  }

  /** Chips in the auto-fill overlay panel when it exists, else a floating
   *  dismissible legend box. No DOM mutation of the JD text either way. */
  function renderChipsFallback(matched, missing) {
    try {
      const host = document.getElementById('applypilot-autofill-host');
      const root = host && host.shadowRoot;
      if (root) {
        const existing = root.querySelector('.ap-chips');
        if (existing) existing.remove();
        const panel = root.querySelector('.ap-panel');
        if (panel) {
          const box = document.createElement('div');
          box.className = 'ap-chips';
          const t = document.createElement('div');
          t.className = 'ap-chips-title';
          t.textContent = `JD keywords — matched: ${matched.length}, missing: ${missing.length}`;
          box.appendChild(t);
          if (matched.length) box.appendChild(buildChipsRow('match', matched));
          if (missing.length) box.appendChild(buildChipsRow('miss', missing));
          panel.appendChild(box);
          return;
        }
      }
      // Floating legend (inline styles — content.css is not loaded in the
      // page DOM, only inside the overlay shadow root).
      removeLegend();
      const legend = document.createElement('div');
      legend.id = 'applypilot-jd-chips-legend';
      legend.className = 'ap-chips-legend';
      legend.style.cssText =
        'position:fixed;top:64px;right:16px;z-index:2147483645;background:#fff;' +
        'border:1px solid #e2e8f0;border-radius:10px;box-shadow:0 8px 30px rgba(15,23,42,.25);' +
        'padding:10px 12px;max-width:260px;font:12px/1.5 system-ui,sans-serif;color:#0f172a;pointer-events:auto;';
      const t = document.createElement('div');
      t.style.cssText = 'font-weight:700;margin:2px 0 6px;';
      t.textContent = `ApplyPilot — JD keywords: ${matched.length} matched, ${missing.length} missing`;
      legend.appendChild(t);
      if (matched.length) legend.appendChild(buildChipsRow('match', matched));
      if (missing.length) legend.appendChild(buildChipsRow('miss', missing));
      for (const row of legend.querySelectorAll('.ap-chip-row')) {
        row.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;margin-bottom:4px;';
      }
      for (const chip of legend.querySelectorAll('.ap-chip')) {
        chip.style.cssText = chip.className.includes('match')
          ? 'border-radius:999px;padding:2px 8px;font-size:11px;font-weight:600;background:#dcfce7;color:#15803d;'
          : 'border-radius:999px;padding:2px 8px;font-size:11px;font-weight:600;background:#fee2e2;color:#b91c1c;';
      }
      const close = document.createElement('button');
      close.type = 'button';
      close.textContent = 'Dismiss';
      close.style.cssText =
        'border:0;border-radius:8px;background:#e2e8f0;color:#0f172a;font-weight:600;' +
        'font-size:12px;padding:4px 10px;cursor:pointer;margin-top:6px;';
      close.addEventListener('click', removeLegend);
      legend.appendChild(close);
      document.documentElement.appendChild(legend);
    } catch (_e) { /* never break the page */ }
  }

  function onHighlightJd(msg) {
    try {
      const matched = (Array.isArray(msg && msg.matched) ? msg.matched : []).map(String).filter((s) => s.trim());
      const missing = (Array.isArray(msg && msg.missing) ? msg.missing : []).map(String).filter((s) => s.trim());
      clearHighlights();
      // Empty/absent lists (or an explicit clear) mean "remove highlights".
      if (!matched.length && !missing.length) return;

      const container = (lastContainer && lastContainer.isConnected) ? lastContainer : document.body;
      if (!container) return;

      if (typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function') {
        injectHighlightStyles();
        const matchRanges = findRanges(container, matched);
        const missRanges = findRanges(container, missing);
        if (matchRanges.length) CSS.highlights.set('ap-match', new Highlight(...matchRanges));
        if (missRanges.length) CSS.highlights.set('ap-miss', new Highlight(...missRanges));
      } else {
        renderChipsFallback(matched, missing);
      }
    } catch (_e) { /* never break the page */ }
  }

  // -------------------------------------------------------------------------
  // Listeners (armed only after the paused-domains check has completed)
  // -------------------------------------------------------------------------

  function onRuntimeMessage(msg, _sender, sendResponse) {
    if (!msg) return false;
    if (msg.type === 'JD_SCAN_REQ') {
      let jd = null;
      try {
        jd = detect();
        // 'unchanged' means the same JD is still on the page — re-serve it
        // instead of wrongly reporting "no job detected".
        if (jd === 'unchanged') jd = lastJd;
      } catch (_e) {
        jd = null;
      }
      if (jd) {
        lastSentHash = jd.title + '|' + jd.company + '|' + jd.text.slice(0, 2000);
        sendResponse({ type: 'JD_DETECTED', jd });
        return false; // synchronous response
      }
      // This frame found nothing. Delay JD_NONE so a frame that DID find a
      // JD (top frame or an iframe — JD_SCAN_REQ now reaches all frames)
      // wins the multi-frame response race.
      setTimeout(() => {
        try { sendResponse({ type: 'JD_NONE' }); } catch (_e) { /* port closed */ }
      }, SCAN_NONE_DELAY_MS);
      return true; // async response
    }
    if (msg.type === 'SHOW_BANNER') {
      showBanner(msg.triggered);
      return false;
    }
    if (msg.type === 'HIGHLIGHT_JD') {
      onHighlightJd(msg);
      return false;
    }
    return false;
  }

  // Initial scan + debounced observer for SPA pages.
  let debounceTimer = null;
  function scheduleReport() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(report, SCAN_DEBOUNCE_MS);
  }

  let observer = null;

  function arm() {
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
    observer = new MutationObserver((mutations) => {
      // Only rescan when text actually changed (ignore pure attribute tweaks).
      for (const m of mutations) {
        if (m.type === 'childList' && m.addedNodes.length > 0) {
          scheduleReport();
          return;
        }
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });

    // Passive reporting stays top-frame-only: with all_frames:true an iframe
    // spamming JD_DETECTED could flip the tab's job context. Frames still
    // answer JD_SCAN_REQ (see onRuntimeMessage), so a JD living in an iframe
    // is found on demand by the SW.
    if (IS_TOP_FRAME) scheduleReport();
  }

  function disarm() {
    try { chrome.runtime.onMessage.removeListener(onRuntimeMessage); } catch (_e) { /* ignore */ }
    try { if (observer) observer.disconnect(); } catch (_e) { /* ignore */ }
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
    try { clearHighlights(); } catch (_e) { /* ignore */ }
  }

  // -------------------------------------------------------------------------
  // Paused domains (v3): settings.pausedDomains is read from storage BEFORE
  // any listener is armed — nothing is detected or sent until the settings
  // load confirms this host is active. The cache is then kept fresh via
  // chrome.storage.onChanged; a host that becomes paused is fully disarmed.
  // -------------------------------------------------------------------------

  let pausedDomains = [];
  let armed = false;

  function isPausedHost() {
    const host = location.hostname;
    return pausedDomains.some((d) => {
      const domain = String(d || '').trim().toLowerCase();
      if (!domain) return false;
      return host === domain || host.endsWith('.' + domain);
    });
  }

  function syncPauseState() {
    if (isPausedHost()) {
      if (armed) disarm();
      armed = false;
    } else if (!armed) {
      armed = true;
      arm();
    }
  }

  async function init() {
    try {
      const stored = await chrome.storage.local.get('settings');
      pausedDomains = (stored && stored.settings && Array.isArray(stored.settings.pausedDomains))
        ? stored.settings.pausedDomains.map(String)
        : [];
    } catch (_e) {
      pausedDomains = []; // storage unavailable → assume active (best effort)
    }
    if (isPausedHost()) return; // paused — clean exit, no listeners at all
    syncPauseState();

    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes.settings) return;
        const next = changes.settings.newValue;
        pausedDomains = (next && Array.isArray(next.pausedDomains)) ? next.pausedDomains.map(String) : [];
        syncPauseState();
      });
    } catch (_e) { /* storage events unavailable — cache stays as loaded */ }
  }

  init();
})();
