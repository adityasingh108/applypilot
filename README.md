# ApplyPilot — AI Job Application Copilot

ApplyPilot is a Chrome extension (Manifest V3) that helps you tailor your resume
to any job description, check your ATS score, auto-fill application forms, and
track every application — all locally in your browser.

By default, tailoring and scoring run on a **local heuristic engine**: your
resume and job descriptions never leave your machine. An optional AI endpoint
(user-configured, OpenAI-compatible) can be plugged in for tailoring; if it
fails, ApplyPilot falls back to the local engine automatically.

## Features

1. **AI resume tailoring** — paste a job description and your resume is
   rewritten from your real experience. The engine never invents employers,
   roles, dates or credentials: it re-leads bullets with job-description
   keywords your experience already supports, adds a summary per role, and
   adds missing keywords only when they already appear in your skills list.
   Every edit is shown on its own line with **Keep / Dismiss**.
2. **Resume import + formatting** — import your resume by pasting text,
   uploading a `.txt` / `.md` file, or loading a `.json` profile. Export the
   result as a Word document (`.docx`, generated in pure JS — no libraries) or
   as a print-ready PDF view.
3. **Auto-apply copilot** — open an application form, and ApplyPilot fills it
   page by page: name, email, phone, location, LinkedIn/GitHub/portfolio URLs,
   yes/no questions, cover letter. It clicks **Next/Continue** for you and
   **always stops before the final submit** — you review and submit yourself.
4. **ATS score checker** — a 0–100 score with a category breakdown (contact,
   headings, keywords, bullets, format), a list of flagged issues sorted by
   severity, one-click fixes, and a projected score that shows what you would
   get after fixing them.
5. **Skills gap analysis + job fit** — detect the job posting on the active
   tab (LinkedIn, Indeed, Naukri, Internshala, Workday + a generic fallback),
   see your match percentage and named skill gaps, and tailor to it in one
   click. The Jobs tab also shows a **demo job feed** (clearly labeled —
   there is no live job backend) with per-job fit badges.
6. **Application tracker** — every tailored version is saved with its job.
   Statuses: applied / interview / offer / rejected / saved. Each entry
   expands into a side-by-side original vs. tailored diff.
7. **Resume builder** — 3 ATS-friendly templates (Clean, Compact, Classic)
   filled from your profile, with a live preview and PDF / Word export.
8. **Free plan quota** — a weekly free tailoring counter (default 3/week,
   configurable in Settings) shown in the UI, with an "Unlimited" upgrade
   placeholder. The upgrade flow is a demo — **no payments are wired up**.

## Install (Load unpacked)

1. Download or clone this folder (`applypilot/`).
2. Open Chrome and go to `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the `applypilot/` folder.
5. Pin ApplyPilot to the toolbar and click the icon to open the popup.

Keyboard shortcut: **Alt+Shift+A** analyzes the current page for a job
description.

## How to use each tab

- **Dashboard** — quota widget, application pipeline, "Analyze this page"
  (detects the JD on the active tab and scores your fit), recent applications
  and quick actions.
- **Resume** — import (paste text / upload `.txt` `.md` `.json` / demo
  profile), then edit everything: basics, links, summary, skills, experience
  bullets, education, projects and certifications. **Save profile** when done.
- **Tailor** — paste a job description (title/company/URL optional), press
  **Tailor my resume**, review each edit (Keep / Dismiss / Undo), then
  **Save to tracker**, **Auto-fill on this page**, or export
  (`.docx` / PDF).
- **ATS Score** — press **Score my resume** to get the 0–100 score, the
  breakdown, issue cards with one-click **Fix** buttons and the projected
  score after fixing.
- **Jobs** — the demo feed (labeled as demo) with fit badges and skill gaps
  computed against your loaded profile; the "score any real job page" hint
  links to the Dashboard flow.
- **Tracker** — filter by status, change statuses, click a row to see the
  original vs. tailored diff for that session.
- **Builder** — pick a template, refresh the preview from your profile,
  export PDF (print view) or `.docx`.
- **Settings** — optional OpenAI-compatible endpoint / API key / model (with
  a **Test connection** button), auto-fill on/off, default template, weekly
  quota limit, and a double-confirmed "clear all data".

## Message architecture

All UI logic runs in the popup; all state lives in `chrome.storage.local` and
is read/written **only through the service worker** (the UI never touches
storage directly). Content scripts detect job descriptions and fill forms.

```
+------------------+  chrome.runtime   +---------------------+
|  ui/popup/*.js   | <--- messages ---> | background/         |
|  (8 tabs + router)                    |  service-worker.js  |
+------------------+                   +----------+----------+
                                            |          |
                       chrome.storage.local |          | chrome.tabs / scripting
                       (profile, sessions, |          v
                        applications,       |   +---------------------------+
                        settings, quota)   |   | content/job-detector.js  |
                                           |   | content/auto-fill.js      |
                                           |   +---------------------------+
```

Message types (UI → SW): `GET_STATE`, `SAVE_PROFILE`, `SAVE_SETTINGS`,
`IMPORT_RESUME_TEXT`, `ANALYZE_JD`, `TAILOR`, `SET_EDIT_STATUS`, `SCORE_ATS`,
`APPLY_EDIT_FIX`, `PROJECTION`, `SAVE_APPLICATION`, `UPDATE_APPLICATION`,
`GET_DIFF`, `FIT_SCORE`, `EXPORT_DOCX`, `EXPORT_PDF`, `AUTOFILL_START`,
`ANALYZE_PAGE_REQ`, `AI_TEST`, `CLEAR_DATA`.
Content ↔ SW: `JD_SCAN_REQ` / `JD_DETECTED` / `JD_NONE` and
`AUTOFILL_RUN` / `AUTOFILL_PROGRESS` / `AUTOFILL_DONE` / `AUTOFILL_BLOCKED`
(progress is relayed to the popup when it is open).

Pure logic (parsing, JD analysis, tailoring, ATS scoring, `.docx` generation)
lives in `core/*.js` — plain ES modules with zero `chrome.*` and zero DOM
access, so they are unit-testable in Node.

## Privacy

- **Local-first**: the default tailoring and scoring engine is a heuristic
  that runs entirely on your machine. Nothing is sent anywhere.
- All data (profile, sessions, applications, settings, quota) is stored in
  `chrome.storage.local` on your device — no server, no account.
- The only network feature is the **optional** AI endpoint you configure in
  Settings; the key is stored locally and only sent to the endpoint you
  entered. No telemetry, no analytics, no tracking.
- The resume `.docx` is generated in-memory in pure JavaScript — the file
  never round-trips through a server.
- Auto-fill never types passwords or payment/card fields, and never guesses
  on questions it cannot map from your profile (it highlights them for you
  instead).

## Why broad host permissions?

ApplyPilot requests `host_permissions: ["<all_urls>"]` because the auto-apply
copilot must be able to read the job posting and fill application forms on
**any** career site you visit — there is no fixed list of application-form
domains, and each company's Workday/Greenhouse/Lever/custom portal lives on a
different host. The content scripts are strictly read-only for detection
(`job-detector.js` never modifies the page) and `auto-fill.js` only acts when
you start it explicitly from the Tailor tab. No data from pages you visit is
stored or transmitted.

## Honest limitations

- **Demo job feed** — the Jobs tab shows bundled demo data; there is no live
  job-listing backend. "Score this page" on a real posting is the supported
  path.
- **File upload is manual** — browsers do not let scripts set
  `<input type=file>`. When a form needs your resume, ApplyPilot highlights
  the field and asks you to attach it yourself on the review panel.
- **Site selectors are best-effort** — LinkedIn, Indeed, Naukri, Internshala
  and Workday change their markup over time; every site adapter falls back to
  a generic detector, and auto-fill may miss unusual fields.
- **Auto-apply stops before submit by design** — the copilot fills and clicks
  Next, but the final Submit button is always left to you.
- **Quota / upgrade is a demo** — the weekly limit and the "Unlimited" button
  are UI placeholders; no payments are implemented.
- **AI endpoint is optional and user-supplied** — quality depends on the model
  you configure; the local heuristic engine is always available offline.

## Development

Extension layout, the resume JSON model, the message API and the module
signatures are specified in `EXTENSION_CONTRACT.md` (repository root).
Tests live outside the extension tree:

```
scripts/applypilot-test/smoke-test.mjs       # core module smoke tests (Node)
scripts/applypilot-test/integration-test.mjs # cross-module integration tests
scripts/applypilot-test/verify-docx.py        # independent .docx verifier
```
