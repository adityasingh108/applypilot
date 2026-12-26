# Changelog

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
