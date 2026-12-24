// ApplyPilot — content/job-detector.js
// Runs on http(s) pages (document_idle). Detects job descriptions via
// site-specific adapters (LinkedIn, Indeed, Naukri, Internshala, Workday)
// plus a generic fallback that scores text blocks by JD marker phrases.
// Strictly read-only: it never modifies the page or its styles.
// Guarded against double injection (SW may re-inject on demand).

(() => {
  if (window.__applypilotJobDetector) return;
  window.__applypilotJobDetector = true;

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
        const text = textOf(doc, [
          '.show-more-less-html__markup',
          '.jobs-description-content__text',
          '.description__text',
          '.jobs-box__html-content'
        ]);
        return { title, company, text };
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
        const text = textOf(doc, [
          '#jobDescriptionText',
          '[data-testid="jobDescriptionText"]',
          '.jobsearch-JobComponentDescription'
        ]);
        return { title, company, text };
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
        const text = textOf(doc, [
          '[class*="detailed-description"]',
          '[class*="job-description"]',
          '.jd-description',
          'styles_JDC__detailed-description__content'
        ]);
        return { title, company, text };
      }
    },
    {
      site: 'internshala',
      match: (url) => /(^|\.)internshala\.com$/i.test(url.hostname) && /\/jobs?\//.test(url.pathname),
      extract(doc) {
        const title = textOf(doc, ['h1', '.specific_job', 'title']);
        const company = textOf(doc, ['a[class*="company"]', '.company-name', 'a[href*="/company/"]']);
        const text = textOf(doc, ['.tabs_container', '[class*="description"]', '.internship_details']);
        return { title, company, text };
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
        const text = textOf(doc, [
          '[data-automation-id="jobPostingDescription"]',
          '[class*="job-description"]'
        ]);
        return { title, company, text };
      }
    }
  ];

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /** First selector that yields non-trivial text. */
  function textOf(doc, selectors) {
    for (const sel of selectors) {
      try {
        const el = doc.querySelector(sel);
        const t = el ? cleanText(el.textContent || '') : '';
        if (t) return t;
      } catch (_e) {
        /* invalid selector — skip */
      }
    }
    return '';
  }

  function cleanText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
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

    if (!best) return { title: '', company: '', text: '' };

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

    return { title, company, text: best.text };
  }

  // -------------------------------------------------------------------------
  // Scanning
  // -------------------------------------------------------------------------

  let lastSentHash = '';
  let lastJd = null; // last detected JD (so JD_SCAN_REQ can re-serve it)

  function detect() {
    try {
      const url = new URL(location.href);
      let title = '';
      let company = '';
      let text = '';

      for (const adapter of SITE_ADAPTERS) {
        if (!adapter.match(url)) continue;
        const r = adapter.extract(document);
        title = r.title;
        company = r.company;
        text = r.text;
        break;
      }

      if (!text || wordCount(text) < MIN_WORDS) {
        const r = genericExtract(document);
        if (!r.title && !title) title = r.title;
        if (!company) company = r.company;
        // Prefer adapter text; only fall back when the adapter found little.
        if (wordCount(text) < MIN_WORDS) text = r.text;
      }

      if (!text || wordCount(text) < MIN_WORDS) return null;

      title = cleanText(title).slice(0, 120);
      company = cleanText(company).slice(0, 80);
      text = text.slice(0, MAX_TEXT_CHARS);

      const hash = title + '|' + company + '|' + text.slice(0, 2000);
      if (hash === lastSentHash) return 'unchanged';
      lastSentHash = hash;
      lastJd = {
        title,
        company,
        text,
        url: location.href,
        site: detectSite(url),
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
  // Listeners
  // -------------------------------------------------------------------------

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== 'JD_SCAN_REQ') return false;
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
    } else {
      sendResponse({ type: 'JD_NONE' });
    }
    return false; // synchronous response
  });

  // Initial scan + debounced observer for SPA pages.
  let debounceTimer = null;
  function scheduleReport() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(report, SCAN_DEBOUNCE_MS);
  }

  const observer = new MutationObserver((mutations) => {
    // Only rescan when text actually changed (ignore pure attribute tweaks).
    for (const m of mutations) {
      if (m.type === 'childList' && m.addedNodes.length > 0) {
        scheduleReport();
        return;
      }
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  scheduleReport();
})();
