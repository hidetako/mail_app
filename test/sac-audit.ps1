# スマート アプリ コントロール(Windows 11 の保護機能)で、このアプリの何が止められるかを洗い出す。
#
# 職員の PC で「インストールできない」と止められた原因は、インストーラーに発行元の電子署名が無いこと。
# 署名を付けるにあたり、インストーラーだけで足りるのか、中の部品(起動用のスクリプトなど)にも要るのかを、
# Microsoft が配っている「監査用のポリシー」(止めずに、止めるはずだったものを記録する)で確かめる。
#
# 1. 入れたあとのファイルの署名の有無を数える
# 2. 監査用のポリシーを入れる(評判の問い合わせなし = 署名だけで判定)
# 3. 公開中のインストーラーで入れる → 起動 → 窓の確認 → 止める → アンインストール
# 4. 記録(止めるはずだったファイル)を一覧にする
#
# 調べるためのもので、合否は付けない(常に成功で終わる)。
# 使い方: pwsh test/sac-audit.ps1 [-Installer <exe>] [-Dir <入れる先>]
param(
  [string]$Installer = '',
  [string]$Dir = 'C:\mailapp-sac-test'
)
$ErrorActionPreference = 'Continue'
$work = Join-Path $env:RUNNER_TEMP 'sac-audit'
if (-not $env:RUNNER_TEMP) { $work = Join-Path $env:TEMP 'sac-audit' }
New-Item -ItemType Directory -Force $work | Out-Null
$report = New-Object System.Collections.Generic.List[string]
function Say([string]$line) { Write-Host $line; $report.Add($line) }
function Section([string]$title) { Say ''; Say "## $title" }

# ---- 0. 環境
Section '環境'
$os = Get-CimInstance Win32_OperatingSystem
Say "- OS: $($os.Caption) $($os.Version)"
Say "- PowerShell の言語モード(入れる前): $(powershell -NoProfile -Command '$ExecutionContext.SessionState.LanguageMode')"

# スマート アプリ コントロールのポリシーの見本(Windows に入っている)。スクリプトを取り締まる設定かどうかを見る
$example = 'C:\Windows\schemas\CodeIntegrity\ExamplePolicies\SmartAppControl.xml'
if (Test-Path $example) {
  $rules = ([xml](Get-Content $example -Raw)).SiPolicy.Rules.Rule | ForEach-Object { $_.Option }
  Say "- 見本のポリシー(SmartAppControl.xml)の設定: $($rules -join ' / ')"
  Say "- スクリプトの取り締まり: $(if ($rules -contains 'Disabled:Script Enforcement') { '無効(スクリプトは対象外)' } else { '有効(署名の無いスクリプトは制限される)' })"
} else {
  Say "- 見本のポリシーはこの Windows にありません: $example"
}

# ---- 1. インストーラーを用意
if (-not $Installer) {
  $Installer = Join-Path $work 'MailApp-Setup.exe'
  curl.exe -fsSL --retry 3 -o $Installer 'https://github.com/hidetako/mail_app/releases/latest/download/MailApp-Setup.exe'
}
if (-not (Test-Path $Installer)) { Say 'インストーラーを取れませんでした'; exit 0 }
$sig = Get-AuthenticodeSignature $Installer
Say "- インストーラー: $([IO.Path]::GetFileName($Installer)) / 署名: $($sig.Status) $($sig.SignerCertificate.Subject)"

# ---- 2. 監査用のポリシーを入れる
Section '監査用のポリシー'
$zip = Join-Path $work 'sacaudit.zip'
$pol = Join-Path $work 'policies'
curl.exe -fsSL --retry 3 -o $zip 'https://aka.ms/sacauditpolicies'
$applied = $false
if (Test-Path $zip) {
  Expand-Archive -Path $zip -DestinationPath $pol -Force
  $bin = Get-ChildItem $pol -Recurse -Filter '*NoISG*' | Select-Object -First 1
  Say "- 取得したファイル: $((Get-ChildItem $pol -Recurse -File | ForEach-Object { $_.Name }) -join ', ')"
  if ($bin) {
    $out = & citool.exe --update-policy $bin.FullName -json 2>&1 | Out-String
    Say "- citool --update-policy: $($out.Trim() -replace '\s+', ' ')"
    & citool.exe -r 2>&1 | Out-Null
    $applied = $true
  }
} else {
  Say '- 監査用のポリシーを取れませんでした'
}
try {
  $list = (& citool.exe -lp -json 2>$null | Out-String | ConvertFrom-Json).Policies
  foreach ($p in $list | Where-Object { $_.FriendlyName -match 'VerifiedAndReputable' -or $_.IsEnforced }) {
    Say "- ポリシー: $($p.FriendlyName) / 有効: $($p.IsEnforced) / 配置: $($p.IsOnDisk) / 許可済み: $($p.IsAuthorized)"
  }
} catch { Say "- ポリシーの一覧を読めません: $_" }
Say "- PowerShell の言語モード(入れた後): $(powershell -NoProfile -Command '$ExecutionContext.SessionState.LanguageMode')"

# ---- 3. 記録を空にしてから、入れる → 起動 → 止める → 消す
$ciLog = 'Microsoft-Windows-CodeIntegrity/Operational'
$scriptLog = 'Microsoft-Windows-AppLocker/MSI and Script'
wevtutil.exe cl $ciLog 2>$null
wevtutil.exe cl $scriptLog 2>$null
$started = Get-Date

Section '動かしてみる'
Start-Process -Wait -FilePath $Installer -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', "/DIR=$Dir", '/TASKS='
Say "- インストール: $(if (Test-Path (Join-Path $Dir 'server.js')) { '完了' } else { '失敗' })"

# 自動更新(同梱の git で取りに行く)も動かす。同梱の git には署名の無い部品が多いので、使われるものを記録に出す
$env:SYNC_DISABLED = '1'
Start-Process (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList "`"$(Join-Path $Dir 'MailApp-App.vbs')`""
$ver = $null
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep 2
  try { $ver = (Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/version' -TimeoutSec 3).version } catch {}
  if ($ver) { break }
}
Say "- 起動(アイコンと同じ VBS から): $(if ($ver) { "v$ver で起動" } else { '起動しませんでした' })"
Start-Sleep 10
$node = Join-Path $Dir 'tools\node\node.exe'
if (Test-Path $node) {
  Push-Location $Dir
  $n = & $node -e "const n = require('./lib/find-window').findAppWindows({ focus: false }); console.log(n === null ? 'null(調べられない)' : n)"
  Pop-Location
  Say "- 窓の確認(PowerShell で Windows に問い合わせる部品): $n"
}
$git = Join-Path $Dir 'tools\git\cmd\git.exe'
if (Test-Path $git) {
  & $git -C $Dir fetch --quiet origin 2>&1 | Out-Null
  Say "- 同梱の git で更新を取りに行く(fetch): $(if ($LASTEXITCODE -eq 0) { '成功' } else { "失敗($LASTEXITCODE)" })"
  & $git -C $Dir pull --ff-only --quiet 2>&1 | Out-Null
  Say "- 同梱の git で更新を取り込む(pull): $(if ($LASTEXITCODE -eq 0) { '成功' } else { "失敗($LASTEXITCODE)" })"
  & $git -C $Dir status --porcelain --untracked-files=no 2>&1 | Out-Null
  $npm = & (Join-Path $Dir 'tools\node\npm.cmd') --version 2>&1 | Select-Object -First 1
  Say "- 同梱の npm: $npm"
  if (Test-Path (Join-Path $Dir 'mailapp-update.json')) { Say "- 更新の記録: $((Get-Content (Join-Path $Dir 'mailapp-update.json') -Raw) -replace '\s+', ' ')" }
}
$stop = Join-Path $Dir 'MailApp-Stop.bat'
if (Test-Path $stop) { cmd /c "`"$stop`"" | Out-Null }
Get-Process msedge, chrome -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

# ---- 4. 入れたファイルの署名の有無(アンインストールの前に数える)
Section '入れたファイルの署名'
$files = Get-ChildItem $Dir -Recurse -File -Force -Include *.exe, *.dll, *.node, *.vbs, *.ps1, *.psm1, *.msi, *.sys -ErrorAction SilentlyContinue
$rows = foreach ($f in $files) {
  $s = Get-AuthenticodeSignature $f.FullName
  [pscustomobject]@{ Path = $f.FullName.Substring($Dir.Length + 1); Ext = $f.Extension.ToLower(); Status = "$($s.Status)"; Signer = $s.SignerCertificate.Subject }
}
foreach ($g in $rows | Group-Object Ext, Status | Sort-Object Name) { Say "- $($g.Name): $($g.Count) 個" }
$unsigned = @($rows | Where-Object { $_.Status -eq 'NotSigned' })
Say "- 署名が無いもの: $($unsigned.Count) 個 (うち実行ファイル・DLL: $(@($unsigned | Where-Object { $_.Ext -in '.exe', '.dll' }).Count) 個)"
foreach ($g in $unsigned | Group-Object { ($_.Path -split '\\')[0..1] -join '\' } | Sort-Object Count -Descending | Select-Object -First 25) {
  Say "  - $($g.Name): $($g.Count) 個 (例: $(($g.Group | Select-Object -First 3 | ForEach-Object { [IO.Path]::GetFileName($_.Path) }) -join ', '))"
}
$signers = $rows | Where-Object { $_.Status -ne 'NotSigned' } | Group-Object { "$(($_.Signer -split ',')[0]) [$($_.Status)]" } | Sort-Object Count -Descending | Select-Object -First 8
foreach ($g in $signers) { Say "- 署名あり: $($g.Name) … $($g.Count) 個" }

$unins = Get-ChildItem $Dir -Filter 'unins*.exe' | Select-Object -First 1
if ($unins) {
  $us = Get-AuthenticodeSignature $unins.FullName
  Say "- アンインストーラー($($unins.Name))の署名: $($us.Status) $($us.SignerCertificate.Subject)"
  Start-Process -Wait -FilePath $unins.FullName -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'
  Say "- アンインストール: $(if (Test-Path (Join-Path $Dir 'server.js')) { '残っています' } else { '完了' })"
}
Start-Sleep 5

# ---- 5. 記録を読む(止めるはずだったもの)
Section '保護機能が止めるはずだったもの(監査の記録)'
function Read-Events([string]$log, [int[]]$ids) {
  try { @(Get-WinEvent -FilterHashtable @{ LogName = $log; Id = $ids; StartTime = $started } -ErrorAction Stop) } catch { @() }
}
$mine = 'mailapp-sac-test|MailApp-Setup|\\is-[0-9A-Z]+\.tmp\\|sac-audit'
$ci = foreach ($e in Read-Events $ciLog @(3076, 3077, 3033, 3034)) {
  $d = @{}
  foreach ($n in ([xml]$e.ToXml()).Event.EventData.Data) { if ($n.Name) { $d[$n.Name] = $n.'#text' } }
  [pscustomobject]@{ Id = $e.Id; File = $d['File Name']; Process = $d['Process Name']; Policy = $d['PolicyName'] }
}
$ci = @($ci)
Say "- 実行ファイル・DLL の記録: $($ci.Count) 件 (ポリシー別: $((($ci | Group-Object Policy | ForEach-Object { "$($_.Name)=$($_.Count)" }) -join ', ')))"
$ours = @($ci | Where-Object { $_.File -match $mine -or $_.Process -match $mine })
Say "- このアプリに関係するもの: $($ours.Count) 件"
foreach ($g in $ours | Group-Object File | Sort-Object Count -Descending | Select-Object -First 60) {
  Say "  - $($g.Name) (呼び出し元: $([IO.Path]::GetFileName(($g.Group[0].Process))))"
}
$others = @($ci | Where-Object { -not ($_.File -match $mine -or $_.Process -match $mine) })
Say "- 関係ないもの(テスト用の PC 自身の部品): $($others.Count) 件 (例: $((($others | Group-Object File | Select-Object -First 5 | ForEach-Object { [IO.Path]::GetFileName($_.Name) }) -join ', ')))"

$sc = foreach ($e in Read-Events $scriptLog @(8028, 8029, 8036, 8037, 8038, 8039, 8040)) {
  $x = [xml]$e.ToXml()
  $path = $x.Event.UserData.FirstChild.FilePath
  if (-not $path) { $path = ($e.Message -split "`n")[0] }
  [pscustomobject]@{ Id = $e.Id; File = "$path" }
}
$sc = @($sc)
Say "- スクリプトの記録: $($sc.Count) 件"
foreach ($g in $sc | Group-Object File | Sort-Object Count -Descending | Select-Object -First 40) {
  Say "  - [$($g.Group[0].Id)] $($g.Name) ×$($g.Count)"
}
if (-not $applied) { Say '- (監査用のポリシーを入れられなかったので、上の記録は参考になりません)' }

if ($env:GITHUB_STEP_SUMMARY) { $report | Out-File -FilePath $env:GITHUB_STEP_SUMMARY -Encoding utf8 -Append }
exit 0
