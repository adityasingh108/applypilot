#!/usr/bin/env python3
"""ApplyPilot Companion backend.

Serves http://127.0.0.1:8765

Endpoints:
  POST /harvest      -> append harvested job record to harvest.jsonl
  POST /application  -> append submitted application record to applications.jsonl
  GET  /             -> tiny HTML status page (counts, last entries)
  GET  /health       -> JSON {"status": "ok"}
  GET  /api/health   -> JSON backend readiness
  POST /api/resume/parse -> extract and parse local resume text/files

Records are appended as JSON Lines: one JSON object per line,
UTF-8, with keys sorted. HTTP routes return JSON errors for invalid
requests; the extension's optional bridge remains fire-and-forget.

Usage:
  python companion.py
"""

from html import escape
import json
import os
import re
import threading
import time
import zipfile
import io
from urllib.parse import urlsplit
from xml.etree import ElementTree

from flask import Flask, Response, jsonify, request
from werkzeug.exceptions import BadRequest, RequestEntityTooLarge

HOST = "127.0.0.1"
PORT = 8765
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
HARVEST_FILE = os.path.join(BASE_DIR, "harvest.jsonl")
APPLICATION_FILE = os.path.join(BASE_DIR, "applications.jsonl")
MAX_BODY_BYTES = 4 * 1024 * 1024  # Includes base64-encoded resume files.
MAX_FILE_BYTES = 2 * 1024 * 1024
MAX_DOCX_XML_BYTES = 16 * 1024 * 1024

_lock = threading.Lock()
_started_at = time.time()

def _extract_docx(data):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        document = archive.getinfo("word/document.xml")
        if document.file_size > MAX_DOCX_XML_BYTES:
            raise ValueError("DOCX document content exceeds the 16 MB extraction limit")
        xml = archive.read(document)
    root = ElementTree.fromstring(xml)
    ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
    paragraphs = []
    for paragraph in root.findall(".//w:p", ns):
        text = "".join(node.text or "" for node in paragraph.findall(".//w:t", ns))
        if text.strip():
            paragraphs.append(text.strip())
    return "\n".join(paragraphs)


def _extract_file_text(body):
    filename = str(body.get("filename") or "").lower()
    if isinstance(body.get("text"), str):
        return body["text"], []
    encoded = body.get("contentBase64")
    if not isinstance(encoded, str):
        raise ValueError("Provide resume text or contentBase64 and filename")
    import base64
    data = base64.b64decode(encoded, validate=True)
    if len(data) > MAX_FILE_BYTES:
        raise ValueError("Resume file exceeds the 2 MB limit")
    if filename.endswith(".docx"):
        return _extract_docx(data), []
    if filename.endswith((".txt", ".md", ".text")):
        return data.decode("utf-8-sig", errors="replace"), []
    if filename.endswith(".pdf"):
        try:
            from pypdf import PdfReader
            from pypdf.errors import PdfReadError
        except ImportError:
            raise ValueError("PDF backend parser requires pypdf. Install it with: python -m pip install pypdf")
        try:
            reader = PdfReader(io.BytesIO(data))
            text = "\n".join(page.extract_text() or "" for page in reader.pages)
        except (PdfReadError, OSError, ValueError) as exc:
            raise ValueError("Could not parse PDF: %s" % exc) from exc
        warnings = [] if text.strip() else ["No readable text layer found; scanned PDFs need OCR."]
        return text, warnings
    raise ValueError("Supported backend formats: .pdf, .docx, .txt, .md")


_SECTION_RE = {
    "summary": re.compile(r"^(professional\s+)?(summary|profile|objective|about\s+me)\s*:?\s*$", re.I),
    "skills": re.compile(r"^(technical\s+)?(skills|competencies|technologies|tech\s+stack)\s*:?\s*$", re.I),
    "experience": re.compile(r"^((work|professional)?\s*(experience|history|employment)|relevant\s+experience)\s*:?\s*$", re.I),
    "education": re.compile(r"^(education|academic\s+(background|qualifications))\s*:?\s*$", re.I),
    "projects": re.compile(r"^(projects|selected\s+projects|personal\s+projects|key\s+projects)\s*:?\s*$", re.I),
    "certifications": re.compile(r"^(certifications?|licenses?|credentials)\s*:?\s*$", re.I),
}
_DATE_RE = re.compile(r"\b(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*)?(?:19|20)\d{2}\s*(?:-|–|—|to|until)\s*(?:present|current|now|(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*)?(?:19|20)\d{2})\b", re.I)
_EMAIL_RE = re.compile(r"[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}", re.I)


def _parse_resume_text(text):
    lines = [re.sub(r"\s+", " ", line).strip() for line in str(text or "").replace("\r", "\n").split("\n")]
    lines = [line for line in lines if line]
    sections = {name: [] for name in _SECTION_RE}
    section = ""
    for line in lines:
        found = next((key for key, pattern in _SECTION_RE.items() if pattern.match(line)), None)
        if found:
            section = found
        elif section:
            sections[section].append(line)
    name = next((line for line in lines[:8] if not _EMAIL_RE.search(line) and not re.search(r"\d{3,}", line) and len(line) < 80), "")
    email_match = _EMAIL_RE.search("\n".join(lines))
    phone_match = re.search(r"\+?\d[\d\s().-]{7,}\d", "\n".join(lines))
    basics = {
        "name": name,
        "email": email_match.group(0) if email_match else "",
        "phone": phone_match.group(0).strip() if phone_match else "",
        "location": "",
        "links": [],
    }
    for line in lines[:12]:
        if re.search(r"\b(city|state|country|remote)\b", line, re.I) and not _EMAIL_RE.search(line):
            basics["location"] = line[:100]
            break
    for url in re.findall(r"(?:https?://)?(?:www\.)?(?:linkedin\.com|github\.com|[a-z0-9-]+\.[a-z]{2,})/[^\s,;]+", "\n".join(lines), re.I):
        clean_url = url.rstrip(".,)")
        kind = "GitHub" if "github.com" in clean_url.lower() else "LinkedIn" if "linkedin.com" in clean_url.lower() else "Website"
        basics["links"].append({"label": kind, "url": clean_url})
    summary = " ".join(sections["summary"])
    skills = []
    for line in sections["skills"]:
        skills.extend(part.strip(" •-") for part in re.split(r"[,;|•]", line) if part.strip(" •-"))
    skills = list(dict.fromkeys(skill for skill in skills if skill))
    experience = []
    current = None
    for line in sections["experience"]:
        if line.startswith(("•", "-", "*")) and current:
            current["bullets"].append({"id": "b%d" % (sum(len(x["bullets"]) for x in experience) + len(current["bullets"]) + 1), "text": line.lstrip("•-* ").strip()})
            continue
        date = _DATE_RE.search(line)
        if date and not line[:date.start()].strip() and not line[date.end():].strip() and current:
            if not current["start"]:
                parts = re.split(r"\s*(?:-|–|—|to|until)\s*", date.group(0), maxsplit=1, flags=re.I)
                current["start"] = parts[0].strip()
                current["end"] = parts[1].strip() if len(parts) > 1 else ""
            continue
        if date or current is None:
            current = {"id": "exp%d" % (len(experience) + 1), "company": "", "role": line[:100], "location": "", "start": "", "end": "", "bullets": []}
            if date:
                parts = re.split(r"\s*(?:-|–|—|to|until)\s*", date.group(0), maxsplit=1, flags=re.I)
                current["start"] = parts[0].strip()
                current["end"] = parts[1].strip() if len(parts) > 1 else ""
                header = (line[:date.start()] + " " + line[date.end():]).strip(" ,-–—")
            else:
                header = line
            if " at " in header.lower():
                role, company = re.split(r"\s+at\s+", header, maxsplit=1, flags=re.I)
                current["role"], current["company"] = role[:100], company[:100]
            experience.append(current)
        elif current:
            current["bullets"].append({"id": "b%d" % (sum(len(x["bullets"]) for x in experience) + 1), "text": line.lstrip("•-* ").strip()})
    education = []
    for idx, line in enumerate(sections["education"]):
        education.append({"id": "edu%d" % (idx + 1), "school": line[:160], "degree": "", "field": "", "start": "", "end": ""})
    projects = []
    for idx, line in enumerate(sections["projects"]):
        if line.startswith(("•", "-", "*")) and projects:
            projects[-1]["description"] += ("\n" if projects[-1]["description"] else "") + line.lstrip("•-* ").strip()
        else:
            projects.append({"id": "proj%d" % (len(projects) + 1), "name": line[:100], "description": ""})
    certifications = [{"id": "cert%d" % (idx + 1), "name": line, "issuer": "", "year": ""} for idx, line in enumerate(sections["certifications"])]
    warnings = []
    if not name:
        warnings.append("Could not confidently identify the candidate name.")
    if not experience:
        warnings.append("No experience section was detected.")
    profile = {
        "basics": basics,
        "summary": summary,
        "skills": skills,
        "experience": experience,
        "education": education,
        "projects": projects,
        "certifications": certifications,
    }
    return {"profile": profile, "warnings": warnings}


def _append_jsonl(path, record):
    """Append one record as a single JSON line (atomic-ish, thread-safe)."""
    line = json.dumps(record, ensure_ascii=False, sort_keys=True, default=str)
    with _lock:
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(line + "\n")


def _read_jsonl(path, limit=None):
    """Read records from a JSONL file, newest last; optionally only the tail."""
    if not os.path.exists(path):
        return []
    with open(path, "r", encoding="utf-8") as fh:
        lines = [ln for ln in fh.read().splitlines() if ln.strip()]
    if limit is not None:
        lines = lines[-limit:]
    records = []
    for ln in lines:
        try:
            records.append(json.loads(ln))
        except json.JSONDecodeError:
            records.append({"_unparsed": ln[:500]})
    return records


def _file_stat(path):
    if not os.path.exists(path):
        return {"exists": False, "count": 0, "bytes": 0, "modified": None}
    st = os.stat(path)
    with open(path, "rb") as fh:
        count = sum(1 for _ in fh)
    return {
        "exists": True,
        "count": count,
        "bytes": st.st_size,
        "modified": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(st.st_mtime)),
    }


def _is_allowed_origin(origin):
    try:
        parsed_origin = urlsplit(origin)
    except ValueError:
        return False
    return origin.startswith("chrome-extension://") or (
        parsed_origin.scheme == "http" and
        parsed_origin.hostname in ("localhost", "127.0.0.1")
    )


def _status_page():
    hs, as_ = _file_stat(HARVEST_FILE), _file_stat(APPLICATION_FILE)
    recent_h = _read_jsonl(HARVEST_FILE, limit=5)
    recent_a = _read_jsonl(APPLICATION_FILE, limit=5)

    def rows(items, title_key, link_key):
        if not items:
            return "<li><em>(none yet)</em></li>"
        out = []
        for it in reversed(items):  # newest first
            title = escape(str(it.get(title_key) or it.get("title") or "?"))
            raw_link = str(it.get(link_key) or it.get("url") or "")
            try:
                safe_link = urlsplit(raw_link).scheme in ("http", "https")
            except ValueError:
                safe_link = False
            link = escape(raw_link, quote=True) if safe_link else ""
            when = escape(str(it.get("received_at") or ""))
            anchor = ('<a href="%s" target="_blank" rel="noreferrer">%s</a>' % (link, title)) if link else title
            out.append("<li>%s <small>%s</small></li>" % (anchor, when))
        return "".join(out)

    css = """
 body{font:14px/1.5 system-ui,sans-serif;max-width:720px;margin:2rem auto;padding:0 1rem;color:#222}
 h1{font-size:1.3rem} h2{font-size:1rem;margin-top:1.5rem}
 .stat{display:inline-block;background:#f3f4f6;border-radius:8px;padding:.5rem 1rem;margin-right:.5rem}
 .stat b{display:block;font-size:1.4rem}
 small{color:#777}
 ul{padding-left:1.2rem} li{margin:.2rem 0}
"""
    page_html = """<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>ApplyPilot Companion</title>
<style>%(css)s</style></head><body>
<h1>ApplyPilot Companion</h1>
<p class="stat"><b>%(hc)s</b>harvested jobs</p>
<p class="stat"><b>%(ac)s</b>applications</p>
<p><small>listening on http://%(host)s:%(port)s &middot; up %(up)s s &middot; harvest.jsonl %(hb)s B &middot; applications.jsonl %(ab)s B</small></p>
<h2>Recent harvested jobs</h2>
<ul>%(hrows)s</ul>
<h2>Recent applications</h2>
<ul>%(arows)s</ul>
</body></html>""" % {
        "css": css,
        "hc": hs["count"], "ac": as_["count"],
        "host": HOST, "port": PORT, "up": int(time.time() - _started_at),
        "hb": hs["bytes"], "ab": as_["bytes"],
        "hrows": rows(recent_h, "title", "url"),
        "arows": rows(recent_a, "position", "url"),
    }
    return page_html


def create_app():
    app = Flask(__name__)
    app.config["MAX_CONTENT_LENGTH"] = MAX_BODY_BYTES

    @app.before_request
    def validate_origin():
        origin = request.headers.get("Origin", "")
        if request.method == "OPTIONS" and not _is_allowed_origin(origin):
            return jsonify(error="origin not allowed"), 403
        if request.method == "POST" and origin and not _is_allowed_origin(origin):
            return jsonify(error="origin not allowed"), 403
        return None

    @app.after_request
    def add_cors_headers(response):
        origin = request.headers.get("Origin", "")
        if origin and _is_allowed_origin(origin):
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Vary"] = "Origin"
        response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
        response.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization"
        return response

    @app.errorhandler(RequestEntityTooLarge)
    def payload_too_large(_error):
        return jsonify(error="invalid or oversized JSON body"), 413

    @app.errorhandler(404)
    def not_found(_error):
        return jsonify(error="not found", path=request.path), 404

    def read_json_body():
        if request.content_length is not None and request.content_length > MAX_BODY_BYTES:
            raise RequestEntityTooLarge()
        raw = request.get_data(cache=False)
        if not raw:
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError, BadRequest):
            return None
        return data if isinstance(data, dict) else {"data": data}

    @app.get("/")
    @app.get("/index.html")
    def status_page():
        return Response(_status_page(), mimetype="text/html")

    @app.get("/api/health")
    def api_health():
        return jsonify(
            status="ok",
            services=["resume-parser", "companion-jsonl"],
            uptime_s=int(time.time() - _started_at),
        )

    @app.get("/health")
    def health():
        return jsonify(status="ok", uptime_s=int(time.time() - _started_at))

    @app.get("/harvest")
    def harvested_jobs():
        return jsonify(_read_jsonl(HARVEST_FILE))

    @app.get("/application")
    def saved_applications():
        return jsonify(_read_jsonl(APPLICATION_FILE))

    @app.post("/api/resume/parse")
    def parse_resume():
        body = read_json_body()
        if body is None:
            return jsonify(error="invalid or oversized JSON body"), 400
        try:
            text, warnings = _extract_file_text(body)
            if not text.strip():
                return jsonify(error="No readable resume text found", warnings=warnings), 422
            result = _parse_resume_text(text)
            result["warnings"] = warnings + result["warnings"]
            return jsonify(result)
        except (ValueError, UnicodeDecodeError, zipfile.BadZipFile, KeyError, ElementTree.ParseError) as exc:
            return jsonify(error=str(exc)), 400

    @app.post("/harvest")
    @app.post("/application")
    def save_record():
        record = read_json_body()
        if record is None:
            return jsonify(error="invalid JSON body"), 400
        record.setdefault("received_at", time.strftime("%Y-%m-%dT%H:%M:%S%z"))
        target = HARVEST_FILE if request.path == "/harvest" else APPLICATION_FILE
        try:
            _append_jsonl(target, record)
        except OSError as exc:
            app.logger.exception("Could not append companion record")
            return jsonify(error=str(exc)), 500
        return jsonify(ok=True, stored=1)

    return app


app = create_app()


def main():
    print("ApplyPilot Companion listening on http://%s:%d" % (HOST, PORT))
    print("  POST /harvest      -> harvest.jsonl")
    print("  POST /application  -> applications.jsonl")
    print("  GET  /api/health   -> local backend status")
    print("  POST /api/resume/parse -> resume file/text extraction")
    print("  GET  /             -> status page")
    print("Ctrl+C to stop.")
    try:
        app.run(host=HOST, port=PORT, threaded=True, use_reloader=False)
    except KeyboardInterrupt:
        print("\nbye")


if __name__ == "__main__":
    main()
