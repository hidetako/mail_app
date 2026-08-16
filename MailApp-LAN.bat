@echo off
rem ============================================================
rem  Simple Sync Mail - LAN launcher
rem  Use this to access the app from iPad / iPhone / other PCs
rem  on the same Wi-Fi. A PIN is required for access.
rem
rem  The PIN is saved to lan-pin.txt after the first run,
rem  so this can be placed in the Startup folder for
rem  unattended launch on an always-on PC.
rem ============================================================
title Simple Sync Mail (LAN)
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 goto :no_node

rem If the app is already running, just open the window and quit.
rem (No update, no second server - clicking the icon twice is safe.)
netstat -ano | findstr /r /c:"TCP .*:3000 .*LISTENING" >nul 2>nul
if not errorlevel 1 (
  node scripts\open-window.js
  exit /b
)

rem Auto-update to the latest version on every launch (skipped if git is missing)
where git >nul 2>nul
if errorlevel 1 goto :skip_update
if not exist .git goto :skip_update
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
:skip_update

if not exist node_modules (
  echo First run: installing dependencies. This takes a minute...
  call npm install --no-fund --no-audit
)
if not exist node_modules goto :no_modules

rem Reuse the saved PIN if present; otherwise ask once and save it.
rem NOTE: do not read %LAN_PIN% inside an if/else block - cmd expands it
rem before the block runs, so the value typed here would always look empty.
set "LAN_PIN="
if exist lan-pin.txt set /p LAN_PIN=<lan-pin.txt
if not "%LAN_PIN%"=="" goto :have_pin

:ask_pin
rem Started with no visible window? Never wait for input - nobody can type.
if defined NO_PAUSE (
  echo No PIN is saved yet, and this window is hidden, so it cannot be typed here.
  echo Run MailApp-LAN.bat directly once to set the PIN, then use the icon again.
  exit /b 1
)
set "LAN_PIN="
set /p LAN_PIN=Set a PIN for access from other devices, for example 1234:
if "%LAN_PIN%"=="" (
  echo A PIN is required for LAN mode. Please type one.
  goto :ask_pin
)
>lan-pin.txt echo %LAN_PIN%
echo PIN saved to lan-pin.txt - next launches will not ask again.

:have_pin
set HOST=0.0.0.0

echo.
echo On other devices, open the http://192.168.x.x:3000 address shown
echo below, then type the PIN on the login screen.
echo.
node server.js

if defined NO_PAUSE exit /b
echo.
echo ============================================================
echo  The app has stopped. The message above shows why.
echo ============================================================
if not defined NO_PAUSE pause
exit /b

:no_modules
echo.
echo Failed to install dependencies (node_modules is missing).
echo Check your network connection, then run this file again.
if not defined NO_PAUSE pause
exit /b 1

:no_node
echo.
echo Node.js is required but not installed.
echo Opening the download page... Install the LTS version, then run this again.
start "" https://nodejs.org/
if not defined NO_PAUSE pause
exit /b 1
