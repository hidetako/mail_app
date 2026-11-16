@echo off
chcp 65001 >nul
title シンプル同期メール 動作チェック
cd /d "%~dp0"
if exist "tools\node\node.exe" set "PATH=%~dp0tools\node;%~dp0tools\git\cmd;%PATH%"

echo ============================================================
echo  シンプル同期メール 動作チェック
echo  この画面の内容をそのままコピーして渡してください
echo ============================================================
echo.
echo [1] フォルダ
echo     %CD%
echo.
echo [2] 必要なファイル
if exist MailApp-App.vbs (echo     OK  MailApp-App.vbs) else (echo     NG  MailApp-App.vbs がありません → git pull が必要です)
if exist MailApp.ico (echo     OK  MailApp.ico) else (echo     NG  MailApp.ico がありません)
if exist node_modules (echo     OK  node_modules) else (echo     NG  node_modules がありません)
if exist lan-pin.txt (echo     OK  lan-pin.txt^(LANモードのPIN設定済み^)) else (echo     --  lan-pin.txt なし^(LANモードは初回にPIN入力が必要^))
echo.
echo [3] バージョン
where node >nul 2>nul
if errorlevel 1 (echo     NG  Node.js が見つかりません) else (for /f %%v in ('node -p "require('./package.json').version" 2^>nul') do echo     アプリ v%%v)
for /f "tokens=*" %%c in ('git log -1 --format^=%%h 2^>nul') do echo     コミット %%c
echo.
echo [4] いま動いているか（ポート3000）
set RUNNING=0
for /f "tokens=*" %%L in ('netstat -ano ^| findstr /r /c:"TCP .*:3000 .*LISTENING"') do set RUNNING=1
if "%RUNNING%"=="1" (echo     動いています) else (echo     動いていません)
echo.
echo [5] スクリプト実行（wscript）が使えるか
if exist "%WINDIR%\System32\wscript.exe" (echo     OK  wscript.exe があります) else (echo     NG  wscript.exe がありません)
"%WINDIR%\System32\wscript.exe" //B //T:15 "%~dp0scripts\hello.vbs"
if errorlevel 1 (
  echo     NG  スクリプトを実行できませんでした
  echo         セキュリティ対策ソフトや会社のポリシーで
  echo         禁止されている可能性があります
) else (
  echo     OK  スクリプトを実行できました
)
echo.
echo [6] 前回の起動ログ（mailapp-start.log）
if exist mailapp-start.log (
  type mailapp-start.log
) else (
  echo     ありません＝アイコンからバッチが動いていません
)
echo.
echo ============================================================
pause
