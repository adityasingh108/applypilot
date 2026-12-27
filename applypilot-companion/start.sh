#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
if [ ! -d ".venv" ]; then
  python3 -m venv .venv
fi
source .venv/bin/activate
python -m pip install --upgrade pip -q
python -m pip install -r requirements.txt -q

# Build the React dashboard UI once if dist/ doesn't exist and npm is installed
if [ ! -f "../dist/index.html" ] && command -v npm >/dev/null 2>&1; then
  echo "Building local ApplyPilot dashboard UI..."
  (cd .. && npm install --silent && npm run build)
fi

python companion.py
