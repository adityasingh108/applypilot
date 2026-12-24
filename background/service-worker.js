// ApplyPilot — background/service-worker.js
// The message router. ALL chrome.* glue lives here (and in content/):
// storage, tabs, scripting, downloads, badges, optional AI endpoint calls.
// Pure logic (parsing, tailoring, scoring, docx) lives in ../core/*.js which
// are Node-testable ES modules with no chrome/DOM access.

import { analyzeJD } from '../core/jd-analyzer.js';
import { tailorResume, applyEdit } from '../core/tailor-engine.js';
import { scoreATS, projectedScore } from '../core/ats-scorer.js';
import { buildDocx, buildPrintHtml } from '../core/docx-writer.js';
import {
  normalizeProfile, parseResumeText, diffResumes
} from '../core/resume-model.js';

// ---------------------------------------------------------------------------
// Storage helpers (chrome.storage.local, key-based)
// ---------------------------------------------------------------------------

const DEFAULT_SETTINGS = {
  aiEndpoint: '',
  aiKey: '',
  aiModel: 'gpt-4o-mini',
  autoFillEnabled: true,
  defaultTemplate: 'clean',
  quotaLimit: 3
};

async function storageGet(keys) {
  return chrome.storage.local.get(keys);
}

async function storageSet(obj) {
  return chrome.storage.local.set(obj);
}

async function getSettings() {
  const { settings } = await storageGet('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

/** Current ISO week key like "2026-W52". */
function isoWeekKey(date = new Date()) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;                 // Mon=1..Sun=7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);          // nearest Thursday
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** Weekly tailoring usage, resetting the counter on a new ISO week. */
async function getQuotaState(settings) {
  const { quota } = await storageGet('quota');
  const week = isoWeekKey();
  if (!quota || quota.week !== week) {
    return { week, used: 0 };
  }
  return { week, used: quota.used || 0 };
}

async function incrementQuota() {
  const { quota } = await storageGet('quota');
  const week = isoWeekKey();
  const used = quota && quota.week === week ? (quota.used || 0) + 1 : 1;
  const next = { week, used };
  await storageSet({ quota: next });
  return next;
}

// ---------------------------------------------------------------------------
// Badge
// ---------------------------------------------------------------------------

function setBadge(text) {
  try {
    chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
    chrome.action.setBadgeText({ text });
  } catch (_e) {
    /* badge is cosmetic; never let it break routing */
  }
}

// ---------------------------------------------------------------------------
// Optional AI tailoring (OpenAI-compatible chat/completions)
// ---------------------------------------------------------------------------

/**
 * Ask the configured OpenAI-compatible endpoint to tailor the resume.
 * Returns an array of raw edits [{bulletId, expId, type, oldText, newText}]
 * or null on ANY failure (the caller falls back to the local engine).
 * The prompt forbids inventing employers/roles/dates/credentials/metrics.
 */
async function aiTailorEdits(settings, profile, jdText) {
  if (!settings.aiEndpoint || !settings.aiKey) return null;

  const endpoint = /\/chat\/completions\/?$/.test(settings.aiEndpoint)
    ? settings.aiEndpoint
    : settings.aiEndpoint.replace(/\/$/, '') + '/chat/completions';

  const system = [
    'You are a resume-tailoring assistant. You rewrite an existing resume to match a job description.',
    'STRICT SAFETY RULES:',
    '1. NEVER invent employers, job titles, dates, credentials, metrics, numbers, tools or achievements that are not already present in the resume.',
    '2. Rewrite existing bullets to LEAD with job-description keywords that the bullet already demonstrates, using strong action verbs.',
    '3. You may add a per-role summary line and add missing job-description keywords ONLY if they already appear in the candidate\'s skills list.',
    '4. Every rewritten bullet must preserve all the original facts.',
    'Return STRICT JSON only, no markdown fences, with this exact shape:',
    '{"edits":[{"bulletId":"<existing bullet id or null>","expId":"<existing experience id>","type":"rewrite|add-keyword|summary|new-bullet","oldText":"<original bullet text or empty>","newText":"<new text>"}]}'
  ].join('\n');

  const user = `RESUME JSON:\n${JSON.stringify(profile, null, 2)}\n\nJOB DESCRIPTION:\n${jdText}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.aiKey}`
      },
      body: JSON.stringify({
        model: settings.aiModel || 'gpt-4o-mini',
        temperature: 0.2,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ]
      }),
      signal: controller.signal
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') return null;

    // Extract the first JSON object from the reply (models sometimes add prose).
    const start = content.indexOf('{');
    const end = content.lastIndexOf('}');
    if (start === -1 || end === -1) return null;
    let parsed;
    try {
      parsed = JSON.parse(content.slice(start, end + 1));
    } catch (_e) {
      return null;
    }
    if (!parsed || !Array.isArray(parsed.edits)) return null;
    return parsed.edits;
  } catch (_e) {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Validate raw (possibly AI) edits against the real profile so nothing that
 * does not correspond to an existing bullet can slip through. Valid edits
 * become the contract Edit shape; invalid ones are dropped.
 */
function normalizeEdits(rawEdits, profile) {
  const edits = [];
  let n = 0;
  for (const raw of rawEdits) {
    if (!raw || typeof raw !== 'object') continue;
    const type = ['rewrite', 'add-keyword', 'summary', 'new-bullet'].includes(raw.type)
      ? raw.type : null;
    if (!type || typeof raw.newText !== 'string' || !raw.newText.trim()) continue;
    if (typeof raw.oldText !== 'string') continue;

    const exp = profile.experience.find((e) => e.id === raw.expId) || null;
    const bullet = exp && raw.bulletId
      ? exp.bullets.find((b) => b.id === raw.bulletId) || null
      : null;

    // For bullet-targeted edits, the oldText must match the real bullet.
    if ((type === 'rewrite' || (type === 'add-keyword' && raw.bulletId)) && !bullet) continue;
    if (bullet && raw.oldText.trim().toLowerCase() !== bullet.text.trim().toLowerCase()) continue;
    if (type === 'summary' && !exp) continue;
    if (type === 'new-bullet' && !exp) continue;

    n += 1;
    edits.push({
      id: 'e' + n,
      bulletId: bullet ? bullet.id : null,
      expId: exp ? exp.id : null,
      type,
      oldText: bullet ? bullet.text : raw.oldText,
      newText: raw.newText.trim(),
      status: 'pending'
    });
  }
  return edits;
}

/** Re-apply non-dismissed edits of a session onto the original resume. */
function reapplyEdits(originalProfile, edits) {
  const tailored = normalizeProfile(JSON.parse(JSON.stringify(originalProfile)));
  for (const edit of edits) {
    if (edit.status === 'dismissed') continue;
    applyEdit(tailored, edit);
  }
  return tailored;
}

// ---------------------------------------------------------------------------
// Download / export helpers
// ---------------------------------------------------------------------------

/** Build a fetchable URL from bytes: blob URL preferred, data URL fallback. */
function bytesToUrl(bytes, mime) {
  if (typeof URL.createObjectURL === 'function') {
    return URL.createObjectURL(new Blob([bytes], { type: mime }));
  }
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

function sanitizeFileToken(s) {
  return String(s || '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'resume';
}

// ---------------------------------------------------------------------------
// Page analysis (with lazy content-script injection)
// ---------------------------------------------------------------------------

const CONTENT_FILES = ['content/job-detector.js', 'content/auto-fill.js'];

async function injectContentScripts(tabId) {
  for (const file of CONTENT_FILES) {
    await chrome.scripting.executeScript({ target: { tabId }, files: [file] });
  }
}

async function analyzeActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return { error: 'No active tab.' };
  if (!/^https?:/i.test(tab.url || '')) {
    return { error: 'ApplyPilot can only analyze http(s) pages, not browser-internal pages.' };
  }

  const ask = () => chrome.tabs.sendMessage(tab.id, { type: 'JD_SCAN_REQ' });
  let result;
  try {
    result = await ask();
  } catch (_e) {
    // Content script not injected yet (page loaded before install, etc.).
    try {
      await injectContentScripts(tab.id);
      result = await ask();
    } catch (_e2) {
      return { error: 'Could not reach this page. Reload it and try again.' };
    }
  }
  return result || { type: 'JD_NONE' };
}

// ---------------------------------------------------------------------------
// Fit score
// ---------------------------------------------------------------------------

function fitScore(profile, jdText) {
  const analysis = analyzeJD(jdText);
  const own = new Set(profile.skills.map((s) => s.toLowerCase()));
  const matched = [];
  const gaps = [];
  for (const skill of analysis.skills) {
    if (own.has(skill.toLowerCase())) matched.push(skill);
    else gaps.push(skill);
  }
  const total = matched.length + gaps.length;
  return {
    fit: total ? Math.round((matched.length / total) * 100) : 0,
    matched,
    gaps
  };
}

// ---------------------------------------------------------------------------
// Message router
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // ---- Notification messages (content script -> SW, no response expected) ----
  switch (msg && msg.type) {
    case 'JD_DETECTED':
      setBadge('JD');
      storageSet({ lastJD: msg.jd || null });
      return false; // handled synchronously, no response
    case 'JD_NONE':
      setBadge('');
      return false;
    case 'AUTOFILL_PROGRESS':
    case 'AUTOFILL_DONE':
    case 'AUTOFILL_BLOCKED':
      // Relay to the popup (if open) so it can show live progress.
      try {
        chrome.runtime.sendMessage(msg).catch(() => {});
      } catch (_e) { /* popup closed — ignore */ }
      return false;
    default:
      break;
  }

  // ---- Request/response messages (UI -> SW) ---------------------------------
  handleMessage(msg, sender)
    .then((resp) => sendResponse(resp ?? { ok: true }))
    .catch((err) => sendResponse({ error: String(err && err.message ? err.message : err) }));
  return true; // async response
});

async function handleMessage(msg, sender) {
  switch (msg && msg.type) {
    // ---------------- Contract messages ----------------
    case 'GET_STATE': {
      const [{ profile, applications }, settings] = await Promise.all([
        storageGet(['profile', 'applications']),
        getSettings()
      ]);
      const quotaState = await getQuotaState(settings);
      return {
        profile: profile || null,
        applications: applications || [],
        settings,
        quotaUsed: quotaState.used
      };
    }

    case 'SAVE_PROFILE': {
      await storageSet({ profile: normalizeProfile(msg.profile) });
      return { ok: true };
    }

    case 'SAVE_SETTINGS': {
      const current = await getSettings();
      await storageSet({ settings: { ...current, ...(msg.settings || {}) } });
      return { ok: true };
    }

    case 'ANALYZE_JD': {
      return analyzeJD(String(msg.jdText || ''));
    }

    case 'TAILOR': {
      const settings = await getSettings();
      const quotaState = await getQuotaState(settings);
      const limit = settings.quotaLimit;
      if (limit !== Infinity && quotaState.used >= limit) {
        return { error: 'Weekly free tailoring quota used up (free plan resets every Monday).' };
      }

      const { profile: storedProfile } = await storageGet('profile');
      if (!storedProfile) return { error: 'No resume saved yet. Import your resume first.' };
      const profile = normalizeProfile(storedProfile);
      const jdText = String(msg.jdText || '');
      const analysis = analyzeJD(jdText);

      // 1. Try the optional AI endpoint, 2. fall back to the local engine.
      let edits = null;
      if (settings.aiEndpoint && settings.aiKey) {
        const raw = await aiTailorEdits(settings, profile, jdText);
        if (raw) edits = normalizeEdits(raw, profile);
      }
      if (!edits || !edits.length) {
        edits = tailorResume(profile, jdText).edits;
      }
      const tailoredResume = reapplyEdits(profile, edits);

      const sessionId = 's' + Date.now();
      const { tailorSessions } = await storageGet('tailorSessions');
      const sessions = tailorSessions || {};
      sessions[sessionId] = {
        id: sessionId,
        jobTitle: analysis.title,
        company: analysis.company,
        url: '',
        jdText,
        jdAnalysis: analysis,
        originalResume: profile,
        edits,
        tailoredResume,
        createdAt: new Date().toISOString(),
        quotaWeek: quotaState.week
      };
      await storageSet({ tailorSessions: sessions });
      await incrementQuota();

      return { sessionId, edits, tailoredResume };
    }

    case 'SET_EDIT_STATUS': {
      const { tailorSessions } = await storageGet('tailorSessions');
      const session = (tailorSessions || {})[msg.sessionId];
      if (!session) return { error: 'Unknown session.' };
      const edit = session.edits.find((e) => e.id === msg.editId);
      if (!edit) return { error: 'Unknown edit.' };
      edit.status = ['pending', 'kept', 'dismissed'].includes(msg.status) ? msg.status : edit.status;
      session.tailoredResume = reapplyEdits(session.originalResume, session.edits);
      await storageSet({ tailorSessions: tailorSessions });
      return { tailoredResume: session.tailoredResume };
    }

    case 'SCORE_ATS': {
      const { profile } = await storageGet('profile');
      if (!profile) return { error: 'No resume saved yet.' };
      return scoreATS(profile);
    }

    case 'APPLY_EDIT_FIX': {
      const { profile } = await storageGet('profile');
      if (!profile) return { error: 'No resume saved yet.' };
      const { issues } = scoreATS(profile);
      const issue = issues.find((i) => i.id === msg.fixId);
      if (!issue || !issue.fix) return { error: 'Unknown fix.' };
      const fixed = normalizeProfile(issue.fix.apply(profile));
      await storageSet({ profile: fixed });
      return { score: scoreATS(fixed).score };
    }

    case 'SAVE_APPLICATION': {
      const { applications } = await storageGet('applications');
      const list = applications || [];
      const app = {
        id: msg.app?.id || 'a' + Date.now(),
        sessionId: msg.app?.sessionId || '',
        company: msg.app?.company || '',
        title: msg.app?.title || '',
        url: msg.app?.url || '',
        date: msg.app?.date || new Date().toISOString().slice(0, 10),
        status: msg.app?.status || 'saved'
      };
      list.push(app);
      await storageSet({ applications: list });
      return { ok: true };
    }

    case 'UPDATE_APPLICATION': {
      const { applications } = await storageGet('applications');
      const list = applications || [];
      const idx = list.findIndex((a) => a.id === msg.id);
      if (idx === -1) return { error: 'Unknown application.' };
      list[idx] = { ...list[idx], ...(msg.patch || {}) };
      await storageSet({ applications: list });
      return { ok: true };
    }

    case 'ANALYZE_PAGE_REQ': {
      return analyzeActiveTab();
    }

    case 'AUTOFILL_START': {
      const settings = await getSettings();
      if (settings.autoFillEnabled === false) {
        return { error: 'Auto-fill is disabled in settings.' };
      }
      const { profile, tailorSessions } = await storageGet(['profile', 'tailorSessions']);
      if (!profile) return { error: 'No resume saved yet. Import your resume first.' };
      const session = msg.sessionId ? (tailorSessions || {})[msg.sessionId] : null;
      const resume = session ? session.tailoredResume : profile;

      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id) return { error: 'No active tab.' };
      if (!/^https?:/i.test(tab.url || '')) {
        return { error: 'Auto-fill only works on http(s) pages.' };
      }

      try {
        return await chrome.tabs.sendMessage(tab.id, {
          type: 'AUTOFILL_RUN',
          profile: resume,
          sessionId: msg.sessionId || ''
        });
      } catch (_e) {
        try {
          await injectContentScripts(tab.id);
          return await chrome.tabs.sendMessage(tab.id, {
            type: 'AUTOFILL_RUN',
            profile: resume,
            sessionId: msg.sessionId || ''
          });
        } catch (_e2) {
          return { error: 'Could not reach this page. Reload it and try again.' };
        }
      }
    }

    case 'FIT_SCORE': {
      const { profile } = await storageGet('profile');
      if (!profile) return { error: 'No resume saved yet.' };
      return fitScore(normalizeProfile(profile), String(msg.jdText || ''));
    }

    // ---------------- Contract additions ----------------
    case 'IMPORT_RESUME_TEXT': {
      const parsed = parseResumeText(String(msg.text || ''));
      const { profile: existingRaw } = await storageGet('profile');
      const existing = existingRaw ? normalizeProfile(existingRaw) : null;

      let merged;
      if (existing) {
        // Merge: parsed values win where non-empty, existing fills the gaps.
        merged = normalizeProfile({
          basics: {
            name: parsed.basics.name || existing.basics.name,
            email: parsed.basics.email || existing.basics.email,
            phone: parsed.basics.phone || existing.basics.phone,
            location: parsed.basics.location || existing.basics.location,
            links: parsed.basics.links.length ? parsed.basics.links : existing.basics.links
          },
          summary: parsed.summary || existing.summary,
          skills: Array.from(new Set([...existing.skills, ...parsed.skills])),
          experience: parsed.experience.length ? parsed.experience : existing.experience,
          education: parsed.education.length ? parsed.education : existing.education,
          projects: parsed.projects.length ? parsed.projects : existing.projects,
          certifications: parsed.certifications.length ? parsed.certifications : existing.certifications
        });
      } else {
        merged = parsed;
      }
      await storageSet({ profile: merged });
      return { ok: true, profile: merged };
    }

    case 'EXPORT_DOCX': {
      const { profile, tailorSessions } = await storageGet(['profile', 'tailorSessions']);
      const session = msg.sessionId ? (tailorSessions || {})[msg.sessionId] : null;
      const resume = session ? session.tailoredResume : profile;
      if (!resume) return { error: 'No resume to export.' };

      const bytes = buildDocx(normalizeProfile(resume));
      const name = sanitizeFileToken(resume.basics?.name);
      const job = sanitizeFileToken(session?.jobTitle || 'resume');
      const url = bytesToUrl(bytes, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      await chrome.downloads.download({
        url,
        filename: `ApplyPilot_${name}_${job}.docx`,
        saveAs: true
      });
      return { ok: true };
    }

    case 'EXPORT_PDF': {
      const [{ profile, tailorSessions }, settings] = await Promise.all([
        storageGet(['profile', 'tailorSessions']),
        getSettings()
      ]);
      const session = msg.sessionId ? (tailorSessions || {})[msg.sessionId] : null;
      const resume = session ? session.tailoredResume : profile;
      if (!resume) return { error: 'No resume to export.' };

      const html = buildPrintHtml(normalizeProfile(resume), settings.defaultTemplate || 'clean');
      const url = bytesToUrl(new TextEncoder().encode(html), 'text/html');
      await chrome.tabs.create({ url });
      return { ok: true };
    }

    case 'GET_DIFF': {
      const { tailorSessions } = await storageGet('tailorSessions');
      const session = (tailorSessions || {})[msg.sessionId];
      if (!session) return { error: 'Unknown session.' };
      return {
        diff: diffResumes(session.originalResume, session.tailoredResume)
      };
    }

    case 'AI_TEST': {
      const settings = await getSettings();
      if (!settings.aiEndpoint || !settings.aiKey) {
        return { ok: false, message: 'Local engine active (no endpoint configured)' };
      }
      const raw = await aiTailorEdits(
        settings,
        normalizeProfile({ basics: { name: 'Test' }, skills: ['Testing'] }),
        'Test: reply with an empty edits array.'
      );
      if (raw) return { ok: true, message: 'AI endpoint responded.' };
      return { ok: false, message: 'AI endpoint did not return valid edits JSON.' };
    }

    case 'PROJECTION': {
      const { profile } = await storageGet('profile');
      if (!profile) return { error: 'No resume saved yet.' };
      return { score: projectedScore(profile, msg.issueIds || []) };
    }

    // ---------------- UI addition (settings: "clear all data") ----------------
    case 'CLEAR_DATA': {
      await chrome.storage.local.clear();
      await storageSet({
        settings: DEFAULT_SETTINGS,
        applications: [],
        quota: { week: isoWeekKey(), used: 0 }
      });
      setBadge('');
      return { ok: true };
    }

    default:
      return { error: `Unknown message type: ${msg && msg.type}` };
  }
}

// ---------------------------------------------------------------------------
// Keyboard command: "Analyze this page"
// ---------------------------------------------------------------------------

chrome.commands?.onCommand?.addListener?.(async (command) => {
  if (command !== 'analyze-page') return;
  const result = await analyzeActiveTab();
  if (result && result.type === 'JD_DETECTED') {
    setBadge('JD');
    await storageSet({ lastJD: result.jd || null });
  } else {
    setBadge('');
  }
  // Tell the popup if it happens to be open.
  try {
    chrome.runtime.sendMessage({ type: 'PAGE_ANALYZED', result }).catch(() => {});
  } catch (_e) { /* popup closed — ignore */ }
});

// ---------------------------------------------------------------------------
// Install: seed defaults
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(async () => {
  const { settings, applications, quota } = await storageGet(['settings', 'applications', 'quota']);
  const patch = {};
  if (!settings) patch.settings = DEFAULT_SETTINGS;
  if (!applications) patch.applications = [];
  if (!quota) patch.quota = { week: isoWeekKey(), used: 0 };
  if (Object.keys(patch).length) await storageSet(patch);
  setBadge('');
});
