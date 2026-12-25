#!/usr/bin/env python3
"""ApplyPilot Companion server (stdlib-only).

Serves http://127.0.0.1:8765

Endpoints:
  POST /harvest      -> append harvested job record to harvest.jsonl
  POST /application  -> append submitted application record to applications.jsonl
  GET  /             -> tiny HTML status page (counts, last entries)
  GET  /health       -> JSON {"status": "ok"}

Records are appended as JSON Lines: one JSON object per line,
UTF-8, keys sorted, no HTML escaping. The extension's bridge is
fire-and-forget, so the server never raises on bad payloads - it
just records what it got.

Usage:
  python3 companion.py
"""

import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

HOST = "127.0.0.1"
PORT = 8765
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
HARVEST_FILE = os.path.join(BASE_DIR, "harvest.jsonl")
APPLICATION_FILE = os.path.join(BASE_DIR, "applications.jsonl")
MAX_BODY_BYTES = 2 * 1024 * 1024  # 2 MB safety cap

_lock = threading.Lock()
_started_at = time.time()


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


class CompanionHandler(BaseHTTPRequestHandler):
    server_version = "ApplyPilotCompanion/1.0"
    protocol_version = "HTTP/1.1"

    # ---------- helpers ----------

    def _send(self, code, body, content_type="application/json; charset=utf-8"):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        # The extension may POST from various origins; stay permissive.
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return {}
        if length > MAX_BODY_BYTES:
            return None
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, dict) else {"data": data}
        except (json.JSONDecodeError, UnicodeDecodeError):
            return None

    def log_message(self, fmt, *args):
        sys.stderr.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

    # ---------- routing ----------

    def do_OPTIONS(self):
        self._send(204, b"", "text/plain")

    def do_GET(self):
        path = urlsplit(self.path).path
        if path in ("/", "/index.html"):
            self._send(200, self._status_page(), "text/html; charset=utf-8")
        elif path == "/health":
            self._send(200, json.dumps({"status": "ok", "uptime_s": int(time.time() - _started_at)}))
        elif path == "/harvest":
            self._send(200, json.dumps(_read_jsonl(HARVEST_FILE), ensure_ascii=False, default=str))
        elif path == "/application":
            self._send(200, json.dumps(_read_jsonl(APPLICATION_FILE), ensure_ascii=False, default=str))
        else:
            self._send(404, json.dumps({"error": "not found", "path": path}))

    def do_POST(self):
        path = urlsplit(self.path).path
        if path not in ("/harvest", "/application"):
            self._send(404, json.dumps({"error": "not found", "path": path}))
            return
        record = self._read_body()
        if record is None:
            self._send(400, json.dumps({"error": "invalid JSON body"}))
            return
        record.setdefault("received_at", time.strftime("%Y-%m-%dT%H:%M:%S%z"))
        target = HARVEST_FILE if path == "/harvest" else APPLICATION_FILE
        try:
            _append_jsonl(target, record)
        except OSError as exc:
            self._send(500, json.dumps({"error": str(exc)}))
            return
        self._send(200, json.dumps({"ok": True, "stored": 1}))

    # ---------- status page ----------

    def _status_page(self):
        hs, as_ = _file_stat(HARVEST_FILE), _file_stat(APPLICATION_FILE)
        recent_h = _read_jsonl(HARVEST_FILE, limit=5)
        recent_a = _read_jsonl(APPLICATION_FILE, limit=5)

        def rows(items, title_key, link_key):
            if not items:
                return "<li><em>(none yet)</em></li>"
            out = []
            for it in reversed(items):  # newest first
                title = str(it.get(title_key) or it.get("title") or "?")
                link = str(it.get(link_key) or it.get("url") or "")
                when = str(it.get("received_at") or "")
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
        html = """<!DOCTYPE html>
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
        return html


def main():
    server = ThreadingHTTPServer((HOST, PORT), CompanionHandler)
    print("ApplyPilot Companion listening on http://%s:%d" % (HOST, PORT))
    print("  POST /harvest      -> harvest.jsonl")
    print("  POST /application  -> applications.jsonl")
    print("  GET  /             -> status page")
    print("Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")


if __name__ == "__main__":
    main()
