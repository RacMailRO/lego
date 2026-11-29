@echo off
rem Starts the local PDF service for Technic Studio 3D (PDF Assisted Build).
cd /d "%~dp0"
if exist .venv\Scripts\python.exe (set PY=.venv\Scripts\python.exe) else (set PY=python)
%PY% -m uvicorn server:app --host 127.0.0.1 --port 4790
