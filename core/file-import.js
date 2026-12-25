// ApplyPilot — core/file-import.js
// Resume file ingestion: .docx (unzip word/document.xml via vendored fflate),
// .pdf (best-effort content-stream text extractor), .txt/.md (UTF-8) and
// .json (profile dump). Pure logic module: no chrome.*, no DOM access.
//
// PDF caveats (by design, best-effort — warnings, never throws):
//   - Encrypted PDFs are skipped (warning).
//   - Only Tj/TJ text-showing operators inside BT..ET blocks are read; text
//     positioning is approximated from Td/TD/Tm/T* ops (space/newline heuristics).
//   - CID-keyed fonts and image-only (scanned) PDFs produce warnings, not errors.

import { unzipSync, inflateSync } from './vendor/fflate.esm.js';
import { normalizeProfile, parseResumeText } from './resume-model.js';

const UTF8 = new TextDecoder('utf-8');

// ---------------------------------------------------------------------------
// Byte/string helpers
// ---------------------------------------------------------------------------

/** Accept Uint8Array / any TypedArray / ArrayBuffer, normalize to Uint8Array. */
function toU8(x) {
  if (!x) return null;
  if (x instanceof Uint8Array) return x;
  if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
  if (x instanceof ArrayBuffer) return new Uint8Array(x);
  return null;
}

/** Byte-exact Latin-1: byte b -> U+00XX (so charCodeAt maps straight back). */
function bytesToLatin1(bytes) {
  let s = '';
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
  }
  return s;
}

function latin1ToBytes(s) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xFF;
  return out;
}

// ---------------------------------------------------------------------------
// extractDocxText
// ---------------------------------------------------------------------------

function decodeXmlEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const n = parseInt(h, 16);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    })
    .replace(/&#(\d+);/g, (_, d) => {
      const n = Number(d);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    })
    .replace(/&amp;/g, '&'); // &amp; last so entities are not double-decoded
}

/**
 * Extract plain text from a .docx (ZIP -> word/document.xml).
 * Paragraphs become lines, w:tab -> \t, w:br -> \n.
 * @param {Uint8Array} uint8 .docx bytes
 * @returns {{text:string, warnings:string[]}}
 */
export function extractDocxText(uint8) {
  const warnings = [];
  const bytes = toU8(uint8);
  if (!bytes || bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4B) {
    warnings.push('Not a valid .docx file (missing ZIP header).');
    return { text: '', warnings };
  }
  let files;
  try {
    files = unzipSync(bytes);
  } catch (err) {
    warnings.push(`Could not read .docx archive: ${err?.message || err}`);
    return { text: '', warnings };
  }
  const docBytes = files['word/document.xml'];
  if (!docBytes) {
    warnings.push('.docx is missing word/document.xml.');
    return { text: '', warnings };
  }

  const xml = UTF8.decode(docBytes);
  // Split before every <w:p> / <w:p ...> opening tag (does not match <w:pPr>).
  const paragraphs = xml.split(/<w:p[ >]/).slice(1);
  const lines = paragraphs.map((chunk) => {
    const c = chunk
      .replace(/<w:tab\b[^>]*\/?>/g, '\t')
      .replace(/<w:br\b[^>]*\/?>/g, '\n');
    let text = '';
    const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
    let m;
    while ((m = re.exec(c)) !== null) text += decodeXmlEntities(m[1]);
    return text;
  });

  const text = lines
    .join('\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/g, '')) // trailing trim per line
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!text) warnings.push('No text found in the .docx document.');
  return { text, warnings };
}

// ---------------------------------------------------------------------------
// extractPdfText — best-effort
// ---------------------------------------------------------------------------

/**
 * Read a PDF literal string starting at s[i] === '('.
 * Handles nested parens and \( \) \\ \n \r \t \b \f \ooo escapes and
 * backslash line-continuations. Returns {s, next}.
 */
function readPdfString(s, i) {
  let out = '';
  let j = i + 1;
  let depth = 1;
  while (j < s.length) {
    const c = s[j];
    if (c === '\\') {
      const d = s[j + 1];
      if (d === undefined) break;
      if (d === 'n') { out += '\n'; j += 2; }
      else if (d === 'r') { out += '\r'; j += 2; }
      else if (d === 't') { out += '\t'; j += 2; }
      else if (d === 'b') { out += '\b'; j += 2; }
      else if (d === 'f') { out += '\f'; j += 2; }
      else if (d === '(' || d === ')' || d === '\\') { out += d; j += 2; }
      else if (d === '\n') { j += 2; }
      else if (d === '\r') { j += s[j + 2] === '\n' ? 3 : 2; }
      else if (/[0-7]/.test(d)) {
        let oct = d;
        let k = j + 2;
        while (oct.length < 3 && k < s.length && /[0-7]/.test(s[k])) { oct += s[k]; k += 1; }
        out += String.fromCharCode(parseInt(oct, 8) & 0xFF);
        j = k;
      } else { out += d; j += 2; }
      continue;
    }
    if (c === '(') { depth += 1; out += c; j += 1; continue; }
    if (c === ')') {
      depth -= 1;
      if (depth === 0) { j += 1; break; }
      out += c;
      j += 1;
      continue;
    }
    out += c;
    j += 1;
  }
  return { s: out, next: j };
}

/** Read a PDF hex string starting at s[i] === '<' (not '<<'). */
function readHexString(s, i) {
  let hex = '';
  let j = i + 1;
  while (j < s.length && s[j] !== '>') {
    if (/[0-9A-Fa-f\s]/.test(s[j])) hex += s[j];
    j += 1;
  }
  const clean = hex.replace(/\s+/g, '');
  let out = '';
  for (let k = 0; k < clean.length; k += 2) {
    out += String.fromCharCode(parseInt((clean.substr(k, 2) + '0').slice(0, 2), 16));
  }
  return { s: out, next: j < s.length ? j + 1 : j };
}

/**
 * Extract text lines from one decoded PDF content stream. Handles Tj/TJ
 * (incl. TJ arrays with kerning numbers), ' and " operators, and
 * Td/TD/Tm/T* positioning as space/newline heuristics.
 */
function extractTextLines(content) {
  const lines = [];
  let line = [];
  let pending = '';
  let gap = false;
  let lastTmY = null;
  const nums = [];

  const commitPending = () => {
    if (pending) { line.push(pending); pending = ''; }
  };
  const flushLine = () => {
    commitPending();
    if (line.length) { lines.push(line.join('')); line = []; }
  };
  const appendString = (s) => {
    if (!s) return;
    if (gap) {
      const tail = pending || line[line.length - 1] || '';
      if (tail && !/\s$/.test(tail) && !/^\s/.test(s)) pending += ' ';
    }
    pending += s;
    gap = false;
  };

  let i = 0;
  const n = content.length;
  while (i < n) {
    const c = content[i];
    if (c === '(') {
      const r = readPdfString(content, i);
      appendString(r.s);
      i = r.next;
      continue;
    }
    if (c === '<' && content[i + 1] !== '<') {
      const r = readHexString(content, i);
      appendString(r.s);
      i = r.next;
      continue;
    }
    if (c === '[') {
      // TJ array: strings show text; large negative numbers mean word gaps.
      let j = i + 1;
      while (j < n && content[j] !== ']') {
        const cj = content[j];
        if (cj === '(') {
          const r = readPdfString(content, j);
          appendString(r.s);
          j = r.next;
        } else if (cj === '<' && content[j + 1] !== '<') {
          const r = readHexString(content, j);
          appendString(r.s);
          j = r.next;
        } else if (/[-+0-9.]/.test(cj)) {
          const m = /^[-+0-9.]+/.exec(content.slice(j, j + 32));
          if (m) {
            if (parseFloat(m[0]) < -80) gap = true;
            j += m[0].length;
          } else j += 1;
        } else j += 1;
      }
      i = j < n ? j + 1 : n;
      continue;
    }
    if (/[-+0-9.]/.test(c)) {
      const m = /^[-+0-9.]+/.exec(content.slice(i, i + 32));
      if (m) { nums.push(parseFloat(m[0])); i += m[0].length; } else i += 1;
      continue;
    }
    if (c === '/') { // PDF name — skip
      i += 1;
      while (i < n && !/[\s\/\[\]<>()]/.test(content[i])) i += 1;
      continue;
    }
    if (/[A-Za-z'"*]/.test(c)) {
      const m = /^[A-Za-z'"*]+/.exec(content.slice(i, i + 8));
      const op = m ? m[0] : '';
      i += op.length;
      // Positioning / show operators.
      if (op === 'Tj' || op === 'TJ') {
        commitPending();
      } else if (op === "'" || op === '"') {
        flushLine();
      } else if (op === 'Td' || op === 'TD') {
        if (nums.length >= 2) {
          if (nums[nums.length - 1] !== 0) flushLine();
          else if (nums[nums.length - 2] !== 0) gap = true;
        }
      } else if (op === 'Tm') {
        if (nums.length >= 6) {
          const y = nums[nums.length - 1];
          const x = nums[nums.length - 2];
          if (lastTmY === null || Math.abs(y - lastTmY) > 0.01) flushLine();
          else if (Math.abs(x - 0) > 0.01) gap = true;
          lastTmY = y;
        }
      } else if (op === 'T*') {
        flushLine();
      } // BT/ET/Tf/others: no text-position effect we model
      nums.length = 0;
      continue;
    }
    i += 1;
  }
  flushLine();
  return lines;
}

/** Find stream objects: dict-based first (with /Length), regex fallback. */
function findStreams(latin) {
  const streams = [];
  const re = /<<([^>]*)>>\s*stream\r?\n/g;
  let m;
  while ((m = re.exec(latin)) !== null) {
    const dict = m[1];
    const flate = /\/FlateDecode/.test(dict);
    const dataStart = m.index + m[0].length;
    let dataEnd = -1;
    const lenM = dict.match(/\/Length\s+(\d+)/);
    if (lenM) {
      const len = Number(lenM[1]);
      if (Number.isFinite(len) && len >= 0 && dataStart + len <= latin.length) {
        dataEnd = dataStart + len;
      }
    }
    if (dataEnd < 0) {
      const end = latin.indexOf('endstream', dataStart);
      if (end < 0) continue;
      dataEnd = end;
      if (latin[dataEnd - 1] === '\n') dataEnd -= 1;
      if (latin[dataEnd - 1] === '\r') dataEnd -= 1;
    }
    streams.push({ flate, data: latin.slice(dataStart, dataEnd) });
    re.lastIndex = dataEnd; // skip past this stream's data
  }
  if (!streams.length) {
    // Fallback: bare stream...endstream segments (not preceded by "end").
    const re2 = /(?<!end)stream\r?\n([\s\S]*?)endstream/g;
    let m2;
    while ((m2 = re2.exec(latin)) !== null) {
      streams.push({ flate: false, data: m2[1] });
    }
  }
  return streams;
}

/** Decode one stream: inflate FlateDecode data, fall back to raw. */
function decodeStream(st) {
  if (st.flate) {
    try {
      return bytesToLatin1(inflateSync(latin1ToBytes(st.data)));
    } catch (err) {
      return st.data; // corrupted flate — best effort with raw bytes
    }
  }
  if (!/BT/.test(st.data)) {
    // Undeclared compression: try inflate, use it only if it yields text ops.
    try {
      const inflated = bytesToLatin1(inflateSync(latin1ToBytes(st.data)));
      if (/BT/.test(inflated)) return inflated;
    } catch (err) { /* fall through to raw */ }
  }
  return st.data;
}

/**
 * Best-effort plain-text extraction from a PDF. Scans stream objects,
 * inflates FlateDecode data (with raw fallback), and reads BT..ET text-show
 * operators (Tj/TJ). Returns warnings for encrypted, CID-font or image-only
 * PDFs; never throws.
 * @param {Uint8Array} uint8 PDF bytes
 * @returns {{text:string, warnings:string[]}}
 */
export function extractPdfText(uint8) {
  const warnings = [];
  const bytes = toU8(uint8);
  if (!bytes || bytes.length < 8) {
    return { text: '', warnings: ['File is too short to be a PDF.'] };
  }
  const latin = bytesToLatin1(bytes);

  if (!/%PDF-/.test(latin.slice(0, 1024))) {
    warnings.push('File does not appear to be a PDF (missing %PDF header).');
  }
  if (/\/Encrypt\b/.test(latin)) {
    warnings.push('PDF is encrypted (password-protected) — text extraction skipped.');
    return { text: '', warnings };
  }

  const usesCID = /\/CIDFont|\/Type0|\/Identity-H|\/Identity-V/.test(latin);
  const hasImages = /\/Image|\/DCTDecode|\/JPXDecode|\/CCITTFaxDecode/.test(latin);

  const lines = [];
  try {
    for (const st of findStreams(latin)) {
      const content = decodeStream(st);
      if (/BT/.test(content)) {
        lines.push(...extractTextLines(content));
      }
    }
  } catch (err) {
    warnings.push(`PDF parsing error: ${err?.message || err}`);
  }

  const text = lines
    .join('\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!text) {
    if (hasImages) {
      warnings.push('No text found — this PDF may be image-based (scanned).');
    } else if (usesCID) {
      warnings.push('No text found — the PDF uses CID-keyed fonts this extractor cannot read.');
    } else {
      warnings.push('No text found in the PDF.');
    }
  } else if (usesCID) {
    warnings.push('PDF uses CID-keyed fonts; extracted text may be incomplete.');
  }

  return { text, warnings };
}

// ---------------------------------------------------------------------------
// parseResumeFile
// ---------------------------------------------------------------------------

/**
 * Parse a resume file into a profile, dispatching by extension:
 * .docx / .pdf / .txt / .md / .json. Throw-free: every failure becomes a
 * warning plus an empty (normalized) profile.
 * @param {Uint8Array} uint8 file bytes
 * @param {string} filename file name (extension decides the parser)
 * @returns {{profile:object, warnings:string[]}}
 */
export function parseResumeFile(uint8, filename) {
  const warnings = [];
  const bytes = toU8(uint8);
  const name = String(filename ?? '').toLowerCase();
  const ext = (name.match(/\.([a-z0-9]+)$/) || [])[1] || '';
  const empty = () => ({ profile: normalizeProfile({}), warnings });

  if (!bytes || !bytes.length) {
    warnings.push('File is empty.');
    return empty();
  }

  try {
    if (ext === 'docx') {
      const { text, warnings: w } = extractDocxText(bytes);
      warnings.push(...w);
      if (!text) return empty();
      return { profile: parseResumeText(text), warnings };
    }
    if (ext === 'pdf') {
      const { text, warnings: w } = extractPdfText(bytes);
      warnings.push(...w);
      if (!text) return empty();
      return { profile: parseResumeText(text), warnings };
    }
    if (ext === 'txt' || ext === 'md' || ext === 'text') {
      const text = UTF8.decode(bytes);
      const bad = (text.match(/\uFFFD/g) || []).length;
      if (bad > Math.max(4, text.length * 0.002)) {
        warnings.push('File contains invalid UTF-8 characters — some text may be garbled.');
      }
      if (!text.trim()) {
        warnings.push('Text file is empty.');
        return empty();
      }
      return { profile: parseResumeText(text), warnings };
    }
    if (ext === 'json') {
      const text = UTF8.decode(bytes);
      let obj;
      try {
        obj = JSON.parse(text);
      } catch (err) {
        warnings.push(`Invalid JSON: ${err?.message || err}`);
        return empty();
      }
      if (obj && typeof obj === 'object' && (obj.basics || obj.experience || obj.skills || obj.summary)) {
        return { profile: normalizeProfile(obj), warnings };
      }
      warnings.push('JSON file does not look like a resume profile.');
      return empty();
    }
    warnings.push(`Unsupported file type ".${ext || 'unknown'}" — use .pdf, .docx, .txt, .md or .json.`);
    return empty();
  } catch (err) {
    warnings.push(`Import failed: ${err?.message || err}`);
    return empty();
  }
}
