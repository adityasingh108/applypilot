// ApplyPilot — core/docx-writer.js
// Pure-JS .docx generation via a hand-written ZIP writer (STORED entries +
// CRC32) and a minimal OOXML document. Pure logic module: no chrome.*, no DOM.
//
// A .docx is a ZIP containing at minimum:
//   [Content_Types].xml      — declares part content types
//   _rels/.rels              — maps the package root to word/document.xml
//   word/document.xml        — the body
//   word/_rels/document.xml.rels — empty relationship part (safe for Word)
// Entries are STORED (method 0): no compression code needed, Word accepts it.

import { normalizeProfile } from './resume-model.js';

const ENC = new TextEncoder();

// ---------------------------------------------------------------------------
// CRC32 (IEEE 802.3, reflected, poly 0xEDB88320)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

// ---------------------------------------------------------------------------
// ZIP writer (STORED entries only)
// ---------------------------------------------------------------------------

/**
 * Build a ZIP archive from {name, data} entries.
 * @param {{name:string, data:Uint8Array}[]} entries
 * @returns {Uint8Array}
 */
function buildZip(entries) {
  // Fixed DOS timestamp: 2024-01-01 12:00:00 (deterministic output).
  const DOS_TIME = ((12 << 11) | (0 << 5) | (0 >> 1)) & 0xFFFF; // 12:00:00
  const DOS_DATE = (((2024 - 1980) << 9) | (1 << 5) | 1) & 0xFFFF; // 2024-01-01

  const chunks = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = ENC.encode(entry.name);
    const crc = crc32(entry.data);
    const size = entry.data.length;

    // --- Local file header (30 bytes + name) ---
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);   // local file header signature
    lv.setUint16(4, 20, true);           // version needed to extract (2.0)
    lv.setUint16(6, 0, true);            // general purpose flags (no UTF-8 bit needed: ASCII names)
    lv.setUint16(8, 0, true);            // compression method: 0 = STORED
    lv.setUint16(10, DOS_TIME, true);    // last mod time
    lv.setUint16(12, DOS_DATE, true);    // last mod date
    lv.setUint32(14, crc, true);         // crc-32
    lv.setUint32(18, size, true);        // compressed size
    lv.setUint32(22, size, true);        // uncompressed size
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);           // extra field length
    local.set(nameBytes, 30);

    chunks.push(local, entry.data);

    // --- Central directory record (46 bytes + name) ---
    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);   // central directory signature
    cv.setUint16(4, 20, true);           // version made by
    cv.setUint16(6, 20, true);           // version needed
    cv.setUint16(8, 0, true);            // flags
    cv.setUint16(10, 0, true);           // method STORED
    cv.setUint16(12, DOS_TIME, true);
    cv.setUint16(14, DOS_DATE, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);           // extra length
    cv.setUint16(32, 0, true);           // file comment length
    cv.setUint16(34, 0, true);           // disk number start
    cv.setUint16(36, 0, true);           // internal file attributes
    cv.setUint32(38, 0, true);           // external file attributes
    cv.setUint32(42, offset, true);      // relative offset of local header
    cd.set(nameBytes, 46);
    central.push(cd);

    offset += local.length + size;
  }

  const centralSize = central.reduce((sum, c) => sum + c.length, 0);
  const totalLength = offset + centralSize + 22;
  const out = new Uint8Array(totalLength);
  const ov = new DataView(out.buffer);

  let pos = 0;
  for (const chunk of chunks) { out.set(chunk, pos); pos += chunk.length; }
  for (const c of central) { out.set(c, pos); pos += c.length; }

  // --- End of central directory record (22 bytes) ---
  ov.setUint32(pos, 0x06054b50, true);
  ov.setUint16(pos + 4, 0, true);                    // number of this disk
  ov.setUint16(pos + 6, 0, true);                    // disk with central dir
  ov.setUint16(pos + 8, central.length, true);       // entries on this disk
  ov.setUint16(pos + 10, central.length, true);      // total entries
  ov.setUint32(pos + 12, centralSize, true);
  ov.setUint32(pos + 16, offset, true);              // central dir offset
  ov.setUint16(pos + 20, 0, true);                   // comment length

  return out;
}

// ---------------------------------------------------------------------------
// Minimal OOXML
// ---------------------------------------------------------------------------

/** XML-escape text content. */
function xmlEscape(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** One paragraph. `opts`: {bold, size (half-points), spacing, bullet} */
function paragraph(text, opts = {}) {
  const sz = opts.size || 22;            // 11pt = 22 half-points
  const before = opts.spacing == null ? 0 : opts.spacing; // twips before
  const ind = opts.bullet ? '<w:ind w:left="360" w:hanging="180"/>' : '';
  const rPr = `<w:rPr>${opts.bold ? '<w:b/>' : ''}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr>`;
  return (
    '<w:p><w:pPr>' + ind +
    `<w:spacing w:before="${before}" w:after="40" w:line="276" w:lineRule="auto"/>` +
    '</w:pPr>' +
    `<w:r>${rPr}<w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`
  );
}

/** Build the body XML for a profile. */
function profileToDocumentXml(p) {
  const parts = [];

  // Header line: name (large, bold), then contact line.
  if (p.basics.name) parts.push(paragraph(p.basics.name, { bold: true, size: 32, spacing: 0 }));
  const contact = [p.basics.location, p.basics.email, p.basics.phone]
    .concat(p.basics.links.map((l) => l.url))
    .filter(Boolean).join(' | ');
  if (contact) parts.push(paragraph(contact, { size: 20 }));

  if (p.summary) {
    parts.push(paragraph('SUMMARY', { bold: true, size: 24, spacing: 160 }));
    parts.push(paragraph(p.summary));
  }
  if (p.skills.length) {
    parts.push(paragraph('SKILLS', { bold: true, size: 24, spacing: 160 }));
    parts.push(paragraph(p.skills.join(', ')));
  }
  if (p.experience.length) {
    parts.push(paragraph('EXPERIENCE', { bold: true, size: 24, spacing: 160 }));
    for (const e of p.experience) {
      const head = [e.role, e.company].filter(Boolean).join(' — ');
      const tail = [e.start, e.end].filter(Boolean).join(' – ');
      if (head || tail) {
        const loc = e.location ? `, ${e.location}` : '';
        parts.push(paragraph(head + loc + (tail ? ` (${tail})` : ''), { bold: true, spacing: 120 }));
      }
      for (const b of e.bullets) parts.push(paragraph(b.text, { bullet: true }));
    }
  }
  if (p.education.length) {
    parts.push(paragraph('EDUCATION', { bold: true, size: 24, spacing: 160 }));
    for (const e of p.education) {
      const line = [e.school, e.degree, e.field].filter(Boolean).join(' — ');
      const tail = [e.start, e.end].filter(Boolean).join(' – ');
      parts.push(paragraph(tail ? `${line} (${tail})` : line));
    }
  }
  if (p.projects.length) {
    parts.push(paragraph('PROJECTS', { bold: true, size: 24, spacing: 160 }));
    for (const pr of p.projects) {
      parts.push(paragraph(pr.description ? `- ${pr.name} — ${pr.description}` : `- ${pr.name}`, { bullet: true }));
    }
  }
  if (p.certifications.length) {
    parts.push(paragraph('CERTIFICATIONS', { bold: true, size: 24, spacing: 160 }));
    for (const c of p.certifications) {
      parts.push(paragraph([c.name, c.issuer, c.year].filter(Boolean).join(' — ')));
    }
  }

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:body>' +
    parts.join('') +
    '<w:sectPr>' +
    '<w:pgSz w:w="12240" w:h="15840"/>' +          // US Letter, twips
    '<w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080"/>' +
    '</w:sectPr>' +
    '</w:body></w:document>'
  );
}

const CONTENT_TYPES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '</Types>';

const ROOT_RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
  '</Relationships>';

const DOC_RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>';

/**
 * Build a Word-readable .docx from a resume profile (or a plain-text/HTML
 * fallback: a string is stripped of tags and emitted as paragraphs).
 * @param {object|string} profileOrHtml
 * @returns {Uint8Array} zip bytes starting with "PK"
 */
export function buildDocx(profileOrHtml) {
  let bodyXml;
  if (typeof profileOrHtml === 'string') {
    const text = profileOrHtml
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
      .replace(/<[^>]+>/g, '\n')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    bodyXml = lines.map((l) => paragraph(l)).join('');
  } else {
    const p = normalizeProfile(profileOrHtml);
    bodyXml = profileToDocumentXml(p);
  }

  return buildZip([
    { name: '[Content_Types].xml', data: ENC.encode(CONTENT_TYPES_XML) },
    { name: '_rels/.rels', data: ENC.encode(ROOT_RELS_XML) },
    { name: 'word/document.xml', data: ENC.encode(bodyXml) },
    { name: 'word/_rels/document.xml.rels', data: ENC.encode(DOC_RELS_XML) }
  ]);
}

// ---------------------------------------------------------------------------
// Print-to-PDF HTML
// ---------------------------------------------------------------------------

const PRINT_TEMPLATES = {
  clean: {
    name: 'Arial, Helvetica, sans-serif',
    nameSize: '26px',
    section: '13px',
    body: '12px',
    accent: '#111827',
    rule: '1px solid #d1d5db',
    spacing: '18px'
  },
  compact: {
    name: 'Arial, Helvetica, sans-serif',
    nameSize: '22px',
    section: '12px',
    body: '11px',
    accent: '#111827',
    rule: 'none',
    spacing: '10px'
  },
  classic: {
    name: '"Times New Roman", Georgia, serif',
    nameSize: '28px',
    section: '14px',
    body: '12.5px',
    accent: '#000000',
    rule: '2px solid #000000',
    spacing: '20px'
  }
};

/**
 * Build a standalone, ATS-friendly single-column HTML document for
 * print-to-PDF (user opens the tab and presses Ctrl+P / Cmd+P).
 * @param {object} profile resume model
 * @param {string} templateId 'clean' | 'compact' | 'classic'
 * @returns {string} full HTML document
 */
export function buildPrintHtml(profile, templateId) {
  const p = normalizeProfile(profile);
  const t = PRINT_TEMPLATES[templateId] || PRINT_TEMPLATES.clean;

  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  const section = (title, inner) =>
    inner ? `<section><h2>${esc(title)}</h2>${inner}</section>` : '';

  const contact = [p.basics.location, p.basics.email, p.basics.phone]
    .concat(p.basics.links.map((l) => l.url))
    .filter(Boolean)
    .map(esc).join(' &nbsp;|&nbsp; ');

  const experienceHtml = p.experience.map((e) => {
    const head = [e.role, e.company].filter(Boolean).map(esc).join(' — ');
    const tail = [e.start, e.end].filter(Boolean).map(esc).join(' – ');
    const loc = e.location ? `, ${esc(e.location)}` : '';
    const bullets = e.bullets.map((b) => `<li>${esc(b.text)}</li>`).join('');
    return `<div class="entry"><p class="entry-head"><strong>${head}</strong>${loc}` +
      (tail ? ` <span class="dates">(${tail})</span>` : '') + '</p>' +
      (bullets ? `<ul>${bullets}</ul>` : '') + '</div>';
  }).join('');

  const educationHtml = p.education.map((e) => {
    const line = [e.school, e.degree, e.field].filter(Boolean).map(esc).join(' — ');
    const tail = [e.start, e.end].filter(Boolean).map(esc).join(' – ');
    return `<p class="entry-head">${line}${tail ? ` <span class="dates">(${tail})</span>` : ''}</p>`;
  }).join('');

  const projectsHtml = p.projects.map((pr) =>
    `<li><strong>${esc(pr.name)}</strong>${pr.description ? ` — ${esc(pr.description)}` : ''}</li>`
  ).join('');

  const certsHtml = p.certifications.map((c) => {
    const line = [c.name, c.issuer, c.year].filter(Boolean).map(esc).join(' — ');
    return `<p class="entry-head">${line}</p>`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>${esc(p.basics.name || 'Resume')}</title>
<style>
  @page { margin: 0.6in; }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: ${t.name}; font-size: ${t.body}; color: #111827;
         max-width: 7.5in; margin: 0 auto; padding: 0.4in 0.5in;
         line-height: 1.45; }
  h1 { font-size: ${t.nameSize}; color: ${t.accent}; letter-spacing: 0.5px; }
  .contact { margin: 4px 0 ${t.spacing}; color: #374151; font-size: ${t.body}; }
  h2 { font-size: ${t.section}; text-transform: uppercase; letter-spacing: 1px;
       border-bottom: ${t.rule}; padding-bottom: 3px; margin: ${t.spacing} 0 8px;
       color: ${t.accent}; }
  section { page-break-inside: avoid; }
  .entry { margin-bottom: 12px; }
  .entry-head { margin-bottom: 4px; }
  .dates { color: #4b5563; }
  ul { margin: 4px 0 0 20px; }
  li { margin-bottom: 3px; }
  @media print { body { padding: 0; } }
</style>
</head>
<body>
<h1>${esc(p.basics.name || 'Resume')}</h1>
${contact ? `<p class="contact">${contact}</p>` : ''}
${p.summary ? `<section><h2>Summary</h2><p>${esc(p.summary)}</p></section>` : ''}
${section('Skills', p.skills.length ? `<p>${p.skills.map(esc).join(', ')}</p>` : '')}
${section('Experience', experienceHtml)}
${section('Education', educationHtml)}
${section('Projects', projectsHtml ? `<ul>${projectsHtml}</ul>` : '')}
${section('Certifications', certsHtml)}
</body>
</html>`;
}
