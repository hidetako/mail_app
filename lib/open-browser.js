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

// 戻り値は使った方法(テスト・ログ用): 'skipped' | 'chrome-app' | 'default'
function openBrowser(url) {
  if (process.env.NO_BROWSER) return 'skipped';
  const chrome = findChrome();
  if (chrome) {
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

module.exports = { findChrome, openBrowser };
