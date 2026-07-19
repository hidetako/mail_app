@echo off
rem ============================================================
rem  Simple Sync Mail - LAN launcher
rem  Use this to access the app from iPad / other devices
rem  on the same Wi-Fi. A PIN is required for access.
rem
rem  The PIN is saved to lan-pin.txt after the first run,
rem  so this can be placed in the Startup folder for
rem  unattended launch on an always-on PC.
rem ============================================================
title Simple Sync Mail (LAN)
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required but not installed.
  start "" https://nodejs.org/
  pause
  exit /b 1
)

rem Auto-update to the latest version on every launch (skipped if git is missing)
where git >nul 2>nul
if not errorlevel 1 if exist .git (
  echo Checking for updates...
  git pull --ff-only
  if exist node_modules call npm install --no-fund --no-audit >nul 2>nul
)

if not exist node_modules (
  echo First run: installing dependencies...
  call npm install --no-fund --no-audit
)

rem Reuse the saved PIN if present; otherwise ask once and save it
if exist lan-pin.txt (
  set /p LAN_PIN=<lan-pin.txt
) else (
  set /p LAN_PIN=Set a PIN for access from other devices (e.g. 1234):
  if "%LAN_PIN%"=="" (
    echo A PIN is required for LAN mode.
    pause
    exit /b 1
  )
  >lan-pin.txt echo %LAN_PIN%
  echo PIN saved to lan-pin.txt - next launches will not ask again.
)
set HOST=0.0.0.0

echo.
echo On other devices, open the http://192.168.x.x:3000 address shown
echo below (leave username empty, enter the PIN as the password).
echo.
node server.js
pause
