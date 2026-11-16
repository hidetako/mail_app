@if exist "%~dp0tools\node\node.exe" set "PATH=%~dp0tools\node;%~dp0tools\git\cmd;%PATH%"
@echo off & cd /d "%~dp0" & node scripts\start.js --lan & if not defined NO_PAUSE pause

rem ============================================================
rem  Simple Sync Mail - LAN launcher
rem  Use this to access the app from iPad / iPhone / other PCs
rem  on the same Wi-Fi. A PIN is required for access.
rem  The PIN is asked once and saved to lan-pin.txt.
rem
rem  Everything is done by scripts\start.js - see MailApp.bat for why
rem  this file is only one line.
rem ============================================================
