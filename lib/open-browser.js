// ブラウザでアプリを開く。Windows に Chrome があれば「アプリ」ウィンドウ
// (タブもアドレスバーも無い画面)で開き、無ければ既定のブラウザで開く。
// server.js と scripts/open-window.js の両方から使う。

const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');

function findChrome() {
  if (process.platform !== 'win32') return null;
  const dirs = [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA,
  ].filter(Boolean);
  for (const dir of dirs) {
    const exe = path.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

// Chrome に「アプリとしてインストール」済みなら、その起動ショートカット(--app-id)を探す。
// --app=URL で開いた窓はタスクバーで Chrome のアイコンにまとめられてしまうが、
// インストール済みアプリとして開けば専用のアイコン・専用のグループになる。
// スタートメニューにある Chrome 作成のショートカット(名前がアプリ名で、引数に --app-id)を使う
const os = require('os');
const { execFileSync } = require('child_process');
const PWA_CACHE = path.join(os.tmpdir(), 'mailapp-pwa-shortcut.json');

// スタートメニューを探すのは時間がかかる(ショートカットが多い PC では数秒)。以前はアイコンを押したときに探していたため、
// その日の最初の 1 回は画面が出るまで待たされていた。いまは本体が裏で探して控えておき(warmPwaCache)、
// アイコンを押したときは控えを読むだけにする。見つかった結果は 30 日使う
// (見つかったショートカットが消えていれば、控えは使わない)。見つからなかった結果は 7 日使う
// (週明けの最初の 1 回も待たせないため。あとから入れた場合は、本体が裏で半日ごとに探し直して見つける)
const PWA_FOUND_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const PWA_MISSING_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
function readPwaCache() {
  try {
    const c = JSON.parse(fs.readFileSync(PWA_CACHE, 'utf8'));
    if (!c || !c.at) return null;
    if (c.found) return c.lnk && fs.existsSync(c.lnk) && Date.now() - c.at < PWA_FOUND_KEEP_MS ? c : null;
    return Date.now() - c.at < PWA_MISSING_KEEP_MS ? c : null;
  } catch {
    return null;
  }
}
function pwaScanArgs() {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(PWA_SCRIPT, 'utf16le').toString('base64')];
}
function savePwaScan(out) {
  const line = String(out || '').split(/\r?\n/).map((l) => l.trim()).find((l) => l.includes('\t'));
  const found = line ? line.split('\t') : null;
  const result = found
    ? { found: true, lnk: found[0], target: found[1], args: found[2], at: Date.now() }
    : { found: false, lnk: '', at: Date.now() };
  try {
    fs.writeFileSync(PWA_CACHE, JSON.stringify(result));
  } catch {}
  return result;
}
const PWA_SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'",
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
  '$ws=New-Object -ComObject WScript.Shell',
  '$dirs=@("$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs","$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs")',
  'foreach($d in $dirs){ Get-ChildItem -LiteralPath $d -Recurse -Filter *.lnk | ForEach-Object {',
  '  $s=$ws.CreateShortcut($_.FullName)',
  "  if($s.Arguments -match '--app-id=' -and $s.TargetPath -match 'chrome(_proxy)?\\.exe$' -and $_.BaseName -like 'シンプル同期メール*'){",
  '    Write-Output ($_.FullName + "`t" + $s.TargetPath + "`t" + $s.Arguments); break } } }',
].join('\n');

function findInstalledPwa() {
  if (process.platform !== 'win32') return null;
  const c = readPwaCache();
  if (c) return c.found ? c : null;
  // 控えが無い(初めて・期限切れ)ときだけ、その場で探す
  let out = '';
  try {
    out = execFileSync('powershell', pwaScanArgs(), { encoding: 'utf8', timeout: 15000, windowsHide: true });
  } catch {
    out = '';
  }
  const r = savePwaScan(out);
  return r.found ? r : null;
}

// 裏で探して控えておく(本体が起動したあと・半日ごとに呼ぶ)。本体の処理を止めないよう、待たずに動かす
let pwaWarming = false;
function warmPwaCache({ force = false } = {}) {
  if (process.platform !== 'win32' || pwaWarming) return;
  const c = readPwaCache();
  // (見つかっている控えは、半日たったら探し直す。インストールし直してショートカットが変わった場合に備える)
  if (!force && c && Date.now() - c.at < 12 * 60 * 60 * 1000) return;
  pwaWarming = true;
  require('child_process').execFile('powershell', pwaScanArgs(), { encoding: 'utf8', timeout: 60000, windowsHide: true }, (err, out) => {
    pwaWarming = false;
    if (!err || out) savePwaScan(out);
  });
}

// 戻り値は使った方法(テスト・ログ用):
//   'skipped' | 'already-open' | 'opening' | 'logged' | 'chrome-pwa' | 'chrome-app' | 'default'
//
// 窓を開く入口は複数ある(本体の起動時・アイコンの押し直し・二つ目の起動口・ポートが使用中だったとき)。
// 入口ごとに「すでに開いていないか」を確かめていたが、確かめ漏れのある入口から二つ目の窓が開いていた。
// そこで、どの入口から来ても最後に必ずここで確かめる:
//   1. すでに画面が開いていれば(Windows の窓の一覧)、開かずにその窓を前面に出す → 'already-open'
//   2. ほかの処理がいま窓を開いている最中なら、開かない → 'opening'
// opts.checked: 呼び出し側が直前に「窓は無い」と確かめた(1 を省く)。opts.who: 記録に残す入口の名前
function openBrowser(url, opts = {}) {
  if (process.env.NO_BROWSER) return 'skipped';
  const fw = require('./find-window');
  const who = opts.who || 'open';
  if (!opts.checked) {
    const n = fw.findAppWindows({ focus: true });
    if (n > 0) {
      fw.windowLog(who, `開かない: すでに画面が ${n} 個開いている(前面に出した)`);
      return 'already-open';
    }
  }
  if (!fw.claimWindowOpening()) {
    fw.windowLog(who, '開かない: ほかの起動口がいま窓を開いている最中');
    return 'opening';
  }
  if (process.env.MAILAPP_OPEN_LOG) {
    // テスト用: 実際には開かず、開こうとした回数を記録する
    fs.appendFileSync(process.env.MAILAPP_OPEN_LOG, `${url}\n`);
    fw.windowLog(who, '開いた(テスト用の記録のみ)');
    return 'logged';
  }
  fw.windowLog(who, '開いた');
  const chrome = findChrome();
  if (chrome) {
    const pwa = findInstalledPwa();
    if (pwa) {
      exec(`"${pwa.target}" ${pwa.args}`, () => {});
      return 'chrome-pwa';
    }
    exec(`"${chrome}" --app=${url}`, () => {});
    return 'chrome-app';
  }
  const cmd =
    process.platform === 'win32'
      ? `start "" "${url}"`
      : process.platform === 'darwin'
        ? `open "${url}"`
        : `xdg-open "${url}"`;
  exec(cmd, () => {});
  return 'default';
}

module.exports = { findChrome, findInstalledPwa, warmPwaCache, openBrowser };
