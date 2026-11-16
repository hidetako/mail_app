@if exist "%~dp0tools\node\node.exe" set "PATH=%~dp0tools\node;%~dp0tools\git\cmd;%PATH%"
@echo off & cd /d "%~dp0" & node scripts\start.js & if not defined NO_PAUSE pause

rem ============================================================
rem  Simple Sync Mail - one-click launcher
rem  Double-click this file to start the app.
rem  (Closing this window stops the app.)
rem
rem  Everything (update, start, "already running" handling) is done
rem  by scripts\start.js. Keeping this file to a single line matters:
rem  git pull may replace this very file while it is running, and cmd
rem  would then continue from the wrong position.
rem
rem  Line 1 only puts the bundled Node.js/Git (installer builds) on PATH.
rem  Keep its length unchanged: git pull may replace this file while line 2 runs.
rem  Set NO_PAUSE=1 to skip the "press any key" prompt.
rem ============================================================
