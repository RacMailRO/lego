@echo off
rem Starts the local PDF service for Technic Studio 3D (PDF Assisted Build).
rem If another process already listens on the port (e.g. an older copy of the service),
rem it is stopped first, so the service always restarts with the current code.
setlocal
cd /d "%~dp0"
set PORT=4790
if exist .venv\Scripts\python.exe (set PY=.venv\Scripts\python.exe) else (set PY=python)

for /f "tokens=5" %%P in ('netstat -ano ^| findstr /r /c:"127.0.0.1:%PORT% .*LISTENING" /c:"0.0.0.0:%PORT% .*LISTENING"') do (
  if not "%%P"=="0" (
    echo Port %PORT% is used by PID %%P - stopping it...
    taskkill /PID %%P /T /F >nul 2>&1 || echo   could not stop PID %%P ^(try running as administrator^)
  )
)

rem wait until Windows releases the socket (up to ~15 s)
set /a TRIES=0
:waitfree
netstat -ano | findstr /r /c:":%PORT% .*LISTENING" >nul
if errorlevel 1 goto start
set /a TRIES+=1
if %TRIES% geq 15 (
  echo Port %PORT% is still in use after 15 s - giving up.
  exit /b 1
)
timeout /t 1 /nobreak >nul
goto waitfree

:start
%PY% -m uvicorn server:app --host 127.0.0.1 --port %PORT%
