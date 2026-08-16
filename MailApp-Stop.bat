@echo off
rem ============================================================
rem  Simple Sync Mail - stop the hidden server
rem  Use this when the app was started without a window
rem  (MailApp-App.vbs) and you want to stop or restart it.
rem ============================================================
title Simple Sync Mail (stop)

set FOUND=0
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /r /c:"TCP .*:3000 .*LISTENING"') do (
  taskkill /PID %%p /F >nul 2>nul
  if not errorlevel 1 set FOUND=1
)

if "%FOUND%"=="1" (
  echo The mail app has been stopped.
) else (
  echo The mail app was not running.
)
timeout /t 3 >nul
