# アプリ内の「更新」だけで、インストーラーでの入れ直しまで終わることを Windows の実物で確かめる。
#
# 自動更新の部品(.git)が無い古い PC を再現し(.git を消し、版を 0.0.1 に見せる)、
# アプリを起動して画面の「今すぐ更新」と同じ依頼を出す。アプリが自分でインストーラーを取り、
# 入れ直し、起動し直して、本来の版になり .git も戻ることを見る。
# 使い方: pwsh test/installer-selfupdate.ps1 -Dir <インストール先> -Dist <dist フォルダ>
param(
  [Parameter(Mandatory = $true)][string]$Dir,
  [Parameter(Mandatory = $true)][string]$Dist
)
$ErrorActionPreference = 'Stop'
$Dist = (Resolve-Path $Dist).Path
$base = if (Test-Path (Join-Path $Dir 'org-presets.json')) { 'MailApp-Staff-Setup' } else { 'MailApp-Setup' }
$manifest = Join-Path $Dist "$base.json"
$exe = Join-Path $Dist "$base.exe"
if (-not (Test-Path $manifest) -or -not (Test-Path $exe)) { Write-Error "アプリ内更新用の配布物がありません: $base.exe / $base.json"; exit 1 }
$pkg = Join-Path $Dir 'package.json'
$real = (Get-Content $pkg -Raw | ConvertFrom-Json).version
Write-Host "本来の版: $real / 配布物: $base"

function Get-AppVersion {
  try { return (Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/version' -TimeoutSec 3).version } catch { return $null }
}
function Show-Logs {
  foreach ($f in @((Join-Path $Dir 'mailapp-start.log'), (Join-Path $Dir 'mailapp-update.json'), (Join-Path $env:TEMP 'mailapp-update\installer.log'))) {
    if (Test-Path $f) { Write-Host "---- $f"; Get-Content $f -Tail 60 }
  }
}
function Stop-App {
  $stop = Join-Path $Dir 'MailApp-Stop.bat'
  if (Test-Path $stop) { cmd /c "`"$stop`"" | Out-Null }
}

try {
  # 古い PC を再現: 自動更新の部品を消し、古い版に見せる
  Remove-Item -Recurse -Force (Join-Path $Dir '.git')
  [IO.File]::WriteAllText($pkg, ((Get-Content $pkg -Raw) -replace '"version":\s*"[^"]+"', '"version": "0.0.1"'))

  # 取りに行く先を、いま作ったインストーラーに向ける(本番は GitHub のリリース)
  $env:MAILAPP_INSTALLER_MANIFEST_URL = $manifest
  $env:MAILAPP_INSTALLER_URL = $exe
  $env:SYNC_DISABLED = '1'
  Start-Process (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList "`"$(Join-Path $Dir 'MailApp-App.vbs')`"", 'quiet'

  $ok = $false
  for ($i = 0; $i -lt 90; $i++) { Start-Sleep 2; if ((Get-AppVersion) -eq '0.0.1') { $ok = $true; break } }
  if (-not $ok) { Show-Logs; Write-Error '古い版に見せたアプリが起動しませんでした'; exit 1 }
  Write-Host '古い版(0.0.1)として起動しました。画面の「今すぐ更新」と同じ依頼を出します'

  Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:3000/api/update/now' -ContentType 'application/json' -Body '{}' | Out-Null

  $ok = $false
  for ($i = 0; $i -lt 240; $i++) {
    Start-Sleep 2
    # (入れ直しのあとの起動で通常の更新も走るので、本来の版より新しくなっていてもよい)
    $now = Get-AppVersion
    if ($now -and ($now -ne '0.0.1') -and (Test-Path (Join-Path $Dir '.git\HEAD'))) { $ok = $true; break }
  }
  if (-not $ok) { Show-Logs; Write-Error "アプリ内の更新で v$real になりませんでした"; exit 1 }
  Write-Host "アプリ内の更新だけで v$now になり、自動更新の部品(.git)も戻りました"

  # 入れ直しのあと、通常の自動更新(git)ができる状態になっていること
  $git = Join-Path $Dir 'tools/git/cmd/git.exe'
  $changed = & $git -C $Dir status --porcelain --untracked-files=no
  if ($LASTEXITCODE -ne 0) { Show-Logs; Write-Error '入れ直しのあと、同梱の git で更新元を読めません'; exit 1 }
  if ($changed) { Show-Logs; Write-Error "入れ直しのあとに変更扱いのファイルがあります(更新を取り込めない): $changed"; exit 1 }
  Start-Sleep 3
  $st = Get-Content (Join-Path $Dir 'mailapp-update.json') -Raw | ConvertFrom-Json
  if ($st.installer.state -ne 'done') { Show-Logs; Write-Error "入れ直しの結果が記録されていません: $($st.installer.state)"; exit 1 }
  Write-Host "記録: インストーラーで v$($st.installer.from) → v$($st.installer.version) ($($st.installer.state))"
} finally {
  Stop-App
}
