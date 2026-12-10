// 添付ファイル(PDF など)を開けるアプリを、この PC に入っているものの中から探す(Windows)。
//
// これまで「指定したアプリで開く」には、アプリの場所(.exe のフルパス)を自分で入力する必要があった。
// PC に詳しくない人には難しいので、Windows がその種類のファイル用として覚えているアプリ
// (右クリックの「プログラムから開く」に出るもの)を一覧にして、選ぶだけで済むようにする。
// 戻り値: [{ name: 'Adobe Acrobat', path: 'C:\\...\\Acrobat.exe' }, ...]
const { execFile } = require('child_process');

// Windows の登録情報(レジストリ)から、その拡張子に結び付いているアプリの起動コマンドを集める
const SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ext = '.' + $env:MAILAPP_OPEN_EXT
$root = 'Registry::HKEY_CLASSES_ROOT'
$user = 'Registry::HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\' + $ext
$ids = New-Object System.Collections.Generic.List[string]
function Add-Names([string]$key) {
  $k = Get-Item -LiteralPath $key
  if ($k) { foreach ($n in $k.GetValueNames()) { if ($n) { $ids.Add($n) } } }
}
# いま既定になっているもの → 「プログラムから開く」の候補 → 最近使ったアプリ
$uc = (Get-ItemProperty -LiteralPath ($user + '\UserChoice')).ProgId
if ($uc) { $ids.Add($uc) }
$d = (Get-Item -LiteralPath ($root + '\' + $ext)).GetValue('')
if ($d) { $ids.Add($d) }
Add-Names ($root + '\' + $ext + '\OpenWithProgids')
Add-Names ($user + '\OpenWithProgids')
$owl = Get-Item -LiteralPath ($user + '\OpenWithList')
if ($owl) { foreach ($n in $owl.GetValueNames()) { if ($n -ne 'MRUList') { $ids.Add('Applications\' + $owl.GetValue($n)) } } }
$seen = @{}
foreach ($id in $ids) {
  $k = Get-Item -LiteralPath ($root + '\' + $id + '\shell\open\command')
  if (-not $k) { continue }
  $cmd = [Environment]::ExpandEnvironmentVariables([string]$k.GetValue(''))
  $exe = $null
  if ($cmd -match '^\s*"([^"]+\.exe)"') { $exe = $Matches[1] } elseif ($cmd -match '^\s*(\S+\.exe)') { $exe = $Matches[1] }
  if (-not $exe -or -not (Test-Path -LiteralPath $exe)) { continue }
  $leaf = [IO.Path]::GetFileName($exe).ToLower()
  if ($leaf -eq 'rundll32.exe' -or $leaf -eq 'openwith.exe') { continue }
  if ($seen[$exe.ToLower()]) { continue }
  $seen[$exe.ToLower()] = $true
  $vi = (Get-Item -LiteralPath $exe).VersionInfo
  $name = $vi.FileDescription
  if (-not $name) { $name = $vi.ProductName }
  if (-not $name) { $name = [IO.Path]::GetFileNameWithoutExtension($exe) }
  Write-Output ($name.Trim() + [char]9 + $exe)
}
`;

// 調べた結果は覚えておく。6 時間たったものは、覚えている結果をすぐ返し、裏で調べ直す
// (PowerShell で調べるのに 1〜3 秒かかり、以前は設定画面を開くたびに待たされていた)
const cache = new Map(); // ext → { at, apps }
const CACHE_MS = 6 * 60 * 60 * 1000;
const refreshing = new Set();

function listOpenApps(ext) {
  ext = String(ext || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!ext) return Promise.resolve([]);
  if (process.env.MAILAPP_FAKE_OPEN_APPS) {
    // テスト用: 一覧を与える
    try {
      return Promise.resolve(JSON.parse(process.env.MAILAPP_FAKE_OPEN_APPS));
    } catch {
      return Promise.resolve([]);
    }
  }
  if (process.platform !== 'win32') return Promise.resolve([]);
  const hit = cache.get(ext);
  if (hit) {
    if (Date.now() - hit.at >= CACHE_MS && !refreshing.has(ext)) {
      refreshing.add(ext);
      scan(ext).finally(() => refreshing.delete(ext));
    }
    return Promise.resolve(hit.apps);
  }
  return scan(ext);
}

function scan(ext) {
  return new Promise((resolve) => {
    // PowerShell 7 から呼ばれたときに、その部品置き場を引き継がない(Windows PowerShell が自分の部品を読めなくなる)
    const env = { ...process.env, MAILAPP_OPEN_EXT: ext };
    for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k];
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')],
      { encoding: 'utf8', timeout: 20000, windowsHide: true, env },
      (err, stdout) => {
        const apps = String(stdout || '')
          .split(/\r?\n/)
          .map((l) => l.split('\t'))
          .filter((p) => p.length === 2 && p[0] && p[1])
          .map(([name, file]) => ({ name: name.trim(), path: file.trim() }));
        if (!err || apps.length) cache.set(ext, { at: Date.now(), apps });
        resolve(apps);
      }
    );
  });
}

// Windows の「プログラムから開く」(アプリを選ぶ画面)を使えるか
const chooserAvailable = () => process.platform === 'win32';

module.exports = { listOpenApps, chooserAvailable };
