@echo off
rem Batch AI analysis of every set in "C:\temp\ai\lego pdf2mpd\technic_2025_instructions".
rem Only the unified (largest) PDF is processed for sets with several booklets.
rem Results show up in the app (tab "PDF") with the box photo and the model name.
rem Examples:
rem   run_batch_technic.bat                          all sets, all stages
rem   run_batch_technic.bat --list                   show the plan only
rem   run_batch_technic.bat --only 42211 --steps 1-5
rem   run_batch_technic.bat --stages ingest,inventory   no Ollama needed
cd /d "%~dp0"
if exist .venv\Scripts\python.exe (set PY=.venv\Scripts\python.exe) else (set PY=python)
%PY% batch_technic.py %*
echo.
pause
