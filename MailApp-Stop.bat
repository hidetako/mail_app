@echo off
chcp 65001 >nul
rem ============================================================
rem  Simple Sync Mail - stop the app (and any stuck launcher)
rem ============================================================
title シンプル同期メール(停止)
cd /d "%~dp0"

set FOUND=0
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /r /c:"TCP .*:3000 .*LISTENING"') do (
  taskkill /PID %%p /F >nul 2>nul
  if not errorlevel 1 set FOUND=1
)

rem 見えない画面で入力待ちなどのまま残っている起動処理も片付ける
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'MailApp(-LAN)?\.bat|scripts.\start\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>nul

if "%FOUND%"=="1" (
  echo メールアプリを停止しました。
) else (
  echo メールアプリは動いていませんでした。
)
echo 残っていた起動処理があれば、あわせて片付けました。
ping -n 3 127.0.0.1 >nul
