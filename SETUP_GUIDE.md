# ApplyPilot Local Suite (v3.2.0)

Everything runs locally on your machine from this single repository:

- **`applypilot-companion/`** — Unified Python **Flask + SQLite** backend (`companion.py`). Serves the REST API **and** this built dashboard UI at `http://127.0.0.1:8765`.
- **`extension/`** — Upgraded **ApplyPilot Chrome Extension v3.2.0** (Manifest V3) with `content/backend-bridge.js` for automatic form learning and backend autofill.
- **`src/` & `server.ts`** — React dashboard UI (plus optional Node/Express dev server).

## Quick Start (100% Local with Flask)

### 1. Start the Flask Backend & Dashboard UI
Make sure **Python 3.10+** is installed. (**Node.js 20+** is only needed once to build the dashboard UI so Flask can serve it at `/`.)

**macOS / Linux:**
```bash
cd applypilot-companion
chmod +x start.sh
./start.sh
```

**Windows (PowerShell / CMD):**
```powershell
cd applypilot-companion
.\start.bat
```

Open **`http://127.0.0.1:8765`** — you'll see the full ApplyPilot dashboard UI powered by Flask + SQLite (`applypilot-companion/applypilot.db`).

### 2. Optional: Enable Local Ollama LLM
Install Ollama, start it, and pull a model:
```bash
ollama serve
ollama pull qwen2.5:7b
```
The dashboard automatically detects Ollama at `http://127.0.0.1:11434` and shows its live status.

### 3. Load the Chrome Extension
1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the **`extension/`** folder from this repository.
4. Click the ApplyPilot icon → **Settings** → set **Companion URL** to `http://127.0.0.1:8765` → click **Save** and **Test**.

## What Runs Where
- **PDF/DOCX/TXT resume parsing**: `POST /api/resume/parse` (`pypdf` + `python-docx` + Ollama/heuristic)
- **Live backend & Ollama status**: `GET /api/status` & `GET /api/ollama/status`
- **Resume tailoring & ATS scoring**: `POST /api/tailor`
- **Word export (`.docx`)**: `POST /api/tailor/docx`
- **Smart Form Memory** (learns GitHub/LinkedIn/custom inputs, blocks passwords/cards/SSNs): `GET /api/form-memory`, `POST /api/form-memory/learn`, `POST /api/form-memory/match`
- **Applications & harvested jobs**: `/api/applications`, `/api/jobs`, `/harvest`, `/application`
