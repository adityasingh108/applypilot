# Changelog

## 3.1.0 — "Tailor & Apply" guided flow

**A unified, DOM-driven side-panel flow from job page to "Applied".**

- **Home tab (guided flow)** — a single-column card flow that replaces the
  old dashboard as the landing view, with seven automatic states:
  1. Pre-Tailor Overview (job card, SVG match ring, "You have X of Y top
     skills", JD accordion, "Make fit with" resume picker, "Max fit" toggle,
     ⚡ Tailor & apply CTA)
  2. Animated tailoring progress (scan-line resume animation, rotating
     status lines, "Matching skills" pills, Cancel)
  3. Interactive diff (edits grouped by resume section, word-level inline
     diff, "New duty"/"Check this figure" badges, per-edit
     keep/revert + "Show original", score delta, "Use N edits")
  4. Step-by-step autofill ("N to check") — live progress squares,
     unanswered required questions with Type it/Select hints, CAPTCHA
     notice, "All questions" list, "Said for you" with inline
     "Wrong?" teach, Take me there
  5. Ready to send (auto-detected when every required field is filled)
  6. Waiting for the page to confirm (fires when you click Submit)
  7. Applied (auto-detected from confirmation text or post-submit
     navigation; writes the Tracker, daily goal bar, "Up next" queue)
- **On-page floating overlay** (`content/field-overlay.js`) — Shadow-DOM
  isolated badges anchored to fields: green "Filled" flashes,
  "Attaching resume…/Attached" on file inputs, amber
  "To check · <label>", "Submit here". Repositioned on scroll/resize.
- **Live sync** — every input/change event on the page (user typing or
  auto-fill) updates the panel instantly; submit clicks and
  "application submitted"-style confirmation text drive states 6→7.
- **Top bar navigation** — Brand | Home | Profile | Tracker | History |
  Settings; the old Dashboard/Resume/Tailor/ATS/Jobs/Prep/Builder tabs
  live under Profile (all deep links and palette commands still work).
- **Settings** — new editable daily application goal (default 15).
- **Max fit** — off = light keyword alignment (add-keyword/summary
  edits), on = deep bullet-level tailoring.
- 100% local: fit scoring, field detection and state transitions are all
  in-browser; the LLM (bring-your-own-key or local endpoint) is only used
  by the existing tailoring pipeline.

## 3.0.2 — Security release

**Remove embedded API key from the codebase and release artifacts.**

- Removed the two release archives (`applypilot-extension 3.0.0.zip` and the
  earlier v2 zip) that contained a build-time NVIDIA NIM API key from the
  repository.
- The default AI key in `background/service-worker.js` is blank; the
  extension now requires you to paste **your own key** in
  **Settings → AI backend** (bring-your-own-key). Until a key is configured,
  tailoring automatically falls back to the local heuristic engine.
- README updated: all references to an embedded/default key are replaced
  with bring-your-own-key instructions.
- Reminder: any key found in old zips, forks or clones of this repository
  should be treated as compromised and **rotated with the provider**.

## 3.0.1 — Bugfix release

1. **Job context lost on the external application form.** Per-tab JD context
   is now mirrored to `chrome.storage.session` so it survives MV3
   service-worker sleep; hydrated on wake, inherited by child tabs, and
   resolved by host-matching (Workday/Greenhouse flows) with a
   freshest-context-within-15-minutes fallback.
2. **Resume parsing produced duplicated experiences / projects.** Standalone
   date lines attach to their entry, wrapped continuations are no longer
   mistaken for headers, project bullets extend the named project, and
   `normalizeProfile` merges duplicates on every write path.

## 3.0.0 — Feature release

Secure credentials vault, PDF/DOCX resume import, Q&A brain with form
memory, resume variants, JD red-flag/dealbreaker scanner, keyword heatmap,
grounded interview prep pack, reminders, contacts and interview log,
backup/restore/CSV export, teach mode, file injection, command palette,
batch harvest mode.

## 2.0.0 — Side panel release

Popup became a side panel (Chrome 114+), job context kept across
navigation (even across origins like Workday), visited-jobs History tab,
LLM backend default with local fallback.
