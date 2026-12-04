// 通常の更新(git pull)ができない PC のための、もう 1 つの更新の道。
//
// インストーラーの古い版で入れた PC には自動更新の部品(.git)が入っておらず、
// 利用者がインストーラーをダウンロードして入れ直すしかなかった(PC に詳しくない人には難しい)。
// ここでは、アプリ自身が GitHub のリリースから最新のインストーラーを取ってきて、
// 中身を確かめ(SHA-256)、画面を出さずに入れ直す。入れ直しのあとはインストーラーがアプリを起動し直す。
//
// どのインストーラーを取るか:
//   メイン … Releases の「最新版」に付いている MailApp-Setup.exe
//   職員用 … Releases の staff-installer に付いている MailApp-Staff-Setup.exe
//             (org-presets.json があれば職員用と見なす)
// それぞれ同じ場所に .json(版・大きさ・SHA-256)があり、先にそれを見て新しい版かどうかを判断する。
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const REPO = 'hidetako/mail_app';

// インストーラーで入れた PC か(同梱の Node.js があるか)。git で入れた PC は対象外
// (入れる場所や部品の構成が違うため、インストーラーで上書きしない)
function supported(root) {
  if (process.env.MAILAPP_INSTALLER_EXEC) return true; // テスト用: インストーラーの代わりに動かすコマンド
  return process.platform === 'win32' && fs.existsSync(path.join(root, 'tools', 'node', 'node.exe'));
}

function channel(root) {
  const staff = fs.existsSync(path.join(root, 'org-presets.json'));
  const base = staff
    ? `https://github.com/${REPO}/releases/download/staff-installer/MailApp-Staff-Setup`
    : `https://github.com/${REPO}/releases/latest/download/MailApp-Setup`;
  return {
    name: staff ? 'staff' : 'main',
    manifestUrl: process.env.MAILAPP_INSTALLER_MANIFEST_URL || `${base}.json`,
    installerUrl: process.env.MAILAPP_INSTALLER_URL || `${base}.exe`,
  };
}

// 版の比較(a が b より新しければ正)。数字の並びとして比べる
function compareVersions(a, b) {
  const pa = String(a || '').split(/[.\-+]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').split(/[.\-+]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

const isHttp = (u) => /^https?:\/\//i.test(u);

async function readManifest(url) {
  let text;
  if (isHttp(url)) {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30 * 1000), headers: { 'User-Agent': 'simple-sync-mail' } });
    if (!res.ok) throw new Error(`インストーラーの情報を取れませんでした(HTTP ${res.status})`);
    text = await res.text();
  } else {
    text = fs.readFileSync(url, 'utf8'); // テスト用: 手元のファイル
  }
  const m = JSON.parse(text.replace(/^﻿/, ''));
  if (!m || !/^\d+\.\d+\.\d+/.test(String(m.version || '')) || !/^[0-9a-f]{64}$/i.test(String(m.sha256 || ''))) {
    throw new Error('インストーラーの情報の形式が正しくありません');
  }
  return { version: String(m.version), sha256: String(m.sha256).toLowerCase(), size: Number(m.size) || 0 };
}

// 新しい版のインストーラーがあるか。
// 戻り値: { supported, available, version, manifest, channel, error }
async function check(root, currentVersion) {
  if (!supported(root)) return { supported: false, available: false };
  const ch = channel(root);
  try {
    const manifest = await readManifest(ch.manifestUrl);
    return {
      supported: true,
      available: compareVersions(manifest.version, currentVersion) > 0,
      version: manifest.version,
      manifest,
      channel: ch,
    };
  } catch (err) {
    return { supported: true, available: null, channel: ch, error: String(err.message || err) };
  }
}

// インストーラーを一時フォルダへ取ってきて、大きさと SHA-256 を確かめる。合わなければ消して失敗にする
async function download(ch, manifest, { log = () => {} } = {}) {
  const dir = path.join(os.tmpdir(), 'mailapp-update');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `MailApp-Setup-${manifest.version}.exe`);
  const hash = crypto.createHash('sha256');
  let size = 0;
  if (isHttp(ch.installerUrl)) {
    const res = await fetch(ch.installerUrl, { redirect: 'follow', signal: AbortSignal.timeout(20 * 60 * 1000), headers: { 'User-Agent': 'simple-sync-mail' } });
    if (!res.ok || !res.body) throw new Error(`インストーラーを取れませんでした(HTTP ${res.status})`);
    const out = fs.createWriteStream(dest);
    try {
      for await (const chunk of res.body) {
        hash.update(chunk);
        size += chunk.length;
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      }
    } finally {
      await new Promise((r) => out.end(r));
    }
  } else {
    const buf = fs.readFileSync(ch.installerUrl); // テスト用: 手元のファイル
    hash.update(buf);
    size = buf.length;
    fs.writeFileSync(dest, buf);
  }
  const sha = hash.digest('hex');
  if (sha !== manifest.sha256 || (manifest.size && size !== manifest.size)) {
    fs.rmSync(dest, { force: true });
    throw new Error('取ってきたインストーラーの中身が、公開されている情報と一致しません(入れ替えの途中かもしれません。しばらくして再度お試しください)');
  }
  log(`インストーラーを取得しました: v${manifest.version} (${Math.round(size / 1024 / 1024)} MB)`);
  return dest;
}

// インストーラーを画面なしで動かす。インストーラーは動いているアプリ(この処理自身も)を止めてから
// 入れ直し、終わったら relaunchArgs を付けてアプリを起動し直す(quiet = 画面は開かない)。
// 設定・メール・前回選んだ「デスクトップのアイコン」「自動起動」はそのまま
function launch(exe, root, { relaunchArgs = 'quiet' } = {}) {
  const logPath = path.join(os.tmpdir(), 'mailapp-update', 'installer.log');
  const args = ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', `/DIR=${root}`, `/LOG=${logPath}`, '/RELAUNCH=1', `/RELAUNCHARGS=${relaunchArgs}`];
  let cmd = exe;
  let cmdArgs = args;
  if (process.env.MAILAPP_INSTALLER_EXEC) {
    // テスト用: ["node", "偽インストーラー.js"] のような JSON。実物と同じ引数を後ろに付けて動かす
    const custom = JSON.parse(process.env.MAILAPP_INSTALLER_EXEC);
    cmd = custom[0];
    cmdArgs = [...custom.slice(1), exe, ...args];
  }
  const child = spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.tmpdir() });
  child.unref();
  return { pid: child.pid, logPath };
}

module.exports = { supported, channel, compareVersions, readManifest, check, download, launch };
