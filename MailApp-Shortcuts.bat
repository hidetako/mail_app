@echo off
rem ============================================================
rem  Simple Sync Mail - create desktop / startup shortcuts
rem  Double-click this file. It asks two questions, then makes
rem  the shortcuts for you (icon included).
rem ============================================================
title Simple Sync Mail (shortcuts)
cd /d "%~dp0"

set MODE=
set /p ANS=Use LAN mode so iPad / iPhone can connect? [Y/n]: 
if /i not "%ANS%"=="n" set MODE=lan

set STARTUP=
set /p ANS2=Start the app automatically when Windows starts? [Y/n]: 
if /i not "%ANS2%"=="n" set STARTUP=-Startup

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\make-shortcuts.ps1" -Mode "%MODE%" %STARTUP%

pause
