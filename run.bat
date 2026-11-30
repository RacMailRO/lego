@echo off
rem Starts the Vite dev server (Technic Studio 3D) and the local PDF service.
rem If another process already listens on the port (e.g. an older dev server),
rem it is stopped first, so the app always restarts with the current code.
setlocal
cd /d "%~dp0"
if "%PORT%"=="" (set DEV_PORT=4720) else (set DEV_PORT=%PORT%)

for /f "tokens=5" %%P in ('netstat -ano ^| findstr /r /c:"127.0.0.1:%DEV_PORT% .*LISTENING" /c:"0.0.0.0:%DEV_PORT% .*LISTENING" /c:"\[::1\]:%DEV_PORT% .*LISTENING"') do (
  if not "%%P"=="0" (
    echo Port %DEV_PORT% is used by PID %%P - stopping it...
    taskkill /PID %%P /T /F >nul 2>&1 || echo   could not stop PID %%P ^(try running as administrator^)
  )
)

rem wait until Windows releases the socket (up to ~15 s)
set /a TRIES=0
:waitfree
netstat -ano | findstr /r /c:":%DEV_PORT% .*LISTENING" >nul
if errorlevel 1 goto start
set /a TRIES+=1
if %TRIES% geq 15 (
  echo Port %DEV_PORT% is still in use after 15 s - giving up.
  exit /b 1
)
timeout /t 1 /nobreak >nul
goto waitfree

:start
rem The local PDF service (PDF Assisted Build, port 4790) runs in its own window; its script
rem stops an older copy first. Set NO_PDF=1 to start only the app.
if "%NO_PDF%"=="" (
  if exist pdf_service\run_pdf_service.bat (
    echo Starting the PDF service in a separate window...
    start "Technic Studio - PDF service" /d "%~dp0pdf_service" cmd /k run_pdf_service.bat
  )
)
npm run dev
