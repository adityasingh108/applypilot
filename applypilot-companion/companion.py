#!/usr/bin/env python3
"""
ApplyPilot Unified Local Backend (Flask + SQLite) — v3.2.0
Serves both the REST API AND the built React dashboard UI on http://127.0.0.1:8765

Features:
- Serves built React dashboard from ../dist at http://127.0.0.1:8765/
- PDF/DOCX/TXT/MD/JSON resume parsing (pypdf + python-docx + optional Ollama LLM + heuristic fallback)
- Multi-pass resume tailoring + ATS scoring + downloadable .docx export
- Smart Form Memory (learns GitHub, LinkedIn, custom inputs & fuzzy-matches future forms; blocks passwords/cards/SSNs)
- Live Ollama connection & model status probe
- Persistent SQLite database (applypilot.db) for profile, settings, form memory, tailor sessions, jobs, applications, and runs
- On-the-fly Chrome extension + Flask ZIP download (/api/extension/download)
"""

import base64
import io
import json
import mimetypes
import os
import re
import sqlite3
import threading
import time
import zipfile
from html import escape
from urllib.parse import urlsplit

import mimetypes
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("text/css", ".css")


# Force correct MIME types on Windows (Registry often maps .js to text/plain,
# which makes Chrome block <script type="module"> and show a blank white page).
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("image/svg+xml", ".svg")
mimetypes.add_type("application/json", ".json")

import requests
from docx import Document
from flask import Flask, Response, jsonify, request, send_file
from flask_cors import CORS
from pypdf import PdfReader

HOST = os.environ.get("APPLYPILOT_HOST", "127.0.0.1")
PORT = int(os.environ.get("APPLYPILOT_PORT", "8765"))
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(BASE_DIR)
DIST_DIR = os.path.join(REPO_ROOT, "dist")
EXT_DIR = os.path.join(REPO_ROOT, "extension")
DB_PATH = os.path.join(BASE_DIR, "applypilot.db")

_started_at = time.time()
_lock = threading.Lock()

DEFAULT_SETTINGS = {
    "preferredEngine": "auto",
    "ollamaUrl": os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434").rstrip("/"),
    "ollamaModel": os.environ.get("OLLAMA_MODEL", "qwen2.5:7b"),
    "flaskUrl": f"http://{HOST}:{PORT}",
    "dailyGoal": 15,
    "autoLearnForms": True,
}

SENSITIVE_RE = re.compile(
    r"pass(word)?|pwd|cvv|cvc|csc|card ?number|credit ?card|debit ?card|expir(y|ation)|routing|iban|bank ?account|ssn|social ?security|otp|one[- ]time|pin\b|secret",
    re.I,
)

TECH_SKILLS = [
    "JavaScript", "TypeScript", "Python", "Java", "C++", "C#", "Go", "Rust", "SQL", "NoSQL",
    "React", "Next.js", "Vue", "Angular", "Node.js", "Express", "Flask", "Django", "FastAPI", "Spring Boot",
    "PostgreSQL", "MySQL", "MongoDB", "Redis", "SQLite", "GraphQL", "REST API", "gRPC",
    "AWS", "GCP", "Azure", "Docker", "Kubernetes", "Terraform", "CI/CD", "Git", "GitHub Actions", "Linux",
    "Tailwind CSS", "HTML", "CSS", "Redux", "Vite", "Webpack", "Playwright", "Cypress", "Jest", "Pytest",
    "Machine Learning", "NLP", "LLM", "PyTorch", "TensorFlow", "Pandas", "NumPy", "Airflow", "Kafka", "Spark",
    "Microservices", "System Design", "Agile", "Scrum", "Figma", "Chrome Extensions", "Manifest V3",
]

CANONICAL_RULES = [
    ("github_url", "GitHub Profile URL", "profile_link", [r"\bgithub\b", r"\bcode repo", r"\bsource code url"], ["github", "github profile", "github link", "github url", "code repository"]),
    ("linkedin_url", "LinkedIn Profile URL", "profile_link", [r"\blinkedin\b", r"\blinked in\b"], ["linkedin", "linkedin profile", "linkedin url"]),
    ("portfolio_url", "Portfolio / Website URL", "profile_link", [r"\bportfolio\b", r"\bpersonal (site|website|url)\b", r"\bwebsite\b"], ["portfolio", "personal website", "website url"]),
    ("leetcode_url", "LeetCode / Coding Profile", "profile_link", [r"\bleetcode\b", r"\bhackerrank\b", r"\bcodeforces\b"], ["leetcode", "coding profile", "hackerrank"]),
    ("full_name", "Full Name", "contact", [r"^full ?name$", r"\byour name\b", r"\bcandidate name\b", r"\blegal name\b"], ["full name", "your name", "legal name"]),
    ("first_name", "First Name", "contact", [r"\bfirst ?name\b", r"\bgiven ?name\b"], ["first name"]),
    ("last_name", "Last Name", "contact", [r"\blast ?name\b", r"\bsurname\b", r"\bfamily ?name\b"], ["last name", "surname"]),
    ("email", "Email Address", "contact", [r"\be-?mail\b"], ["email", "email address"]),
    ("phone", "Phone Number", "contact", [r"\bphone\b", r"\bmobile\b", r"\bcontact number\b", r"\bwhatsapp\b"], ["phone", "phone number", "mobile"]),
    ("current_location", "Current Location / City", "location", [r"\bcurrent location\b", r"\blocation\b", r"\bcity\b", r"\bbased\b"], ["location", "city"]),
    ("current_company", "Current Company", "experience", [r"\bcurrent company\b", r"\bcurrent employer\b", r"\bemployer\b"], ["current company", "employer"]),
    ("current_title", "Current Job Title", "experience", [r"\bcurrent (title|role|position)\b", r"\bjob title\b"], ["current title", "job title"]),
    ("years_experience", "Years of Experience", "experience", [r"\byears? of.*experience\b", r"\btotal experience\b", r"\byoe\b"], ["years of experience", "yoe"]),
    ("expected_salary", "Expected Salary / CTC", "compensation", [r"\bexpected (salary|ctc|comp)", r"\bdesired (salary|comp)"], ["expected salary", "expected ctc", "desired compensation"]),
    ("current_salary", "Current Salary / CTC", "compensation", [r"\bcurrent (salary|ctc|comp)"], ["current salary", "current ctc"]),
    ("notice_period", "Notice Period", "work_auth", [r"\bnotice period\b", r"\bearliest start\b", r"\bavailability\b", r"\bwhen can you start\b"], ["notice period", "availability"]),
    ("work_authorization", "Work Authorization", "work_auth", [r"\bauthorized to work\b", r"\bwork authori[sz]ation\b"], ["work authorization"]),
    ("sponsorship", "Visa Sponsorship Required", "work_auth", [r"\bsponsorship\b", r"\bvisa\b"], ["visa sponsorship"]),
    ("university", "University / College", "education", [r"\buniversity\b", r"\bcollege\b", r"\bschool\b"], ["university", "college"]),
    ("gpa", "GPA / CGPA", "education", [r"\bc?gpa\b"], ["gpa", "cgpa"]),
]

SECTION_PATTERNS = {
    "summary": re.compile(r"^(professional\s+)?(summary|profile|objective|about(\s+me)?|executive\s+summary)\s*:?$", re.I),
    "skills": re.compile(r"^(technical\s+|core\s+|key\s+)?(skills|competencies|technologies|tech\s+stack|tools\s*(&|and)\s*technologies)\s*:?$", re.I),
    "experience": re.compile(r"^((work|professional|relevant|industry)\s+)?(experience|employment(\s+history)?|career\s+history)\s*:?$", re.I),
    "education": re.compile(r"^(education|academic\s+(background|qualifications|credentials))\s*:?$", re.I),
    "projects": re.compile(r"^(selected\s+|personal\s+|key\s+|academic\s+|open[- ]source\s+)?projects\s*:?$", re.I),
    "certifications": re.compile(r"^(certifications?|licenses?(\s*(&|and)\s*certifications?)?|awards?|honors?)\s*:?$", re.I),
}

DATE_RANGE_RE = re.compile(
    r"((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{4}|\d{1,2}/\d{4}|\b(?:19|20)\d{2}\b)\s*(?:[-–—]|to)\s*(Present|Current|Now|Ongoing|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{4}|\d{1,2}/\d{4}|\b(?:19|20)\d{2}\b)",
    re.I,
)
BULLET_RE = re.compile(r"^[•●▪■◦▸\-*–—]\s+")


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def uid(prefix):
    return f"{prefix}_{int(time.time() * 1000)}_{os.urandom(3).hex()}"


def is_loopback_url(raw_url):
    try:
        parsed = urlsplit(str(raw_url or ""))
        return parsed.scheme in ("http", "https") and parsed.hostname in ("127.0.0.1", "localhost", "::1")
    except ValueError:
        return False


def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    with get_db() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS kv_store (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS form_memory (
                id TEXT PRIMARY KEY,
                canonical_key TEXT UNIQUE NOT NULL,
                label TEXT NOT NULL,
                aliases_json TEXT NOT NULL,
                value TEXT NOT NULL,
                category TEXT NOT NULL DEFAULT 'custom',
                source_site TEXT NOT NULL DEFAULT 'manual',
                usage_count INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS tailor_sessions (
                id TEXT PRIMARY KEY,
                payload_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS applications (
                id TEXT PRIMARY KEY,
                company TEXT NOT NULL,
                role TEXT NOT NULL,
                url TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'applied',
                match_score INTEGER NOT NULL DEFAULT 0,
                engine_used TEXT NOT NULL DEFAULT 'manual',
                notes TEXT NOT NULL DEFAULT '',
                tailor_session_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS jobs (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                company TEXT NOT NULL DEFAULT '',
                url TEXT NOT NULL DEFAULT '',
                site TEXT NOT NULL DEFAULT 'extension',
                jd_snippet TEXT NOT NULL DEFAULT '',
                match_score INTEGER NOT NULL DEFAULT 0,
                missing_skills_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS runs (
                id TEXT PRIMARY KEY,
                type TEXT NOT NULL,
                label TEXT NOT NULL,
                status TEXT NOT NULL,
                engine TEXT NOT NULL,
                detail TEXT NOT NULL,
                duration_ms INTEGER NOT NULL,
                timestamp TEXT NOT NULL
            );
            """
        )


def load_kv(key, default=None):
    with get_db() as conn:
        row = conn.execute("SELECT value FROM kv_store WHERE key = ?", (key,)).fetchone()
    return json.loads(row["value"]) if row else default


def save_kv(key, value):
    with get_db() as conn:
        conn.execute(
            "INSERT INTO kv_store(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            (key, json.dumps(value), now_iso()),
        )


def get_settings():
    saved = load_kv("settings", {}) or {}
    merged = dict(DEFAULT_SETTINGS)
    merged.update(saved)
    return merged


def record_run(run_type, label, status, engine, detail, duration_ms):
    with get_db() as conn:
        conn.execute(
            "INSERT INTO runs(id, type, label, status, engine, detail, duration_ms, timestamp) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
            (uid("run"), run_type, label, status, engine, detail, int(duration_ms), now_iso()),
        )


def probe_ollama(ollama_url, model):
    base = str(ollama_url or "").rstrip("/")
    checked_at = now_iso()
    if not is_loopback_url(base):
        return {
            "configuredUrl": base, "configuredModel": model, "reachable": False,
            "latencyMs": None, "models": [], "modelAvailable": False,
            "error": "Ollama URL must point to localhost or 127.0.0.1.", "checkedAt": checked_at,
        }
    started = time.time()
    try:
        r = requests.get(f"{base}/api/tags", timeout=2.5)
        latency = int((time.time() - started) * 1000)
        if not r.ok:
            return {
                "configuredUrl": base, "configuredModel": model, "reachable": False,
                "latencyMs": latency, "models": [], "modelAvailable": False,
                "error": f"HTTP {r.status_code} from Ollama", "checkedAt": checked_at,
            }
        models = [str(m.get("name", "")) for m in r.json().get("models", []) if m.get("name")]
        target = str(model or "").lower()
        avail = any(m.lower() == target or m.lower().startswith(f"{target}:") for m in models)
        return {
            "configuredUrl": base, "configuredModel": model, "reachable": True,
            "latencyMs": latency, "models": models, "modelAvailable": avail,
            "error": None if (avail or not models) else f'Model "{model}" not pulled locally.',
            "checkedAt": checked_at,
        }
    except Exception:
        return {
            "configuredUrl": base, "configuredModel": model, "reachable": False,
            "latencyMs": int((time.time() - started) * 1000), "models": [], "modelAvailable": False,
            "error": "Ollama unreachable on this machine.", "checkedAt": checked_at,
        }


def run_ollama_json(ollama_url, model, system_prompt, user_prompt):
    base = str(ollama_url or "").rstrip("/")
    if not is_loopback_url(base):
        return False, "Ollama URL must be localhost.", 0
    started = time.time()
    try:
        r = requests.post(
            f"{base}/api/chat",
            json={
                "model": model,
                "stream": False,
                "format": "json",
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
            },
            timeout=90,
        )
        latency = int((time.time() - started) * 1000)
        if not r.ok:
            return False, f"Ollama returned HTTP {r.status_code}", latency
        content = (r.json().get("message", {}).get("content") or "").strip()
        cleaned = re.sub(r"^```json\s*|\s*```$", "", content, flags=re.I).strip()
        return True, json.loads(cleaned), latency
    except Exception as exc:
        return False, str(exc), int((time.time() - started) * 1000)


def normalize_url(url):
    u = str(url or "").strip().rstrip("),.;")
    if not u:
        return ""
    if re.match(r"^https?://", u, re.I):
        return u
    if re.match(r"^(www\.)?(github\.com|linkedin\.com)", u, re.I):
        return "https://" + u
    return u


def normalize_profile(raw, source_filename=None, raw_text=None):
    b = (raw or {}).get("basics") or {}
    linkedin = normalize_url(b.get("linkedin", ""))
    github = normalize_url(b.get("github", ""))
    portfolio = normalize_url(b.get("portfolio", ""))
    links = [{"label": k, "url": v} for k, v in [("LinkedIn", linkedin), ("GitHub", github), ("Portfolio", portfolio)] if v]
    skills = []
    seen_s = set()
    for s in (raw or {}).get("skills") or []:
        c = str(s or "").strip()
        if c and c.lower() not in seen_s and len(c) <= 48:
            seen_s.add(c.lower())
            skills.append(c)

    experience = []
    for idx, e in enumerate((raw or {}).get("experience") or []):
        bullets = [re.sub(BULLET_RE, "", str(bl or "")).strip() for bl in (e.get("bullets") or []) if str(bl or "").strip()]
        if not e.get("company") and not e.get("role") and not bullets:
            continue
        experience.append({
            "id": e.get("id") or f"exp_{idx + 1}",
            "company": str(e.get("company") or "").strip(),
            "role": str(e.get("role") or "").strip(),
            "location": str(e.get("location") or "").strip(),
            "startDate": str(e.get("startDate") or "").strip(),
            "endDate": str(e.get("endDate") or "").strip(),
            "bullets": bullets,
        })

    projects = []
    for idx, p in enumerate((raw or {}).get("projects") or []):
        if not str(p.get("name") or "").strip():
            continue
        projects.append({
            "id": p.get("id") or f"proj_{idx + 1}",
            "name": str(p.get("name")).strip(),
            "tech": [str(t).strip() for t in (p.get("tech") or []) if str(t).strip()],
            "url": normalize_url(p.get("url", "")),
            "bullets": [re.sub(BULLET_RE, "", str(bl or "")).strip() for bl in (p.get("bullets") or []) if str(bl or "").strip()],
        })

    education = []
    for idx, ed in enumerate((raw or {}).get("education") or []):
        if not ed.get("school") and not ed.get("degree"):
            continue
        education.append({
            "id": ed.get("id") or f"edu_{idx + 1}",
            "school": str(ed.get("school") or "").strip(),
            "degree": str(ed.get("degree") or "").strip(),
            "field": str(ed.get("field") or "").strip(),
            "startDate": str(ed.get("startDate") or "").strip(),
            "endDate": str(ed.get("endDate") or "").strip(),
            "gpa": str(ed.get("gpa") or "").strip(),
        })

    certifications = []
    for idx, ct in enumerate((raw or {}).get("certifications") or []):
        if not str(ct.get("name") or "").strip():
            continue
        certifications.append({
            "id": ct.get("id") or f"cert_{idx + 1}",
            "name": str(ct.get("name")).strip(),
            "issuer": str(ct.get("issuer") or "").strip(),
            "date": str(ct.get("date") or "").strip(),
        })

    return {
        "basics": {
            "name": str(b.get("name") or "").strip(),
            "title": str(b.get("title") or "").strip(),
            "email": str(b.get("email") or "").strip(),
            "phone": str(b.get("phone") or "").strip(),
            "location": str(b.get("location") or "").strip(),
            "linkedin": linkedin,
            "github": github,
            "portfolio": portfolio,
            "links": links,
        },
        "summary": str((raw or {}).get("summary") or "").strip(),
        "skills": skills,
        "experience": experience,
        "education": education,
        "projects": projects,
        "certifications": certifications,
        "rawText": raw_text if raw_text is not None else (raw or {}).get("rawText"),
        "updatedAt": now_iso(),
        "sourceFilename": source_filename or (raw or {}).get("sourceFilename"),
    }


def parse_resume_heuristic(text, filename=""):
    lines = [re.sub(r"\s+", " ", ln).strip() for ln in text.replace("\r\n", "\n").splitlines() if ln.strip()]
    sections = {"header": []}
    active = "header"
    for ln in lines:
        matched = ""
        if len(ln) <= 42:
            for sec, pattern in SECTION_PATTERNS.items():
                if pattern.match(ln):
                    matched = sec
                    break
        if matched:
            active = matched
            sections.setdefault(active, [])
            continue
        sections.setdefault(active, []).append(ln)

    header_blob = "\n".join(lines[:14])
    email_m = re.search(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", header_blob)
    phone_m = re.search(r"(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}", header_blob)
    linkedin_m = re.search(r"(?:https?://)?(?:www\.)?linkedin\.com/in/[A-Za-z0-9_.-]+", text, re.I)
    github_m = re.search(r"(?:https?://)?(?:www\.)?github\.com/[A-Za-z0-9_.-]+", text, re.I)

    hdr = [l for l in sections["header"] if "@" not in l and not re.search(r"linkedin\.com|github\.com", l, re.I)]
    skills = []
    for ln in sections.get("skills", []):
        stripped = re.sub(r"^[A-Za-z0-9 &/+-]+:\s*", "", ln)
        for tok in re.split(r"[,|•·;]+", stripped):
            t = tok.strip()
            if t and len(t) <= 42:
                skills.append(t)

    experience = []
    cur = None
    for ln in sections.get("experience", []):
        dm = DATE_RANGE_RE.search(ln)
        if BULLET_RE.match(ln):
            if cur is None:
                cur = {"company": "Experience", "role": "", "location": "", "startDate": "", "endDate": "", "bullets": []}
                experience.append(cur)
            cur["bullets"].append(BULLET_RE.sub("", ln).strip())
        elif dm and cur and len(ln.replace(dm.group(0), "").strip()) < 4:
            cur["startDate"], cur["endDate"] = dm.group(1).strip(), dm.group(2).strip()
        elif dm or cur is None or (cur["bullets"] and len(ln) <= 95):
            clean = ln.replace(dm.group(0), "").strip(" |•·,-") if dm else ln
            parts = [p.strip() for p in re.split(r"\s*(?:[|•·—–]|\bat\b)\s*", clean, flags=re.I) if p.strip()]
            cur = {
                "role": parts[0] if parts else clean,
                "company": parts[1] if len(parts) > 1 else "",
                "location": parts[2] if len(parts) > 2 else "",
                "startDate": dm.group(1).strip() if dm else "",
                "endDate": dm.group(2).strip() if dm else "",
                "bullets": [],
            }
            experience.append(cur)
        elif cur and cur["bullets"]:
            cur["bullets"][-1] += " " + ln

    projects = []
    curp = None
    for ln in sections.get("projects", []):
        if BULLET_RE.match(ln):
            if curp is None:
                curp = {"name": "Project", "tech": [], "url": "", "bullets": []}
                projects.append(curp)
            curp["bullets"].append(BULLET_RE.sub("", ln).strip())
        elif curp is None or (curp["bullets"] and len(ln) <= 90):
            parts = re.split(r"\s*[|—–]\s*", ln, maxsplit=1)
            curp = {
                "name": parts[0].strip(),
                "tech": [t.strip() for t in re.split(r"[,/]", parts[1]) if t.strip()] if len(parts) > 1 else [],
                "url": "",
                "bullets": [],
            }
            projects.append(curp)
        elif curp and curp["bullets"]:
            curp["bullets"][-1] += " " + ln

    education = []
    for ln in sections.get("education", []):
        if len(ln) <= 140:
            dm = DATE_RANGE_RE.search(ln)
            gpa_m = re.search(r"(?:C?GPA)[:\s]*([0-9.]+(?:\s*/\s*[0-9.]+)?)", ln, re.I)
            clean = ln.replace(dm.group(0), "").strip(" |•·,-") if dm else ln
            parts = [p.strip() for p in re.split(r"\s*[|•·—–]\s*", clean) if p.strip()]
            education.append({
                "school": parts[0] if parts else clean,
                "degree": parts[1] if len(parts) > 1 else "",
                "field": "",
                "startDate": dm.group(1).strip() if dm else "",
                "endDate": dm.group(2).strip() if dm else "",
                "gpa": gpa_m.group(1).strip() if gpa_m else "",
            })

    return normalize_profile(
        {
            "basics": {
                "name": hdr[0] if hdr else "",
                "title": hdr[1] if len(hdr) > 1 and not DATE_RANGE_RE.search(hdr[1]) else "",
                "email": email_m.group(0) if email_m else "",
                "phone": phone_m.group(0).strip() if phone_m else "",
                "location": "",
                "linkedin": linkedin_m.group(0) if linkedin_m else "",
                "github": github_m.group(0) if github_m else "",
                "portfolio": "",
            },
            "summary": " ".join(sections.get("summary", [])),
            "skills": skills,
            "experience": experience,
            "projects": projects,
            "education": education,
            "certifications": [{"name": re.sub(BULLET_RE, "", l).strip(), "issuer": "", "date": ""} for l in sections.get("certifications", []) if len(l) >= 4],
        },
        source_filename=filename,
        raw_text=text,
    )


def extract_text_from_upload(body):
    filename = str(body.get("filename") or "pasted-resume.txt").lower()
    if isinstance(body.get("text"), str) and body["text"].strip() and not body.get("contentBase64"):
        return body["text"].strip(), "pasted-text", 1, []
    encoded = body.get("contentBase64")
    if not isinstance(encoded, str) or not encoded:
        raise ValueError("Provide either resume text or contentBase64 + filename.")
    raw = base64.b64decode(encoded)
    if len(raw) > 8 * 1024 * 1024:
        raise ValueError("File exceeds the 8 MB upload limit.")
    if filename.endswith(".pdf"):
        reader = PdfReader(io.BytesIO(raw))
        pages = [p.extract_text() or "" for p in reader.pages]
        text = "\n".join(pages).strip()
        warnings = [] if len(text) >= 80 else ["PDF text layer is empty or thin — scanned PDFs may need OCR or pasted text."]
        return text, "pypdf", len(reader.pages), warnings
    if filename.endswith(".docx"):
        doc = Document(io.BytesIO(raw))
        lines = [p.text.strip() for p in doc.paragraphs if p.text.strip()]
        for table in doc.tables:
            for row in table.rows:
                row_txt = " | ".join(c.text.strip() for c in row.cells if c.text.strip())
                if row_txt:
                    lines.append(row_txt)
        return "\n".join(lines).strip(), "python-docx", 1, []
    return raw.decode("utf-8-sig", errors="replace").strip(), "utf8-file", 1, []


def normalize_field_text(raw):
    s = re.sub(r"[_-]+", " ", str(raw or "").lower())
    s = re.sub(r"[^a-z0-9\s]", " ", s)
    s = re.sub(r"\b(please|enter|your|the|provide|share|link|to|a|an|of|optional|required|url|address)\b", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def canonicalize_field(label, name=""):
    probe = f"{label} {name}".strip()
    for key, nice, cat, patterns, aliases in CANONICAL_RULES:
        if any(re.search(p, probe, re.I) for p in patterns):
            return key, nice, cat, aliases
    slug = re.sub(r"[^a-z0-9]+", "_", (label or name).lower()).strip("_")[:48] or "custom_field"
    return slug, (label or name).strip(), "custom", [normalize_field_text(label or name)]


def list_form_memory_entries():
    with get_db() as conn:
        rows = conn.execute("SELECT * FROM form_memory ORDER BY usage_count DESC, updated_at DESC").fetchall()
    return [
        {
            "id": r["id"], "canonicalKey": r["canonical_key"], "label": r["label"],
            "aliases": json.loads(r["aliases_json"]), "value": r["value"],
            "category": r["category"], "sourceSite": r["source_site"],
            "usageCount": r["usage_count"], "createdAt": r["created_at"], "updatedAt": r["updated_at"],
        }
        for r in rows
    ]


def upsert_form_field(label, value, name="", field_type="text", site="manual", category=None):
    label = str(label or name or "").strip()
    value = str(value or "").strip()
    if not label or not value:
        return None, "Empty label or value."
    if field_type.lower() == "password" or SENSITIVE_RE.search(f"{label} {name}"):
        return None, "Skipped sensitive field (password/card/SSN)."
    key, nice, default_cat, default_aliases = canonicalize_field(label, name)
    now = now_iso()
    with get_db() as conn:
        existing = conn.execute("SELECT * FROM form_memory WHERE canonical_key = ?", (key,)).fetchone()
        if existing:
            aliases = sorted(set(json.loads(existing["aliases_json"]) + [label, name] + default_aliases) - {""})[:12]
            conn.execute(
                "UPDATE form_memory SET value=?, aliases_json=?, source_site=?, category=?, updated_at=? WHERE canonical_key=?",
                (value, json.dumps(aliases), site or existing["source_site"], category or existing["category"], now, key),
            )
            entry_id = existing["id"]
        else:
            entry_id = uid("fm")
            aliases = sorted(set([label, name] + default_aliases) - {""})[:12]
            conn.execute(
                "INSERT INTO form_memory(id, canonical_key, label, aliases_json, value, category, source_site, usage_count, created_at, updated_at) VALUES(?,?,?,?,?,?,?,0,?,?)",
                (entry_id, key, nice, json.dumps(aliases), value, category or default_cat, site or "manual", now, now),
            )
    return {"id": entry_id, "canonicalKey": key, "label": nice, "value": value}, None


def sync_profile_to_memory(profile, site="resume-sync"):
    b = (profile or {}).get("basics") or {}
    pairs = [
        ("Full Name", b.get("name")), ("Email Address", b.get("email")),
        ("Phone Number", b.get("phone")), ("Current Location", b.get("location")),
        ("LinkedIn Profile URL", b.get("linkedin")), ("GitHub Profile URL", b.get("github")),
        ("Portfolio URL", b.get("portfolio")),
    ]
    for lbl, val in pairs:
        if val:
            upsert_form_field(lbl, val, site=site)


def analyze_jd(jd_text, profile, explicit_title="", explicit_company=""):
    clean = str(jd_text or "").strip()
    corpus = " ".join(
        [profile["basics"].get("title", ""), profile.get("summary", "")]
        + profile.get("skills", [])
        + [bl for e in profile.get("experience", []) for bl in e.get("bullets", [])]
        + [bl for p in profile.get("projects", []) for bl in p.get("bullets", [])]
    ).lower()
    keywords = [s for s in TECH_SKILLS if re.search(r"(?:^|[^a-z0-9])" + re.escape(s) + r"(?:$|[^a-z0-9])", clean, re.I)]
    matched = [k for k in keywords if k.lower() in corpus]
    missing = [k for k in keywords if k.lower() not in corpus]
    lines = [l.strip() for l in clean.splitlines() if l.strip()]
    title = explicit_title.strip() or (lines[0] if lines and len(lines[0]) <= 80 else "Target Role")
    comp_m = re.search(r"\b(?:at|join|with)\s+([A-Z][A-Za-z0-9&., ]{1,35})(?:\s+as|\s+to|,|\.)", clean)
    company = explicit_company.strip() or (comp_m.group(1).strip() if comp_m else "Company")
    return {
        "title": title, "company": company, "location": "Remote" if re.search(r"\bremote\b", clean, re.I) else "",
        "workMode": "Remote" if re.search(r"\bremote\b", clean, re.I) else ("Hybrid" if re.search(r"\bhybrid\b", clean, re.I) else "Not specified"),
        "requiredSkills": keywords[:12], "preferredSkills": keywords[12:20],
        "keywords": keywords, "matchedSkills": matched, "missingSkills": missing,
        "experienceYears": (re.search(r"(\d+\+?\s*(?:-\s*\d+)?\s*years?)", clean, re.I).group(1) if re.search(r"(\d+\+?\s*(?:-\s*\d+)?\s*years?)", clean, re.I) else "Not specified"),
        "redFlags": [],
    }


def compute_ats(profile, analysis):
    b = profile.get("basics") or {}
    contact = (25 if b.get("name") else 0) + (25 if b.get("email") else 0) + (20 if b.get("phone") else 0) + (30 if (b.get("linkedin") or b.get("github")) else 0)
    slen = len((profile.get("summary") or "").strip())
    summary = 100 if slen >= 120 else (75 if slen >= 50 else (45 if slen > 0 else 20))
    skills = int(round((len(analysis["matchedSkills"]) / len(analysis["keywords"])) * 100)) if analysis["keywords"] else min(100, len(profile.get("skills", [])) * 10)
    bullets = [bl for e in profile.get("experience", []) for bl in e.get("bullets", [])]
    exp_score = 95 if len(profile.get("experience", [])) >= 2 and len(bullets) >= 5 else (75 if bullets else 25)
    quant = sum(1 for bl in bullets if re.search(r"\d+%|\$\d+|\d+x|\d+\s*(users|ms|requests|hours|k|m)", bl, re.I))
    impact = min(100, int(round((quant / max(2, len(bullets))) * 130))) if bullets else 20
    formatting = (25 if b.get("name") else 0) + (25 if profile.get("education") else 0) + (25 if profile.get("experience") else 0) + (25 if profile.get("skills") else 0)
    overall = int(round(contact * 0.12 + summary * 0.12 + skills * 0.34 + exp_score * 0.18 + impact * 0.14 + formatting * 0.10))
    return {"overall": overall, "contact": contact, "summary": summary, "skills": skills, "experience": exp_score, "impact": impact, "formatting": formatting, "issues": []}


def build_docx_bytes(profile):
    doc = Document()
    b = profile.get("basics") or {}
    if b.get("name"):
        p = doc.add_heading(b["name"], level=0)
        p.alignment = 1
    contact = " | ".join(filter(None, [b.get("email"), b.get("phone"), b.get("location"), b.get("linkedin"), b.get("github"), b.get("portfolio")]))
    if contact:
        cp = doc.add_paragraph(contact)
        cp.alignment = 1
    if profile.get("summary"):
        doc.add_heading("Summary", level=1)
        doc.add_paragraph(profile["summary"])
    if profile.get("skills"):
        doc.add_heading("Skills", level=1)
        doc.add_paragraph(", ".join(profile["skills"]))
    if profile.get("experience"):
        doc.add_heading("Experience", level=1)
        for exp in profile["experience"]:
            dates = " – ".join(filter(None, [exp.get("startDate"), exp.get("endDate")]))
            doc.add_paragraph(f"{exp.get('role', '')} — {exp.get('company', '')}" + (f" ({dates})" if dates else ""))
            for bl in exp.get("bullets", []):
                doc.add_paragraph(bl, style="List Bullet")
    if profile.get("projects"):
        doc.add_heading("Projects", level=1)
        for pr in profile["projects"]:
            doc.add_paragraph(pr.get("name", ""))
            for bl in pr.get("bullets", []):
                doc.add_paragraph(bl, style="List Bullet")
    if profile.get("education"):
        doc.add_heading("Education", level=1)
        for ed in profile["education"]:
            doc.add_paragraph(" — ".join(filter(None, [ed.get("school"), ed.get("degree"), ed.get("gpa")])))
    buf = io.BytesIO()
    doc.save(buf)
    buf.seek(0)
    return buf


def create_app():
    init_db()
    app = Flask(__name__)
    CORS(app, resources={r"/api/*": {"origins": [re.compile(r"^chrome-extension://"), re.compile(r"^http://(localhost|127\.0\.0\.1)(:\d+)?$")]}, r"/(harvest|application)": {"origins": [re.compile(r"^chrome-extension://"), re.compile(r"^http://(localhost|127\.0\.0\.1)(:\d+)?$")]}})

    @app.get("/api/health")
    @app.get("/health")
    def health():
        return jsonify(status="ok", uptime_s=int(time.time() - _started_at), services=["resume-parser", "tailor-engine", "form-memory", "docx-export", "ollama-probe"])

    @app.get("/api/status")
    def status():
        settings = get_settings()
        ollama = probe_ollama(settings["ollamaUrl"], settings["ollamaModel"])
        active = f"ollama ({settings['ollamaModel']})" if ollama["reachable"] and settings["preferredEngine"] in ("auto", "ollama") else "heuristic"
        with get_db() as conn:
            fm_count = conn.execute("SELECT COUNT(*) FROM form_memory").fetchone()[0]
            ts_count = conn.execute("SELECT COUNT(*) FROM tailor_sessions").fetchone()[0]
            app_count = conn.execute("SELECT COUNT(*) FROM applications").fetchone()[0]
            job_count = conn.execute("SELECT COUNT(*) FROM jobs").fetchone()[0]
            has_profile = conn.execute("SELECT 1 FROM kv_store WHERE key='profile'").fetchone() is not None
            run_rows = conn.execute("SELECT * FROM runs ORDER BY timestamp DESC LIMIT 12").fetchall()
        runs = [{"id": r["id"], "type": r["type"], "label": r["label"], "status": r["status"], "engine": r["engine"], "detail": r["detail"], "durationMs": r["duration_ms"], "timestamp": r["timestamp"]} for r in run_rows]
        db_bytes = os.path.getsize(DB_PATH) if os.path.exists(DB_PATH) else 0
        return jsonify(
            status="ok",
            uptime_s=int(time.time() - _started_at),
            activeEngine=active,
            settings=settings,
            ollama=ollama,
            gemini={"configured": False, "model": "local-mode"},
            storage={
                "path": "applypilot-companion/applypilot.db", "bytes": db_bytes, "exists": os.path.exists(DB_PATH),
                "hasProfile": has_profile, "formMemoryCount": fm_count, "tailorSessionsCount": ts_count,
                "applicationsCount": app_count, "jobsCount": job_count,
            },
            recentRuns=runs,
        )

    @app.get("/api/ollama/status")
    def ollama_status():
        settings = get_settings()
        return jsonify(probe_ollama(request.args.get("url") or settings["ollamaUrl"], request.args.get("model") or settings["ollamaModel"]))

    @app.get("/api/settings")
    def api_get_settings():
        return jsonify(settings=get_settings())

    @app.put("/api/settings")
    def api_put_settings():
        body = request.get_json(force=True, silent=True) or {}
        if body.get("ollamaUrl") and not is_loopback_url(body["ollamaUrl"]):
            return jsonify(error="Ollama URL must point to localhost or 127.0.0.1."), 400
        if body.get("flaskUrl") and not is_loopback_url(body["flaskUrl"]):
            return jsonify(error="Flask URL must point to localhost or 127.0.0.1."), 400
        settings = get_settings()
        for k in ("preferredEngine", "ollamaUrl", "ollamaModel", "flaskUrl", "dailyGoal", "autoLearnForms"):
            if k in body:
                settings[k] = body[k]
        save_kv("settings", settings)
        return jsonify(ok=True, settings=settings)

    @app.get("/api/profile")
    def api_get_profile():
        return jsonify(profile=load_kv("profile"))

    @app.put("/api/profile")
    @app.post("/api/profile")
    def api_put_profile():
        body = request.get_json(force=True, silent=True) or {}
        prof = normalize_profile(body.get("profile", body))
        save_kv("profile", prof)
        if get_settings().get("autoLearnForms", True):
            sync_profile_to_memory(prof)
        return jsonify(ok=True, profile=prof)

    @app.post("/api/resume/parse")
    def api_parse_resume():
        started = time.time()
        body = request.get_json(force=True, silent=True) or {}
        settings = get_settings()
        steps = []
        try:
            s1 = time.time()
            text, method, pages, warnings = extract_text_from_upload(body)
            steps.append({"step": f"Extract text ({method})", "status": "ok" if text else "warn", "detail": f"{len(text)} chars across {pages} page(s).", "durationMs": int((time.time() - s1) * 1000)})
            if not text:
                return jsonify(error="No readable text found in file.", warnings=warnings), 422

            profile = None
            parse_method = f"{method}+heuristic"
            ollama = probe_ollama(settings["ollamaUrl"], settings["ollamaModel"])
            if settings["preferredEngine"] in ("auto", "ollama") and ollama["reachable"]:
                s2 = time.time()
                model = settings["ollamaModel"] if ollama["modelAvailable"] else (ollama["models"][0] if ollama["models"] else settings["ollamaModel"])
                ok, res, ms = run_ollama_json(
                    settings["ollamaUrl"], model,
                    "Extract structured resume JSON strictly from the text. Never invent facts.",
                    "Return JSON keys: basics (name,title,email,phone,location,linkedin,github,portfolio), summary, skills, experience ([{company,role,location,startDate,endDate,bullets}]), education ([{school,degree,field,startDate,endDate,gpa}]), projects ([{name,tech,url,bullets}]), certifications ([{name,issuer,date}]).\n\n" + text[:18000],
                )
                if ok and isinstance(res, dict):
                    profile = normalize_profile(res, source_filename=body.get("filename"), raw_text=text)
                    parse_method = f"{method}+ollama({model})"
                    steps.append({"step": "Structured parse (Ollama)", "status": "ok", "detail": f"{len(profile['experience'])} role(s), {len(profile['skills'])} skill(s).", "durationMs": ms})
                else:
                    steps.append({"step": "Structured parse (Ollama)", "status": "warn", "detail": str(res), "durationMs": ms})

            if profile is None:
                s3 = time.time()
                profile = parse_resume_heuristic(text, str(body.get("filename") or "pasted-resume.txt"))
                steps.append({"step": "Structured parse (heuristic)", "status": "ok", "detail": f"{len(profile['experience'])} role(s), {len(profile['skills'])} skill(s).", "durationMs": int((time.time() - s3) * 1000)})

            save_kv("profile", profile)
            if settings.get("autoLearnForms", True):
                sync_profile_to_memory(profile, site=str(body.get("filename") or "resume-import"))
            dur = int((time.time() - started) * 1000)
            record_run("parse", str(body.get("filename") or "Pasted resume"), "completed", parse_method, f"{len(profile['experience'])} roles · {len(profile['skills'])} skills", dur)
            return jsonify(profile=profile, warnings=warnings, method=parse_method, charCount=len(text), pageCount=pages, durationMs=dur, confidence="high" if "ollama" in parse_method else "medium", steps=steps)
        except Exception as exc:
            dur = int((time.time() - started) * 1000)
            record_run("parse", str(body.get("filename") or "Resume parse"), "error", settings["preferredEngine"], str(exc), dur)
            return jsonify(error=str(exc)), 400

    @app.get("/api/tailor/sessions")
    def api_get_sessions():
        with get_db() as conn:
            rows = conn.execute("SELECT payload_json FROM tailor_sessions ORDER BY created_at DESC LIMIT 25").fetchall()
        return jsonify(sessions=[json.loads(r["payload_json"]) for r in rows])

    @app.post("/api/tailor")
    def api_tailor():
        started = time.time()
        body = request.get_json(force=True, silent=True) or {}
        profile = body.get("profileOverride") or load_kv("profile")
        if not profile:
            return jsonify(error="Upload a resume before tailoring."), 400
        jd_text = str(body.get("jdText") or "").strip()
        if len(jd_text) < 20:
            return jsonify(error="Paste a fuller job description."), 400

        settings = get_settings()
        analysis = analyze_jd(jd_text, profile, str(body.get("jobTitle") or ""), str(body.get("company") or ""))
        ats_before = compute_ats(profile, analysis)
        engine_used = "heuristic"
        edits = []
        cover_note = f"Hi {analysis['company']} team, I'm excited to apply for the {analysis['title']} role."
        steps = [{"step": "Analyze JD", "status": "ok", "detail": f"{len(analysis['matchedSkills'])} matched, {len(analysis['missingSkills'])} missing skills.", "durationMs": 2}]

        ollama = probe_ollama(settings["ollamaUrl"], settings["ollamaModel"])
        if settings["preferredEngine"] in ("auto", "ollama") and ollama["reachable"]:
            model = settings["ollamaModel"] if ollama["modelAvailable"] else (ollama["models"][0] if ollama["models"] else settings["ollamaModel"])
            ok, res, ms = run_ollama_json(
                settings["ollamaUrl"], model,
                "You are a truthful technical resume editor. Never invent employers, dates, or fake numbers.",
                f"Tailor summary and suggest up to 4 missing JD keywords for this role ({analysis['title']} at {analysis['company']}). Return JSON: {{\"summary\": string, \"suggestedSkillsToAdd\": string[], \"coverNote\": string}}.\nPROFILE:\n{json.dumps(profile)[:8000]}\nJD:\n{jd_text[:8000]}",
            )
            if ok and isinstance(res, dict):
                engine_used = f"ollama:{model}"
                if res.get("summary"):
                    edits.append({"id": "edit_summary", "section": "summary", "targetLabel": "Professional Summary", "type": "rewrite", "before": profile.get("summary", ""), "after": str(res["summary"]).strip(), "reason": "Aligned summary with target role.", "source": engine_used, "needsVerification": False, "accepted": True})
                add_skills = [str(s).strip() for s in (res.get("suggestedSkillsToAdd") or []) if str(s).strip()]
                if add_skills:
                    edits.append({"id": "edit_skills", "section": "skills", "targetLabel": "Skills Section", "type": "add_keyword", "before": ", ".join(profile.get("skills", [])), "after": ", ".join(add_skills), "reason": "Confirm hands-on experience before keeping.", "source": "jd-keyword", "needsVerification": True, "accepted": True})
                cover_note = str(res.get("coverNote") or cover_note)
                steps.append({"step": f"Tailor ({engine_used})", "status": "ok", "detail": f"Proposed {len(edits)} edit(s).", "durationMs": ms})

        if not edits and analysis["matchedSkills"]:
            top = analysis["matchedSkills"][:5]
            edits.append({"id": "edit_summary", "section": "summary", "targetLabel": "Professional Summary", "type": "rewrite", "before": profile.get("summary", ""), "after": f"{profile['basics'].get('title') or 'Software Engineer'} experienced with {', '.join(top)}. {profile.get('summary', '')}".strip(), "reason": "Highlighted matching JD skills.", "source": "local-heuristic", "needsVerification": False, "accepted": True})
        if not any(e["id"] == "edit_skills" for e in edits) and analysis["missingSkills"]:
            edits.append({"id": "edit_skills", "section": "skills", "targetLabel": "Skills Section", "type": "add_keyword", "before": ", ".join(profile.get("skills", [])), "after": ", ".join(analysis["missingSkills"][:4]), "reason": "Missing keywords detected — keep only verified skills.", "source": "jd-keyword", "needsVerification": True, "accepted": False})

        tailored_profile = json.loads(json.dumps(profile))
        for e in edits:
            if e["accepted"] and e["section"] == "summary":
                tailored_profile["summary"] = e["after"]
            if e["accepted"] and e["section"] == "skills":
                for sk in [x.strip() for x in e["after"].split(",") if x.strip()]:
                    if sk.lower() not in {z.lower() for z in tailored_profile["skills"]}:
                        tailored_profile["skills"].append(sk)

        ats_after = compute_ats(tailored_profile, analyze_jd(jd_text, tailored_profile, analysis["title"], analysis["company"]))
        dur = int((time.time() - started) * 1000)
        session = {
            "id": uid("tailor"), "createdAt": now_iso(), "jobTitle": analysis["title"], "company": analysis["company"],
            "jobUrl": str(body.get("jobUrl") or ""), "jdText": jd_text, "engineUsed": engine_used, "durationMs": dur,
            "analysis": analysis, "scoreBefore": ats_before["overall"], "scoreAfter": ats_after["overall"],
            "ats": ats_after, "edits": edits, "tailoredProfile": tailored_profile, "coverNote": cover_note, "steps": steps,
        }
        with get_db() as conn:
            conn.execute("INSERT INTO tailor_sessions(id, payload_json, created_at) VALUES(?,?,?)", (session["id"], json.dumps(session), session["createdAt"]))
        record_run("tailor", f"{session['jobTitle']} · {session['company']}", "completed", engine_used, f"ATS {ats_before['overall']} → {ats_after['overall']}", dur)
        return jsonify(session=session)

    @app.post("/api/tailor/docx")
    def api_docx():
        body = request.get_json(force=True, silent=True) or {}
        profile = body.get("profile") or load_kv("profile") or {}
        buf = build_docx_bytes(profile)
        return send_file(buf, as_attachment=True, download_name="tailored-resume.docx", mimetype="application/vnd.openxmlformats-officedocument.wordprocessingml.document")

    @app.get("/api/form-memory")
    def api_list_fm():
        return jsonify(entries=list_form_memory_entries())

    @app.post("/api/form-memory/learn")
    @app.post("/api/form-memory")
    def api_learn_fm():
        body = request.get_json(force=True, silent=True) or {}
        items = body.get("fields") if isinstance(body.get("fields"), list) else [body]
        saved, skipped = [], []
        with _lock:
            for item in items:
                entry, err = upsert_form_field(
                    item.get("label") or item.get("name"),
                    item.get("value"),
                    name=str(item.get("name") or ""),
                    field_type=str(item.get("type") or "text"),
                    site=str(item.get("site") or "extension"),
                    category=item.get("category"),
                )
                if entry:
                    saved.append(entry)
                else:
                    skipped.append(err)
        if saved:
            record_run("form_learn", f"Learned {len(saved)} form field(s)", "completed", "form-memory", f"Saved from {items[0].get('site', 'form')}", 2)
        return jsonify(ok=True, saved=saved, skipped=skipped, entries=list_form_memory_entries())

    @app.delete("/api/form-memory/<entry_id>")
    def api_delete_fm(entry_id):
        with get_db() as conn:
            conn.execute("DELETE FROM form_memory WHERE id = ?", (entry_id,))
        return jsonify(ok=True, entries=list_form_memory_entries())

    @app.post("/api/form-memory/match")
    def api_match_fm():
        body = request.get_json(force=True, silent=True) or {}
        fields = body.get("fields") or []
        bump = bool(body.get("bumpUsage"))
        entries = list_form_memory_entries()
        by_key = {e["canonicalKey"]: e for e in entries}
        matches = []
        with get_db() as conn:
            for f in fields:
                label, name, ftype = str(f.get("label") or ""), str(f.get("name") or ""), str(f.get("type") or "text")
                if ftype.lower() == "password" or SENSITIVE_RE.search(f"{label} {name}"):
                    matches.append({"fieldId": f.get("fieldId"), "label": label, "matched": False, "confidence": 0, "matchReason": "Blocked sensitive field"})
                    continue
                key, _, _, _ = canonicalize_field(label, f"{name} {f.get('placeholder', '')}")
                hit = by_key.get(key)
                if hit:
                    if bump:
                        conn.execute("UPDATE form_memory SET usage_count = usage_count + 1 WHERE id = ?", (hit["id"],))
                    matches.append({"fieldId": f.get("fieldId"), "label": label, "matched": True, "confidence": 0.98, "matchReason": f"Canonical match ({key})", "entry": hit})
                else:
                    matches.append({"fieldId": f.get("fieldId"), "label": label, "matched": False, "confidence": 0, "matchReason": "No learned value yet"})
        return jsonify(matches=matches)

    @app.get("/api/applications")
    def api_list_apps():
        with get_db() as conn:
            rows = conn.execute("SELECT * FROM applications ORDER BY created_at DESC").fetchall()
        apps = [{"id": r["id"], "company": r["company"], "role": r["role"], "url": r["url"], "status": r["status"], "matchScore": r["match_score"], "engineUsed": r["engine_used"], "notes": r["notes"], "tailorSessionId": r["tailor_session_id"], "createdAt": r["created_at"], "updatedAt": r["updated_at"]} for r in rows]
        return jsonify(applications=apps)

    @app.post("/api/applications")
    @app.post("/application")
    def api_create_app():
        body = request.get_json(force=True, silent=True) or {}
        now = now_iso()
        aid = uid("app")
        with get_db() as conn:
            conn.execute(
                "INSERT INTO applications(id, company, role, url, status, match_score, engine_used, notes, tailor_session_id, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                (aid, str(body.get("company") or "Company"), str(body.get("role") or body.get("position") or "Role"), str(body.get("url") or ""), str(body.get("status") or "applied"), int(body.get("matchScore") or 0), str(body.get("engineUsed") or "extension"), str(body.get("notes") or ""), body.get("tailorSessionId"), now, now),
            )
        return jsonify(ok=True, stored=1, application={"id": aid, "company": body.get("company", "Company"), "role": body.get("role") or body.get("position", "Role")})

    @app.patch("/api/applications/<aid>")
    def api_update_app(aid):
        body = request.get_json(force=True, silent=True) or {}
        with get_db() as conn:
            if body.get("status") in ("saved", "applied", "interview", "offer", "rejected"):
                conn.execute("UPDATE applications SET status=?, updated_at=? WHERE id=?", (body["status"], now_iso(), aid))
            if isinstance(body.get("notes"), str):
                conn.execute("UPDATE applications SET notes=?, updated_at=? WHERE id=?", (body["notes"], now_iso(), aid))
        return jsonify(ok=True)

    @app.delete("/api/applications/<aid>")
    def api_delete_app(aid):
        with get_db() as conn:
            conn.execute("DELETE FROM applications WHERE id=?", (aid,))
        return jsonify(ok=True)

    @app.get("/api/jobs")
    def api_list_jobs():
        with get_db() as conn:
            rows = conn.execute("SELECT * FROM jobs ORDER BY created_at DESC LIMIT 60").fetchall()
        jobs = [{"id": r["id"], "title": r["title"], "company": r["company"], "url": r["url"], "site": r["site"], "jdSnippet": r["jd_snippet"], "matchScore": r["match_score"], "missingSkills": json.loads(r["missing_skills_json"]), "createdAt": r["created_at"]} for r in rows]
        return jsonify(jobs=jobs)

    @app.post("/api/jobs")
    @app.post("/harvest")
    def api_create_job():
        body = request.get_json(force=True, silent=True) or {}
        with get_db() as conn:
            conn.execute(
                "INSERT INTO jobs(id, title, company, url, site, jd_snippet, match_score, missing_skills_json, created_at) VALUES(?,?,?,?,?,?,?, ?,?)",
                (uid("job"), str(body.get("title") or "Untitled role"), str(body.get("company") or ""), str(body.get("url") or ""), str(body.get("site") or "extension"), str(body.get("jdText") or body.get("jd") or "")[:500], int(body.get("matchScore") or body.get("fit") or 0), json.dumps(body.get("missingSkills") or body.get("gaps") or []), now_iso()),
            )
        return jsonify(ok=True, stored=1)

    @app.get("/api/flask/files")
    def api_flask_files():
        files = []
        for name, full in [
            ("companion.py", os.path.join(BASE_DIR, "companion.py")),
            ("requirements.txt", os.path.join(BASE_DIR, "requirements.txt")),
            ("start.sh", os.path.join(BASE_DIR, "start.sh")),
            ("start.bat", os.path.join(BASE_DIR, "start.bat")),
            ("content/backend-bridge.js", os.path.join(EXT_DIR, "content", "backend-bridge.js")),
        ]:
            if os.path.exists(full):
                with open(full, "r", encoding="utf-8") as fh:
                    files.append({"name": name, "content": fh.read()})
        return jsonify(files=files)

    @app.get("/api/extension/download")
    def api_download_zip():
        mem = io.BytesIO()
        with zipfile.ZipFile(mem, "w", zipfile.ZIP_DEFLATED) as zf:
            if os.path.isdir(EXT_DIR):
                for root, _, names in os.walk(EXT_DIR):
                    for n in names:
                        fp = os.path.join(root, n)
                        rel = os.path.relpath(fp, EXT_DIR)
                        zf.write(fp, os.path.join("applypilot-v3.2", rel))
            for n in ("companion.py", "requirements.txt", "start.sh", "start.bat"):
                fp = os.path.join(BASE_DIR, n)
                if os.path.exists(fp):
                    zf.write(fp, os.path.join("applypilot-v3.2", "applypilot-companion", n))
        mem.seek(0)
        return send_file(mem, as_attachment=True, download_name="applypilot-v3.2-flask-bundle.zip", mimetype="application/zip")

    # Serve the built React dashboard UI when ../dist exists
    @app.get("/favicon.ico")
    def favicon():
        return Response(status=204)

    @app.get("/")
    @app.get("/<path:req_path>")
    def serve_ui(req_path=""):
        dist_real = os.path.realpath(DIST_DIR)
        if req_path:
            candidate = os.path.realpath(os.path.join(dist_real, req_path))
            if candidate.startswith(dist_real + os.sep) and os.path.isfile(candidate):
                ext = os.path.splitext(candidate)[1].lower()
                forced_mime = {
                    ".js": "application/javascript",
                    ".mjs": "application/javascript",
                    ".css": "text/css",
                    ".html": "text/html",
                    ".svg": "image/svg+xml",
                    ".json": "application/json",
                }.get(ext)
                return send_file(candidate, mimetype=forced_mime) if forced_mime else send_file(candidate)
        index_html = os.path.join(dist_real, "index.html")
        if os.path.isfile(index_html):
            return send_file(index_html, mimetype="text/html")
        ollama = probe_ollama(get_settings()["ollamaUrl"], get_settings()["ollamaModel"])
        state = f"Online ({escape(ollama['configuredModel'])})" if ollama["reachable"] else "Offline"
        return Response(
            f"<html><body style='font:14px system-ui;max-width:680px;margin:2rem auto;color:#0f172a'>"
            f"<h1>ApplyPilot Flask Backend Running</h1>"
            f"<p>Ollama: <b>{state}</b> · DB: <code>applypilot.db</code></p>"
            f"<p>Run <code>npm install && npm run build</code> in the repo root to serve the full dashboard UI right here.</p>"
            f"</body></html>",
            mimetype="text/html",
        )

    return app


app = create_app()

if __name__ == "__main__":
    print(f"ApplyPilot Unified Flask Backend listening on http://{HOST}:{PORT}")
    print(f"  Dashboard UI: {'serving ' + DIST_DIR if os.path.isfile(os.path.join(DIST_DIR, 'index.html')) else 'run npm run build to enable'}")
    print(f"  SQLite DB:    {DB_PATH}")
    app.run(host=HOST, port=PORT, threaded=True)
