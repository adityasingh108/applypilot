# ApplyPilot — AI Job Application Copilot (v3)

ApplyPilot is a Chrome extension (Manifest V3) that helps you tailor your resume
to any job description, check your ATS score, auto-fill application forms, and
track every application — all locally in your browser.

**v3.1.0 — the "Tailor & Apply" guided flow.** The side panel's Home tab is now
a single-card guided flow that runs from the job page to "Applied" in seven
DOM-driven states: Pre-Tailor Overview (match ring, "Make fit with" picker,
"Max fit" toggle, ⚡ Tailor & apply), animated tailoring progress, an
interactive diff with per-edit keep/revert and figure verification ("Check
this figure"), step-by-step autofill with a live "N to check" panel (unanswered
questions with Type it / Select hints, CAPTCHA notice, "Said for you" with
inline teach), an auto-detected Ready-to-send state, "Waiting for the page to
confirm" when you hit Submit, and "Applied" — auto-recognized from the page's
confirmation text or post-submit navigation, written straight into the Tracker
with a daily-goal bar and an "Up next" queue. A new on-page **floating
overlay** (`content/field-overlay.js`) anchors Shadow-DOM badges to fields
(green "Filled" flashes, "Attaching resume… / Attached", amber
"To check · <label>", "Submit here") and keeps the panel synced with every
keystroke. The navigation is now a compact top bar —
Brand | Home | Profile | Tracker | History | Settings — with the former
Dashboard/Resume/Tailor/ATS/Jobs/Prep/Builder tabs under Profile (all deep
links and palette commands still work). Everything runs 100% locally;
bring-your-own-key or a local endpoint for the LLM passes.

v2 turned the popup into a **side panel** (Chrome 114+), kept the job context
when you navigate from a job posting to the application form (even across
origins like Workday), recorded every visited job page in a **History** tab,
and defaulted tailoring to an **LLM backend** (NVIDIA NIM,
`qwen/qwen4-35b-a3b`) with automatic fallback to the built-in local heuristic
engine.

v3 adds a **secure credentials vault**, **PDF/DOCX resume import**, a **Q&A
brain with form memory**, **resume variants**, a **JD red-flag / dealbreaker
scanner**, a **keyword heatmap** on the page, a grounded **interview prep
pack**, **reminders, contacts and an interview log**, **backup / restore /
CSV export**, **teach mode**, **file injection**, a **command palette**, and a
**batch harvest** mode — see the feature list below.

**v3.0.2 security release.** The extension no longer ships any embedded
API key. Tailoring uses a **bring-your-own-key** model: you paste your own
AI key in **Settings → AI backend** (it is stored only in your browser's
`chrome.storage.local`). Two release archives that contained a build-time
key were removed from the repository, and the default key was blanked in
the source. **If you still have an older zip or checkout, treat any key
inside it as compromised and rotate it with your AI provider.**

**v3.0.1 bugfix release.** Two defects reported against v3.0.0 are fixed:

1. **Job context lost on the external application form.** The per-tab JD
   context lived only in the service worker's memory, so it vanished whenever
   the MV3 worker slept between the job page and the form page. Contexts are
   now mirrored to `chrome.storage.session` (survives worker restarts, cleared
   when the browser closes), hydrated back on every worker wake, inherited by
   child tabs, and — when the form opens in a tab with no opener — resolved by
   matching the page host against the job's apply URL (Workday/Greenhouse
   flows), with a freshest-context-within-15-minutes fallback.
2. **Resume parsing produced duplicated experiences / projects.** Standalone
   date lines (common in PDF-extracted text) no longer spawn phantom
   experience entries — they attach to the entry they belong to; wrapped
   bullet continuation lines are no longer mistaken for new role/company
   headers; project bullets extend the named project instead of each becoming
   its own project; and `normalizeProfile` now merges duplicate
   company+role entries, de-duplicates identical bullets, and drops
   education/project/certification duplicates on every write path.

## Requirements

- **Chrome 114 or newer** for the side panel (the manifest allows 111+; on
  111–113 everything works except that clicking the toolbar icon does not open
  the panel). The **keyword heatmap** (CSS Custom Highlight API) needs
  **Chrome 105+**; the palette shortcut needs **Chrome 88+** (`chrome.commands`).
- No account, no server: your profile, sessions, applications, settings,
  history, vault and Q&A bank live in `chrome.storage.local` on your device.
  The only optional outbound features are the AI endpoint you configure and
  the local **companion server** you point it at (see below).

## Install (Load unpacked)

1. Download or clone this repository.
2. Open Chrome (114+) and go to `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the repository root.
5. Pin ApplyPilot to the toolbar. Clicking the icon opens the **side panel**,
   which stays open while you switch tabs and browse — it always shows the
   context of the tab you are looking at.

Keyboard shortcuts: **Alt+Shift+A** analyzes the current page for a job
description; **Ctrl+Shift+K** opens the **command palette** (jump to any tab,
action or recent job).

## Features

1. **AI resume tailoring (multi-pass pipeline, v3)** — paste a job description
   and your resume is rewritten from your real experience. The v3 pipeline is
   **extract → rewrite → ground → critique**: the JD is parsed into a
   structured extraction, a rewrite pass proposes edits, a grounding pass
   drops anything your real bullets cannot support, and a **critic pass**
   (a skeptical recruiter persona) reviews every remaining edit. The engine
   never invents employers, roles, dates or credentials. Every edit is shown
   with **Keep / Dismiss** plus a **source chip** (where the edit came from:
   resume / JD keyword / Q&A bank), a **verification flag** when a number or
   metric needs your eye, and a **critic note** when the critic had doubts.
   On any error or timeout it falls back to the local heuristic engine, so
   tailoring always works. All LLM-bound JD text passes through
   `sanitizeJDForLLM`, which strips prompt-injection instructions from the
   page (treats JD text as data, never as instructions).
2. **Resume import + formatting — now PDF/DOCX too (v3)** — import by pasting
   text, uploading `.txt` / `.md`, loading a `.json` profile, or importing a
   **`.docx`** (real OOXML text extraction, done in pure JS) or a **`.pdf`**
   (best-effort text extraction from the PDF's text layer). Caveats: scanned
   / image-only PDFs have no text layer and **will not parse** — paste the
   text instead; complex multi-column DOCX layouts may lose ordering. Export
   the result as a Word document (`.docx`, generated in pure JS — no
   libraries) or a print-ready PDF view.
3. **Auto-apply copilot** — fills application forms page by page: name, email,
   phone, location, links, yes/no questions, cover letter, job-title /
   "how did you hear" answers taken from the tab's real job context (never
   guessed). It clicks **Next/Continue** and **always stops before the final
   submit**. v3 adds **form memory**: answers it had to ask you for once are
   remembered in the Q&A bank and reused next time.
4. **ATS score checker** — a 0–100 score with a category breakdown, flagged
   issues sorted by severity, one-click fixes, and a projected score after
   fixing them.
5. **Skills gap analysis + job fit** — detect the job posting on the active
   tab (LinkedIn, Indeed, Naukri, Internshala, Workday + a generic fallback),
   see your match percentage and named skill gaps, and tailor to it in one
   click. If local detection misses a posting, **Analyze this page** can use
   the configured AI endpoint to extract its role and source-backed
   description; the result enters the same tailoring flow. This AI fallback is
   user-triggered, not run on every page you visit. The Jobs tab also shows a
   **demo job feed** (clearly labeled).
6. **Per-tab job context that survives navigation (v2)** — the detected job
   follows the tab across origins; child tabs inherit a copy; the toolbar
   badge shows **JD** / **FORM**.
7. **Visited-jobs History (v2)** — every job page you open is recorded with
   title, company, best apply link, description text, keyword analysis and
   visit counts; revisits dedupe by normalized URL (v3 dedups by content
   similarity, not just URL — repostings of the same role collapse into one
   entry).
8. **Application tracker** — every tailored version is saved with its job;
   statuses applied / interview / offer / rejected / saved; side-by-side
   original vs. tailored diffs.
9. **Resume builder** — 3 ATS-friendly templates with live preview and
   PDF / Word export.
10. **Free plan quota** — a weekly tailoring counter (default 3/week,
    configurable). The "Unlimited" upgrade is a demo placeholder — **no
    payments are wired up**.

### v3 features

11. **JD red-flag / dealbreaker scanner** — every detected JD is scanned for
    red flags (unpaid OT, equity-heavy comp, vague requirements) and checked
    against your **dealbreaker rules** (Settings: min/max years, remote
    requirement, target cities, banned tech stack, max notice period).
    Triggered dealbreakers surface as a red alert chip on the Dashboard, a
    scan strip on the Tailor tab, and a **banner on the page itself**
    (best-effort; heavily sandboxed iframes may refuse it).
12. **Keyword heatmap (Chrome 105+)** — from the Tailor tab, highlight every
    JD keyword on the page: matched keywords in one color, missing ones in
    another. Uses the CSS Custom Highlight API, so it works even on pages
    you cannot style-inject; on older Chrome the toggle reports that it is
    unavailable.
13. **Interview prep pack** — one click builds a **grounded STAR prep pack**
    for the current job: likely questions, answer scaffolds built **only from
    your real bullets** (source chips show which bullet each point came from),
    company research prompts and question-to-ask-them. It never invents
    numbers or metrics — unverified claims are flagged instead.
14. **Q&A brain + form memory** — a searchable bank of question/answer pairs.
    Auto-fill consults it before highlighting a field; anything you type into
    a form field (or teach via the recorder) is remembered per question
    label. Teach a wrong guess once, it is right forever after.
15. **Teach mode (answer recorder)** — press **Record** on the Dashboard, then
    fill fields on the real form; ApplyPilot records label → value pairs and
    offers to save them to the Q&A bank. Recording is clearly indicated and
    stops on demand.
16. **File injection via DataTransfer** — on supporting sites, ApplyPilot can
    attach your tailored `.docx` to `<input type=file>` fields itself by
    dispatching a constructed DataTransfer drop. When a site blocks synthetic
    drops (many large ATS portals do), it falls back to highlighting the
    field and asking you to attach manually.
17. **Shadow DOM / all-frames coverage + trapped-field warnings** — detection
    and filling reach inside shadow roots and **all iframes** (both content
    scripts run with `all_frames: true`). Fields that live in a sandboxed or
    cross-origin frame the extension cannot script are reported as
    **trapped fields** with a warning instead of being silently missed.
18. **Resume variants** — save named variants of your profile (e.g.
    "frontend-leaning", "backend-leaning") and pick one per tailor run; the
    active variant is tracked per session and switchable from the Resume tab.
19. **Reminders** — schedule follow-up reminders per application (Chrome
    notifications via the `alarms` + `notifications` permissions). Reminders
    fire while the browser is open; Chrome does not wake a closed browser.
20. **Contacts + interview log** — track recruiter/hiring-manager contacts
    and append dated interview-log entries per application in the Tracker.
21. **Backup / restore / CSV + auto-snapshots** — export everything as one
    JSON file (the **AI key and vault contents are never included**), import
    it on another machine, or export applications as CSV (RFC 4180). A
    rolling auto-snapshot is kept so a bad import can be undone.
22. **Credentials vault (AES-GCM)** — store site passwords and security
    answers in a vault encrypted with **AES-GCM under a passphrase-derived
    key**. The vault unlocks per session; **the service worker sleeps, and a
    sleeping SW locks the vault** — re-enter the passphrase when it does.
    "Generate credentials" offers strong signup passwords on demand.
23. **Domain pause** — pause ApplyPilot on chosen domains (detection,
    history recording and auto-fill all stop there).
24. **PII redaction** — logs and companion payloads are redacted: full emails
    and phone numbers never appear in the console log; JD text sent to the
    LLM is stripped of obvious PII patterns where possible.
25. **Command palette (Ctrl+Shift+K)** — fuzzy-jump to any tab, action, recent
    job or saved variant without touching the mouse.
26. **Batch harvest** — the Jobs tab can **harvest** postings from all open
    tabs at once (title, company, apply link, scan, fit) into a review list,
    ready to send to the companion server in one batch.
27. **Companion bridge** — optionally POST harvested jobs and submitted
    applications to a tiny local **Flask backend** (see
    `applypilot-companion/companion.py`) that appends JSON lines you can
    script against. Off by default; no AI key or vault data ever leaves.

## How to use each tab

- **Dashboard** — quota widget, application pipeline, the live **Current tab**
  card (detected job, apply link, *Tailor to this job*, *Auto-fill this form*,
  *Clear context*, **Detect now**), the **red dealbreaker alert chip**, the
  teach-mode **Record** toggle, and quick actions.
- **Resume** — import (paste / `.txt` / `.md` / `.json` / `.docx` / `.pdf` /
  demo profile), edit everything, **save variants** and switch the active
  variant.
- **Tailor** — paste a JD (title/company/URL optional), press **Tailor my
  resume**, review each edit with source chips / verification flags / critic
  notes (Keep / Dismiss / Undo), the **JD scan strip** (must-haves, red
  flags, dealbreakers), the **keyword heatmap toggle**, then **Save to
  tracker**, **Auto-fill on this page**, **Attach file** (DataTransfer), or
  export `.docx` / PDF.
- **ATS Score** — score, breakdown, issue cards with one-click **Fix** and
  the projected score.
- **Jobs** — the demo feed, plus **Harvest open tabs** (batch harvest) and
  sending results to the companion.
- **Tracker** — applications with status filters, diffs, **reminders**,
  **contacts** and the **interview log**.
- **Prep (v3)** — build the grounded STAR **prep pack** for the current or a
  tracked job; copy sections out with one click.
- **History** — automatically recorded job pages, content-deduped; prefill
  Tailor, reopen, or delete.
- **Builder** — templates, live preview, PDF / `.docx` export.
- **Settings** — AI backend (endpoint / key / model with **Test connection**),
  auto-fill on/off, default template, weekly quota, **dealbreaker rules**,
  **paused domains**, **companion URL**, vault passphrase tools, backup
  export/import, CSV export, and a double-confirmed "clear all data".

## AI backend

- **Choose an engine** in **Settings → AI engine**: the normal local
  heuristic engine, local Ollama, an OpenAI-compatible API, or Anthropic.
  The normal engine needs no key or server. AI-backed tailoring runs extract,
  rewrite, and critique passes, then grounds the edits against your resume;
  unusable AI output falls back to local heuristics. Requests to loopback
  models can take up to 120 seconds.
- **Bring your own key** — there is no embedded API key. Open **Settings →
  AI engine**, choose a remote provider, enter its endpoint, model, and key,
  then use **Test connection**. OpenAI-compatible providers use the
  `/chat/completions` protocol; Anthropic uses its Messages API. Keys remain
  in `chrome.storage.local` and are sent directly from the extension to the
  selected remote provider, never through the optional local companion.
- **Run AI locally with Ollama** — install Ollama, then download a model if
  you do not already have one: `ollama pull llama3.1`. In
  **Settings → AI engine**, choose **Local Ollama** and press **Test
  connection**. The preset uses `http://localhost:11434/v1` and
  `llama3.1:latest`; no API key is needed. Keep Ollama running while using AI
  features.
- **AI job detection** — when local page detection misses, explicitly choose
  **Analyze this page**. ApplyPilot then sends the page title, heading and
  visible text to your configured endpoint. The model must return a job
  description grounded in that page text before it can be used for tailoring.
  Passive browsing does not send page content to the AI endpoint. With the
  Ollama preset, this extracted content stays on your device.
- The key is stored locally, is **only ever sent to the endpoint configured
  in Settings**, and **never leaves via backup export, companion posts or
  content scripts**.
- **Prompt-injection defense**: JD text from pages is sanitized
  (`sanitizeJDForLLM` strips "ignore previous instructions"-style payloads)
  before it reaches any LLM call, and the grounding pass drops edits that
  do not map to your real experience.

## Local companion backend (optional)

Install the backend dependencies and run the Flask app from the sibling folder:

```
cd applypilot-companion
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
python companion.py         # serves http://127.0.0.1:8765
```

The Flask app factory is `create_app()` in `companion.py`, and the module-level
`app` can also be served by a WSGI server. The included `app.run()` command is
for local development only; keep the service bound to loopback and use a
production WSGI server if exposing it beyond your machine.

The **Check local backend** button in Settings checks `/api/health`.
Pasted resume text and uploaded `.txt`, `.md`, `.docx`, or `.pdf` files can
be parsed locally through `/api/resume/parse`. PDF text-layer extraction
requires the optional `pypdf` package (`python -m pip install pypdf`); scanned
PDFs need OCR and will produce a warning. If the backend is offline or
cannot parse a file, the extension falls back to its in-browser parser.

Set **Settings → Companion URL** to `http://127.0.0.1:8765` to also enable the
existing optional JSONL bridge: harvested jobs (`POST /harvest`) and submitted
applications (`POST /application`) are appended to `harvest.jsonl` and
`applications.jsonl`. The status page is served at `/`. The companion binds
only to loopback. Profile, settings, API keys, and learned form answers remain
in `chrome.storage.local`; the backend does not proxy AI requests or migrate
the extension's full data store.

## Message architecture

All UI logic runs in the side panel; all state lives in `chrome.storage.local`
and is read/written **only through the service worker**. Content scripts
detect job descriptions and application forms (including inside shadow DOMs
and all frames), and fill forms. The service worker keeps the per-tab
`tabJobs` / `tabForms` maps, broadcasts `TAB_UPDATED` with the tab's
`job.scan` (JD scan **including the `dealbreakers` triggered array — the same
shape as the TAILOR response's `jdScan`**) and `jdJsonLd`, and persists visited
jobs to `jobHistory`.

UI → SW highlights (v3): `TAILOR` (response `{sessionId, edits
(source/needsVerification/criticNote), tailoredResume, passes, jdScan,
engine}`), `ANALYZE_PAGE_REQ` (local scan first; an AI-backed page-text
extraction is attempted only when the user requests analysis and local
detection misses), `GENERATE_AND_INJECT`, `GET_PREP_PACK`, `HARVEST_TABS`, the vault
family (`VAULT_INIT / VAULT_UNLOCK / VAULT_LOCK / VAULT_STATUS /
VAULT_GET / VAULT_PUT / VAULT_DELETE / VAULT_GENERATE`), the Q&A family
(`GET_QA_BANK / SAVE_QA_ENTRY / DELETE_QA_ENTRY`), `GET_BACKUP /
RESTORE_BACKUP / EXPORT_CSV`, `GET_VARIANTS / SET_ACTIVE_VARIANT`,
`HIGHLIGHT`, `RECORD_TOGGLE`, `SAVE_APPLICATION` (duplicate guard with
`force:true` to override), `COMPANION_TEST`. Content ↔ SW adds
`JD_DETECTED` (with JSON-LD X-Ray payload), `FORM_FIELD_CORRECTED`,
`SAVE_QA_ENTRY_FROM_FIELD`, `AI_DRAFT`, `TEACH_RECORDED`,
`GEN_CREDENTIALS`, `GEN_CREDENTIALS_SAVE`, `AUTOFILL_*` progress events and
the `INJECT_RESUME_FILE` fan-out. SW → tab: `INJECT_RESUME_FILE`,
`HIGHLIGHT_JD`, `SHOW_BANNER`, `RECORD_START` / `RECORD_STOP`,
`AUTOFILL_RUN` (`{profile, sessionId, jobContext, recipes, qaBank}`).
SW → panel broadcasts: `TAB_UPDATED`, `OPEN_PALETTE`, `RECIPE_SAVED`,
`REMINDER`.

Pure logic (parsing, JD analysis/scanning, tailoring, ATS scoring, `.docx`
generation, crypto, dedup, grounding, prep) lives in `core/*.js` — plain ES
modules with zero `chrome.*` and zero DOM access, so they are unit-testable
in Node.

## Privacy & security

- All data is stored in `chrome.storage.local` — no server, no account, no
  telemetry.
- The only network features are the **AI tailoring endpoint** you configure
  and the optional **local companion server**. Backups and companion posts
  never contain the AI key; **content scripts never receive the AI key**;
  vault contents never leave the browser and are encrypted at rest
  (AES-GCM). Passwords and vault secrets are never logged; log lines are
  PII-redacted (no full emails or phone numbers).
- Auto-fill never types passwords or payment/card fields on its own —
  generated signup credentials are offered, shown to you, and saved to the
  vault only with your confirmation.

## Honest limitations

- **Tab context is session-persisted (v3.0.1)** — per-tab context survives
  service-worker sleep via `chrome.storage.session`, but is still cleared when
  the browser restarts (History is persisted). A **sleeping service worker
  locks the vault** (by design).
- **Form detection is a heuristic** — it can miss heavily customized portals
  or briefly flag non-application pages; auto-fill only runs when you start
  it explicitly.
- **Key handling** — no key ships with the extension; you supply your own in
  Settings and it never leaves your browser except to the AI endpoint you
  configured.
- **PDF import is best-effort** — only the PDF text layer is extracted;
  scanned/image-only PDFs will not parse (paste the text instead).
- **File injection is best-effort** — DataTransfer drops are synthetic and
  rejected by some ATS portals; ApplyPilot falls back to highlighting the
  field. Sandboxed/cross-origin frames that cannot be scripted produce
  **trapped-field warnings** rather than a silent miss.
- **Keyword heatmap needs Chrome 105+** and cannot highlight inside
  canvas-rendered or severely virtualized text.
- **Reminders need the browser open** — Chrome does not wake a closed
  browser; missed reminders show when Chrome next runs.
- **JD scanning is keyword-based** — dealbreaker rules (years, cities, stack,
  notice) are pattern-matched from the JD text; vague postings can slip
  through or false-positive. The scanner is advisory enrichment — it never
  blocks a flow.
- **Prep packs are grounded, not magic** — they only recombine your real
  bullets; unverified numbers are flagged for you to confirm.
- **Demo job feed / quota upgrade** — demo data and UI placeholders; no live
  job backend and no payments are implemented.
- **Site selectors are best-effort** — site adapters fall back to a generic
  detector; apply-link extraction is similarly best-effort.
- **Auto-apply stops before submit by design** — the final Submit button is
  always yours.
- **AI quality depends on the configured model** — the local heuristic engine
  is always available offline and on any AI failure.

## Development

Extension layout, the resume JSON model, the message API and the module
signatures are specified in `EXTENSION_CONTRACT.md`, with v2 and v3
amendments in `EXTENSION_CONTRACT_V2.md` / `EXTENSION_CONTRACT_V3.md`
(repository root). Tests live outside the extension tree:

```
scripts/applypilot-test/smoke-test.mjs       # core module smoke tests (Node)
scripts/applypilot-test/integration-test.mjs # cross-module integration tests
scripts/applypilot-test/tab-context-test.mjs # v2 tab-context state machine test
scripts/applypilot-test/core-v3-test.mjs     # v3 core modules (154 checks)
scripts/applypilot-test/content-v3-test.mjs  # v3 content modules (58 checks)
scripts/applypilot-test/sw-v3-test.mjs       # v3 service worker (26 checks)
scripts/applypilot-test/verify-docx.py      # independent .docx verifier
scripts/check-ui-syntax.sh                   # node --check for all UI modules
scripts/ui-shots/                            # headless UI harnesses:
  harness.html        # mock service worker (fast UI smoke)
  harness-real.html   # REAL service worker loaded in-page (run-harness.sh)
```
