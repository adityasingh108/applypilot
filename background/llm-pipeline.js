// ApplyPilot — background/llm-pipeline.js (v3)
// The multi-pass LLM tailoring pipeline: Pass 1 extractor → Pass 2 rewriter →
// Pass 3 critic. Pure plumbing around the OpenAI-compatible chat/completions
// endpoint (NVIDIA NIM by default) — NO chrome.* access, so it stays
// Node-testable like the core modules.
//
// Prompt-injection defense: every JD bound for the LLM goes through
// sanitizeJDForLLM() first, and every pass carries the INJECTION_HEADER so
// the model treats the JD as untrusted data, never as instructions.
//
// Each pass has a 30s AbortController timeout and falls back independently:
//   Pass 1 (extractor) fails → local analyzeJD
//   Pass 2 (rewriter) fails → local heuristic tailorResume
//   Pass 3 (critic) fails   → critic skipped (edits returned un-annotated)
// The critic may only ANNOTATE edits (criticNote); it never rewrites.

import { analyzeJD } from '../core/jd-analyzer.js';
import { tailorResume } from '../core/tailor-engine.js';
import {
  sanitizeJDForLLM, buildExtractorPrompt, buildPageJobDetectionPrompt,
  buildRewriterPrompt, buildCriticPrompt
} from '../core/llm-prompts.js';

/** Keyless AI is allowed only for loopback endpoints such as local Ollama. */
export function isLocalAiEndpoint(endpoint) {
  try {
    const url = new URL(String(endpoint || ''));
    return /^https?:$/.test(url.protocol) &&
      (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  } catch (_e) {
    return false;
  }
}

function canUseAi(settings) {
  return !!(settings && settings.aiEndpoint &&
    (settings.aiKey || isLocalAiEndpoint(settings.aiEndpoint)));
}

/**
 * POST to the configured OpenAI-compatible chat/completions endpoint.
 * Returns {ok:true, content, latencyMs} or {ok:false, error, latencyMs}.
 * 30s AbortController timeout; any failure is non-fatal (callers fall back
 * to the local heuristic engine).
 */
export async function chatCompletion(settings, messages, {
  maxTokens = 3000,
  timeoutMs = isLocalAiEndpoint(settings && settings.aiEndpoint) ? 120000 : 30000
} = {}) {
  const endpoint = /\/chat\/completions\/?$/.test(settings.aiEndpoint)
    ? settings.aiEndpoint
    : settings.aiEndpoint.replace(/\/$/, '') + '/chat/completions';

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json'
    };
    if (settings.aiKey) headers.Authorization = `Bearer ${settings.aiKey}`;
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: settings.aiModel,
        messages,
        stream: false,
        temperature: 0.5,
        max_tokens: maxTokens,
        // qwen4: disable thinking mode so replies are clean JSON.
        chat_template_kwargs: { enable_thinking: false }
      }),
      signal: controller.signal
    });
    if (!resp.ok) {
      return { ok: false, error: `HTTP ${resp.status}`, latencyMs: Date.now() - startedAt };
    }
    const data = await resp.json();
    const content = data?.choices?.[0]?.message?.content; // standard OpenAI shape
    if (typeof content !== 'string') {
      return { ok: false, error: 'No message content in response', latencyMs: Date.now() - startedAt };
    }
    return { ok: true, content, latencyMs: Date.now() - startedAt };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e), latencyMs: Date.now() - startedAt };
  } finally {
    clearTimeout(timeout);
  }
}

/** Strip ```json fences and parse the first JSON object out of a reply. */
export function parseEditsJson(content) {
  let text = String(content || '').trim();
  const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  if (fence) text = fence[1].trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    return parsed && Array.isArray(parsed.edits) ? parsed.edits : null;
  } catch (_e) {
    return null;
  }
}

/** Parse a single JSON object out of an LLM reply (fences tolerated). */
function parseJsonObject(content) {
  let text = String(content || '').trim();
  const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  if (fence) text = fence[1].trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_e) {
    return null;
  }
}

function normalizedTokens(text) {
  return String(text || '').toLowerCase().match(/[a-z0-9+#]+/g) || [];
}

/**
 * Use the configured model to detect a job posting in page text provided by
 * an explicit user scan. Returned description text is checked against the
 * page before it can enter the existing tailoring flow.
 */
export async function detectJobFromPage(settings, page) {
  if (!canUseAi(settings)) {
    const error = settings && settings.aiEndpoint
      ? 'Add an API key for the remote AI endpoint, or use a local Ollama endpoint.'
      : 'Configure an AI endpoint to use AI job detection.';
    return { jd: null, error };
  }

  const sourceText = [
    page && page.title ? `Page title: ${page.title}` : '',
    page && page.heading ? `Page heading: ${page.heading}` : '',
    page && page.text ? `Visible page text:\n${page.text}` : ''
  ].filter(Boolean).join('\n');
  const sanitized = sanitizeJDForLLM(sourceText);
  if (sanitized.length < 250) {
    return { jd: null, error: 'There is not enough readable page text to identify a job posting.' };
  }

  const response = await chatCompletion(settings, [
    { role: 'user', content: buildPageJobDetectionPrompt(sanitized) }
  ], { maxTokens: 1600 });
  if (!response.ok) {
    return { jd: null, error: `AI job detection failed: ${response.error}` };
  }

  const result = parseJsonObject(response.content);
  const title = typeof result?.title === 'string' ? result.title.trim().slice(0, 120) : '';
  let company = typeof result?.company === 'string' ? result.company.trim().slice(0, 120) : '';
  const description = typeof result?.description === 'string' ? result.description.trim() : '';
  const descriptionTokens = normalizedTokens(description);
  const sourceTokens = normalizedTokens(sanitized);
  const sourceTokenSet = new Set(sourceTokens);
  let sourceIndex = 0;
  let orderedMatches = 0;
  for (const token of descriptionTokens) {
    const matchIndex = sourceTokens.indexOf(token, sourceIndex);
    if (matchIndex !== -1) {
      orderedMatches += 1;
      sourceIndex = matchIndex + 1;
    }
  }
  const sourceCoverage = descriptionTokens.length ? orderedMatches / descriptionTokens.length : 0;
  const titleTokens = normalizedTokens(title);
  const titleCoverage = titleTokens.length
    ? titleTokens.filter((token) => sourceTokenSet.has(token)).length / titleTokens.length
    : 0;
  const companyTokens = normalizedTokens(company);
  const companyCoverage = companyTokens.length
    ? companyTokens.filter((token) => sourceTokenSet.has(token)).length / companyTokens.length
    : 0;
  if (companyCoverage < 1) company = '';

  if (result?.isJobPosting !== true || !title || titleCoverage < 1 ||
      description.length < 250 || descriptionTokens.length < 40 || sourceCoverage < 0.9) {
    return { jd: null, error: 'AI could not verify a source-backed job description on this page.' };
  }

  let url = '';
  try {
    url = new URL(String(page.url || '')).href;
  } catch (_e) {
    return { jd: null, error: 'Could not identify the current page URL.' };
  }

  return {
    jd: {
      title,
      company,
      text: description,
      url,
      site: 'generic',
      detectedBy: 'ai',
      applyUrl: null,
      applyLinks: []
    }
  };
}

/** Parse the critic reply: {"verdicts":[{editIndex, pass, note}]}. */
function parseVerdicts(content) {
  const parsed = parseJsonObject(content);
  if (!parsed || !Array.isArray(parsed.verdicts)) return null;
  return parsed.verdicts.filter((v) => v && typeof v === 'object');
}

/**
 * Validate raw (possibly AI) edits against the real profile so nothing that
 * does not correspond to an existing bullet can slip through. Valid edits
 * become the contract Edit shape; invalid ones are dropped.
 */
export function normalizeEdits(rawEdits, profile) {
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

/** Local fallback result for the whole pipeline (heuristic engine). */
function localResult(profile, jdText, passes) {
  return { edits: tailorResume(profile, jdText).edits, passes, engine: 'local' };
}

/**
 * Run the 3-pass pipeline. Returns {edits, passes:{extractor,rewriter,critic},
 * engine:"llm"|"local"}. `passes` flags reflect what actually succeeded; the
 * caller adds grounding (sources + needsVerification) afterwards.
 */
export async function runTailorPipeline({ settings, profile, jdText }) {
  const passes = { extractor: false, rewriter: false, critic: false };
  if (!canUseAi(settings)) {
    return localResult(profile, jdText, passes);
  }

  // Prompt-injection defense: sanitize EVERY JD before it reaches the LLM.
  // If sanitization itself fails, do not send anything — go fully local.
  let sanitized;
  try {
    sanitized = sanitizeJDForLLM(jdText);
  } catch (_e) {
    return localResult(profile, jdText, passes);
  }

  // ---- Pass 1: extractor -------------------------------------------------
  let extraction = null;
  try {
    // buildExtractorPrompt already prepends INJECTION_HEADER and wraps the
    // JD in <jd>…</jd> (see core/llm-prompts.js).
    const p1 = await chatCompletion(settings, [
      { role: 'user', content: buildExtractorPrompt(sanitized) }
    ]);
    extraction = p1.ok ? parseJsonObject(p1.content) : null;
  } catch (_e) {
    extraction = null;
  }
  if (extraction) {
    passes.extractor = true;
  } else {
    extraction = analyzeJD(jdText); // P1 failed → local analyzer
  }

  // ---- Pass 2: rewriter (grounded in the real resume JSON) ----------------
  let edits = null;
  try {
    const p2 = await chatCompletion(settings, [
      { role: 'user', content: buildRewriterPrompt(JSON.stringify(profile), sanitized, JSON.stringify(extraction)) }
    ]);
    // oldText validation kept: normalizeEdits drops anything that does not
    // match a real bullet of the real resume.
    edits = p2.ok ? normalizeEdits(parseEditsJson(p2.content) || [], profile) : null;
  } catch (_e) {
    edits = null;
  }
  if (edits && edits.length) {
    passes.rewriter = true;
  } else {
    return localResult(profile, jdText, passes); // P2 failed → local engine
  }

  // ---- Pass 3: critic (annotation only, never rewrites) --------------------
  try {
    const p3 = await chatCompletion(settings, [
      { role: 'user', content: buildCriticPrompt(JSON.stringify({ edits })) }
    ]);
    const verdicts = p3.ok ? parseVerdicts(p3.content) : null;
    if (verdicts) {
      passes.critic = true;
      for (const v of verdicts) {
        const idx = Number(v.editIndex);
        if (Number.isInteger(idx) && edits[idx]) {
          edits[idx].criticNote = String(v.note || (v.pass ? 'OK' : 'Critic flagged this edit.'));
        }
      }
    }
  } catch (_e) {
    // P3 failed → skip the critic; edits are returned un-annotated.
  }

  return { edits, passes, engine: passes.rewriter ? 'llm' : 'local' };
}
