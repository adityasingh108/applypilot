@echo off
cd /d "%~dp0"
if not exist ".venv" (
  python -m venv .venv
)
call .venv\Scripts\activate.bat
python -m pip install --upgrade pip -q
python -m pip install -r requirements.txt -q

if not exist "..\dist\index.html" (
  where npm >nul 2>nul
  if %errorlevel%==0 (
    echo Building local ApplyPilot dashboard UI...
    pushd ..
    call npm install
    call npm run build
    popd
  )
)

python companion.py
