# シンプル同期メールのショートカットを作る
#   -Mode lan   : iPad などから使える LAN モードで起動する
#   -Startup    : PC起動時に本体だけ静かに立ち上げるショートカットも作る
param([string]$Mode = "", [switch]$Startup)

$base = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$vbs  = Join-Path $base "MailApp-App.vbs"
$icon = Join-Path $base "MailApp.ico"

if (-not (Test-Path $vbs)) {
  Write-Host ""
  Write-Host "MailApp-App.vbs が見つかりません。" -ForegroundColor Red
  Write-Host "先に更新を取り込んでください:"
  Write-Host "    cd $base"
  Write-Host "    git checkout -- package-lock.json"
  Write-Host "    git pull"
  exit 1
}

$shell = New-Object -ComObject WScript.Shell

function New-AppShortcut([string]$path, [string]$arguments) {
  $sc = $shell.CreateShortcut($path)
  $sc.TargetPath = Join-Path $env:WINDIR "System32\wscript.exe"
  $sc.Arguments = $arguments
  $sc.WorkingDirectory = $base
  $sc.Description = "シンプル同期メール"
  if (Test-Path $icon) { $sc.IconLocation = $icon }
  $sc.Save()
  Write-Host "作成しました: $path" -ForegroundColor Green
}

$argLine = """" + $vbs + """"
if ($Mode) { $argLine = $argLine + " " + $Mode }

$desktop = [Environment]::GetFolderPath("Desktop")
New-AppShortcut (Join-Path $desktop "シンプル同期メール.lnk") $argLine

$startupDir = [Environment]::GetFolderPath("Startup")

# 以前の(黒い画面が出る)自動起動ショートカットがあれば片付ける
Get-ChildItem -Path $startupDir -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {
  $old = $shell.CreateShortcut($_.FullName)
  if ($old.TargetPath -like "*\MailApp.bat" -or $old.TargetPath -like "*\MailApp-LAN.bat") {
    Remove-Item $_.FullName -Force
    Write-Host ("削除しました(黒い画面が出る古い自動起動): " + $_.Name) -ForegroundColor Yellow
  }
}

if ($Startup) {
  New-AppShortcut (Join-Path $startupDir "シンプル同期メール(自動起動).lnk") ($argLine + " quiet")
}

Write-Host ""
Write-Host "完了しました。" -ForegroundColor Cyan
