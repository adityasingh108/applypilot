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
  sanitizeJDForLLM, buildExtractorPrompt, buildRewriterPrompt, buildCriticPrompt
} from '../core/llm-prompts.js';

/**
 * POST to the configured OpenAI-compatible chat/completions endpoint.
 * Returns {ok:true, content, latencyMs} or {ok:false, error, latencyMs}.
 * 30s AbortController timeout; any failure is non-fatal (callers fall back
 * to the local heuristic engine).
 */
export async function chatCompletion(settings, messages, { maxTokens = 3000 } = {}) {
  const endpoint = /\/chat\/completions\/?$/.test(settings.aiEndpoint)
    ? settings.aiEndpoint
    : settings.aiEndpoint.replace(/\/$/, '') + '/chat/completions';

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  const startedAt = Date.now();
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${settings.aiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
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
  if (!settings || !settings.aiEndpoint || !settings.aiKey) {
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
