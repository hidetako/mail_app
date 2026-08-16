@echo off
rem ============================================================
rem  Simple Sync Mail - one-click launcher
rem  Double-click this file to start the app.
rem  (Closing this window stops the app.)
rem
rem  Set NO_PAUSE=1 to skip every "press any key" prompt.
rem  MailApp-App.vbs uses it to run this file with no visible window.
rem ============================================================
title Simple Sync Mail
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required but not installed.
  echo Opening the download page... Install the LTS version, then run this again.
  start "" https://nodejs.org/
  if not defined NO_PAUSE pause
  exit /b 1
)

rem If the app is already running, just open the window and quit.
rem (No update, no second server - clicking the icon twice is safe.)
netstat -ano | findstr /r /c:"TCP .*:3000 .*LISTENING" >nul 2>nul
if not errorlevel 1 (
  node scripts\open-window.js
  exit /b
)

rem Auto-update to the latest version on every launch (skipped if git is missing)
where git >nul 2>nul
if not errorlevel 1 if exist .git (
  rem Never let git wait for a password prompt (it would hang a hidden window)
set GIT_TERMINAL_PROMPT=0
set GCM_INTERACTIVE=never
echo Checking for updates...
  rem npm install rewrites package-lock.json, which blocks git pull.
  rem Drop that local change so updates never get stuck.
  git checkout -- package-lock.json 2>nul
  git pull --ff-only
  if errorlevel 1 echo Update skipped - starting with the current version.
  if exist node_modules call npm install --no-fund --no-audit >nul 2>nul
)

if not exist node_modules (
  echo First run: installing dependencies. This takes a minute...
  call npm install --no-fund --no-audit
  if errorlevel 1 (
    echo npm install failed. Check your network and try again.
    if not defined NO_PAUSE pause
    exit /b 1
  )
)

node server.js

if defined NO_PAUSE exit /b
echo.
echo ============================================================
echo  The app has stopped. The message above shows why.
echo ============================================================
pause
