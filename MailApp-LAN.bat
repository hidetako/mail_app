@echo off
rem ============================================================
rem  Simple Sync Mail - LAN launcher
rem  Use this to access the app from iPad / other devices
rem  on the same Wi-Fi. A PIN is required for access.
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

if not exist node_modules (
  echo First run: installing dependencies...
  call npm install --no-fund --no-audit
)

set /p LAN_PIN=Set a PIN for access from other devices (e.g. 1234):
if "%LAN_PIN%"=="" (
  echo A PIN is required for LAN mode.
  pause
  exit /b 1
)
set HOST=0.0.0.0

echo.
echo On your iPad, open Safari and go to the http://192.168.x.x:3000
echo address shown below, then enter any username and the PIN as password.
echo.
node server.js
pause
