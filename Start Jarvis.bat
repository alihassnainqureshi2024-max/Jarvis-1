@echo off
title J.A.R.V.I.S. Desktop - close this window to stop Jarvis
cd /d "%~dp0"
echo.
echo   Starting J.A.R.V.I.S. in Desktop mode...
echo   Keep this window open while you use Jarvis. Close it to stop.
echo.

rem Open Jarvis in its own app-style window after 3 seconds (Chrome if installed, otherwise your default browser)
set "URL=http://127.0.0.1:5000"
set "BROWSER="
reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe" >nul 2>&1 && set "BROWSER=chrome.exe"
if not defined BROWSER reg query "HKLM\Software\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe" >nul 2>&1 && set "BROWSER=chrome.exe"
if defined BROWSER (
  start "" /min cmd /c "timeout /t 3 /nobreak >nul & start "" %BROWSER% --app=%URL%"
) else (
  start "" /min cmd /c "timeout /t 3 /nobreak >nul & start "" %URL%"
)

py app.py
if errorlevel 1 (
  echo.
  echo   Jarvis stopped with an error. Common fixes:
  echo   - Run:  py -m pip install -r requirements.txt
  echo   - Make sure your .env file is in this folder.
  echo.
  pause
)

