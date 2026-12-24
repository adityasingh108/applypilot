# ApplyPilot — AI Job Application Copilot

ApplyPilot is a Chrome extension (Manifest V3) that helps you tailor your resume
to any job description, check your ATS score, auto-fill application forms, and
track every application — all locally in your browser.

v2 turns the popup into a **side panel** (Chrome 114+), keeps the job context
when you navigate from a job posting to the application form (even across
origins like Workday), records every visited job page in a **History** tab, and
defaults tailoring to an **LLM backend** (NVIDIA NIM, `qwen/qwen4-35b-a3b`)
with automatic fallback to the built-in local heuristic engine.

## Requirements

- **Chrome 114 or newer** for the side panel. The manifest still allows 111+:
  the service worker feature-detects `chrome.sidePanel`, so on Chrome 111–113
  everything works except that clicking the toolbar icon does not open the
  panel (no popup is defined anymore). Use Chrome 114+ to get the sidebar.
- No account, no server: your profile, sessions, applications, settings and
  history live in `chrome.storage.local` on your device.

## Features

1. **AI resume tailoring** — paste a job description and your resume is
   rewritten from your real experience. The engine never invents employers,
   roles, dates or credentials: it re-leads bullets with job-description
   keywords your experience already supports, adds a summary per role, and
   adds missing keywords only when they already appear in your skills list.
   Every edit is shown on its own line with **Keep / Dismiss**. By default this
   calls the configured LLM (see *AI backend* below); on any error or timeout
   it falls back to the local heuristic engine, so tailoring always works.
2. **Resume import + formatting** — import your resume by pasting text,
   uploading a `.txt` / `.md` file, or loading a `.json` profile. Export the
   result as a Word document (`.docx`, generated in pure JS — no libraries) or
   as a print-ready PDF view.
3. **Auto-apply copilot** — open an application form, and ApplyPilot fills it
   page by page: name, email, phone, location, LinkedIn/GitHub/portfolio URLs,
   yes/no questions, cover letter, and v2 also job-title / "how did you hear"
   answers taken from the tab's real job context (never guessed when no
   context exists). It clicks **Next/Continue** for you and **always stops
   before the final submit** — you review and submit yourself.
4. **ATS score checker** — a 0–100 score with a category breakdown (contact,
   headings, keywords, bullets, format), a list of flagged issues sorted by
   severity, one-click fixes, and a projected score that shows what you would
   get after fixing them.
5. **Skills gap analysis + job fit** — detect the job posting on the active
   tab (LinkedIn, Indeed, Naukri, Internshala, Workday + a generic fallback),
   see your match percentage and named skill gaps, and tailor to it in one
   click. The Jobs tab also shows a **demo job feed** (clearly labeled —
   there is no live job backend) with per-job fit badges.
6. **Per-tab job context that survives navigation (v2)** — when a job
   description is detected, ApplyPilot remembers it for that tab. Click
   **Apply** and land on the company's application site (often a new origin,
   e.g. Workday): the context is still there, so the Dashboard's *Current tab*
   card still shows the role and can prefill tailoring and auto-fill. If the
   application opens in a **new tab**, the child tab inherits a copy. The
   toolbar badge shows what ApplyPilot sees: **JD** (job detected on this
   tab), **FORM** (application form detected) or nothing. Context is cleared
   per tab from the card's **Clear context** button or by closing the tab.
7. **Visited-jobs History (v2)** — every job page you open is recorded
   automatically: title, company, site, page URL, the best **apply link**
   found on the page (Workday/Greenhouse/Lever/SmartRecruiters/iCIMS/Jobvite/
   Ashby/BambooHR or an "Apply"-labelled control), the description text and a
   keyword analysis, first/last seen and visit counts. Revisits dedupe by
   normalized URL (tracking params and hashes stripped). Filter, sort by
   recency or visits, reopen or apply from a row, prefill the Tailor tab,
   or delete entries (double-confirmed "Clear history").
8. **Application tracker** — every tailored version is saved with its job.
   Statuses: applied / interview / offer / rejected / saved. Each entry
   expands into a side-by-side original vs. tailored diff.
9. **Resume builder** — 3 ATS-friendly templates (Clean, Compact, Classic)
   filled from your profile, with a live preview and PDF / Word export.
10. **Free plan quota** — a weekly free tailoring counter (default 3/week,
    configurable in Settings) shown in the UI, with an "Unlimited" upgrade
    placeholder. The upgrade flow is a demo — **no payments are wired up**.

## Install (Load unpacked)

1. Download or clone this folder (`applypilot/`).
2. Open Chrome (114+) and go to `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the `applypilot/` folder.
5. Pin ApplyPilot to the toolbar. Clicking the icon opens the **side panel**,
   which stays open while you switch tabs and browse — it always shows the
   context of the tab you are looking at.

Keyboard shortcut: **Alt+Shift+A** analyzes the current page for a job
description.

## How to use each tab

- **Dashboard** — quota widget, application pipeline, the live **Current tab**
  card (detected job title/company/site, apply link, and buttons *Tailor to
  this job*, *Auto-fill this form* — enabled only when an application form is
  detected — and *Clear context*), plus **Detect now** when nothing is
  detected yet, recent applications and quick actions. The card refreshes
  live as you switch tabs or navigate.
- **Resume** — import (paste text / upload `.txt` `.md` `.json` / demo
  profile), then edit everything: basics, links, summary, skills, experience
  bullets, education, projects and certifications. **Save profile** when done.
- **Tailor** — paste a job description (title/company/URL optional), press
  **Tailor my resume**, review each edit (Keep / Dismiss / Undo), then
  **Save to tracker**, **Auto-fill on this page**, or export
  (`.docx` / PDF). The Dashboard's and History's *Tailor* actions prefill
  these fields for you.
- **ATS Score** — press **Score my resume** to get the 0–100 score, the
  breakdown, issue cards with one-click **Fix** buttons and the projected
  score after fixing.
- **Jobs** — the demo feed (labeled as demo) with fit badges and skill gaps
  computed against your loaded profile; the "score any real job page" hint
  links to the Dashboard flow.
- **Tracker** — filter by status, change statuses, click a row to see the
  original vs. tailored diff for that session.
- **History** — the job pages you visited, recorded automatically (see
  feature 7). Nothing here is manual; pages are recorded when a job
  description is detected.
- **Builder** — pick a template, refresh the preview from your profile,
  export PDF (print view) or `.docx`.
- **Settings** — AI backend (endpoint / API key / model with **Test
  connection** and a live status line), auto-fill on/off, default template,
  weekly quota limit, and a double-confirmed "clear all data".

## AI backend (v2)

- Tailoring defaults to **NVIDIA NIM** (`https://integrate.api.nvidia.com/v1/chat/completions`)
  with the model **`qwen/qwen4-35b-a3b`** (thinking mode disabled for clean
  JSON output). Calls are standard OpenAI-shaped chat completions with a 30 s
  timeout; any failure — network, HTTP error, malformed JSON, edits that do
  not correspond to your real bullets — falls back to the **local heuristic
  engine**, which runs entirely on your machine.
- **A default API key was embedded at build time** so the build works out of
  the box. If you share this build with anyone, **replace or rotate the key
  first** (Settings → API key, or in the service worker's defaults) — the
  embedded key ships inside the extension and must be treated as public.
- The key is stored locally and is **only ever sent to the endpoint
  configured in Settings**. No other network feature exists: profile,
  history, sessions and tracker data never leave your browser.

## Message architecture

All UI logic runs in the side panel; all state lives in `chrome.storage.local`
and is read/written **only through the service worker** (the UI never touches
storage directly). Content scripts detect job descriptions and application
forms, and fill forms. The service worker keeps a per-tab job-context map
(`tabJobs`) and form map (`tabForms`), broadcasts `TAB_UPDATED` whenever the
active tab or its context changes so the panel always reflects what you are
looking at, and persists visited job pages to the `jobHistory` storage key.

```
+------------------+  chrome.runtime   +---------------------+
|  ui/popup/*.js   | <--- messages ---> | background/         |
|  (9 tabs + router)                    |  service-worker.js  |
+------------------+                   +----------+----------+
                                            |          |
                       chrome.storage.local |          | chrome.tabs / scripting
                       (profile, sessions, |          v
                        applications,       |   +---------------------------+
                        settings, quota,   |   | content/job-detector.js  |
                        jobHistory)        |   | content/auto-fill.js      |
                                           |   +---------------------------+
```

Message types (UI → SW): `GET_STATE`, `SAVE_PROFILE`, `SAVE_SETTINGS`,
`IMPORT_RESUME_TEXT`, `ANALYZE_JD`, `TAILOR`, `SET_EDIT_STATUS`, `SCORE_ATS`,
`APPLY_EDIT_FIX`, `PROJECTION`, `SAVE_APPLICATION`, `UPDATE_APPLICATION`,
`GET_DIFF`, `FIT_SCORE`, `EXPORT_DOCX`, `EXPORT_PDF`, `AUTOFILL_START`,
`ANALYZE_PAGE_REQ`, `AI_TEST`, `CLEAR_DATA`, plus the v2 additions
`GET_TAB_CONTEXT`, `GET_HISTORY`, `DELETE_HISTORY_ITEM`, `CLEAR_HISTORY` and
`CLEAR_TAB_CONTEXT` (alias `TAB_CONTEXT_REMOVED`).
Content ↔ SW: `JD_SCAN_REQ` / `JD_DETECTED` / `JD_NONE`, `FORM_DETECTED` and
`AUTOFILL_RUN` / `AUTOFILL_PROGRESS` / `AUTOFILL_DONE` / `AUTOFILL_BLOCKED`
(progress is relayed to the panel when it is open).
SW → panel broadcast: `TAB_UPDATED` `{tabId, url, job, form}` — the panel
refreshes its Current-tab card whenever the tab you are looking at changes.

Pure logic (parsing, JD analysis, tailoring, ATS scoring, `.docx` generation)
lives in `core/*.js` — plain ES modules with zero `chrome.*` and zero DOM
access, so they are unit-testable in Node.

## Privacy

- All data (profile, sessions, applications, settings, quota, visited-job
  history, per-tab context) is stored in `chrome.storage.local` on your
  device — no server, no account, no telemetry, no analytics.
- The only network feature is the **AI tailoring endpoint** configured in
  Settings (NVIDIA NIM by default): the resume JSON and the job description
  text are sent to that endpoint, with the key, for tailoring and connection
  tests. Nothing else ever leaves your browser. Remove the key in Settings to
  stay fully offline on the local heuristic engine.
- The resume `.docx` is generated in-memory in pure JavaScript — the file
  never round-trips through a server.
- Auto-fill never types passwords or payment/card fields, and never guesses
  on questions it cannot map from your profile or the tab's job context (it
  highlights them for you instead).

## Why broad host permissions?

ApplyPilot requests `host_permissions: ["<all_urls>"]` because the auto-apply
copilot must be able to read the job posting and fill application forms on
**any** career site you visit — there is no fixed list of application-form
domains, and each company's Workday/Greenhouse/Lever/custom portal lives on a
different host. The content scripts are strictly read-only for detection
(`job-detector.js` never modifies the page) and `auto-fill.js` only acts when
you start it explicitly from the panel. Of pages you visit, only detected job
pages are stored locally (History); nothing is transmitted.

## Honest limitations

- **Tab context is in-memory** — the per-tab job context and the JD/FORM
  badges live in the service worker's memory. They survive tab switches and
  navigations, but are lost when the browser restarts or the service worker is
  updated (visited-job History, in contrast, is persisted). The context also
  assumes the application form belongs to the most recently detected job on
  that tab.
- **Form detection is a heuristic** — a page is flagged as an application form
  when it has a `<form>` (or ≥5 visible text inputs/selects) plus marker text
  like "apply", "upload your resume" or "work authorization". It can miss
  heavily customized portals or briefly flag non-application pages; auto-fill
  still only runs when you start it explicitly.
- **Key rotation** — the embedded default API key ships inside the extension.
  Treat it as public: rotate it at the provider and paste your own key in
  Settings before sharing the build (see *AI backend* above).
- **Demo job feed** — the Jobs tab shows bundled demo data; there is no live
  job-listing backend. "Score this page" on a real posting is the supported
  path.
- **File upload is manual** — browsers do not let scripts set
  `<input type=file>`. When a form needs your resume, ApplyPilot highlights
  the field and asks you to attach it yourself on the review panel.
- **Site selectors are best-effort** — LinkedIn, Indeed, Naukri, Internshala
  and Workday change their markup over time; every site adapter falls back to
  a generic detector, and auto-fill may miss unusual fields. Apply-link
  extraction is similarly best-effort.
- **Auto-apply stops before submit by design** — the copilot fills and clicks
  Next, but the final Submit button is always left to you.
- **Quota / upgrade is a demo** — the weekly limit and the "Unlimited" button
  are UI placeholders; no payments are implemented.
- **AI quality depends on the configured model** — the default
  `qwen/qwen4-35b-a3b` is used for tailoring only; the local heuristic engine
  is always available offline and on any AI failure.

## Development

Extension layout, the resume JSON model, the message API and the module
signatures are specified in `EXTENSION_CONTRACT.md`, with v2 amendments in
`EXTENSION_CONTRACT_V2.md` (repository root). Tests live outside the
extension tree:

```
scripts/applypilot-test/smoke-test.mjs       # core module smoke tests (Node)
scripts/applypilot-test/integration-test.mjs # cross-module integration tests
scripts/applypilot-test/tab-context-test.mjs # v2 tab-context state machine test
scripts/applypilot-test/verify-docx.py       # independent .docx verifier
scripts/check-ui-syntax.sh                   # node --check for all UI modules
scripts/ui-shots/                            # headless UI harnesses:
  harness.html        # mock service worker (fast UI smoke)
  harness-real.html  # REAL service worker loaded in-page (run-harness.sh)
```
