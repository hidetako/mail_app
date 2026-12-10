// アプリの画面(メインの窓)が開いているかを、Windows に直接聞く。開いていれば前面に出す(最小化も戻す)。
//
// これまでは、画面が 20 秒ごとに本体へ送る合図だけで「開いているか」を判断していた。
// しかしブラウザは、最小化された窓・裏に回った窓の中の処理を間引いたり止めたりする。
// すると合図が途切れ、窓は開いているのに「無い」と判断して、アイコンを押すたびに新しい窓が開いた
// (窓が見えないからこそアイコンを押すので、まさにその場面で二重に開いていた)。
// Windows が持っている窓の一覧は、窓の中の処理が止まっていても正しい。
//
// 見分け方: Chrome / Edge / Firefox の、見える状態の窓で、題名が「シンプル同期メール」のもの。
// (別窓で開いたメールは「件名 - シンプル同期メール」、作成画面は「メッセージ作成 - シンプル同期メール」なので当たらない。
//  ふつうのブラウザのタブで開いている場合は「シンプル同期メール - Google Chrome」のようになるので、それも数える)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const APP_TITLE = 'シンプル同期メール';

// 窓を探す部品(C#)。PowerShell の Add-Type は、呼ぶたびに C# をコンパイルし直す(1〜3 秒。遅い PC ではそれ以上)。
// アイコンを押すたびにこれが 2 回走り、画面が出るまで待たされていた。一度コンパイルした結果を一時フォルダに残し、
// 次からはそれを読み込むだけにする(読み込みはバイト列から行う。読めなければ従来どおりその場でコンパイルする)
const CS_SOURCE = `
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class MailAppWin {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  public static int Find(string title, bool focus) {
    var found = new List<IntPtr>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var c = new StringBuilder(256);
      GetClassName(h, c, 256);
      var cls = c.ToString();
      if (cls != "Chrome_WidgetWin_1" && cls != "MozillaWindowClass") return true;
      var t = new StringBuilder(512);
      GetWindowText(h, t, 512);
      var s = t.ToString();
      if (s == title || s.StartsWith(title + " - ") || s.StartsWith(title + " \\u2014 ")) found.Add(h);
      return true;
    }, IntPtr.Zero);
    if (focus && found.Count > 0) {
      var h = found[0]; // 手前にある窓から順に列挙される
      if (IsIconic(h)) ShowWindow(h, 9); // 最小化されていたら元に戻す
      if (!SetForegroundWindow(h)) {
        // ほかのアプリが前面にあると断られることがある。Alt キーを一瞬押したことにすると通る
        keybd_event(0x12, 0, 0, UIntPtr.Zero);
        keybd_event(0x12, 0, 2, UIntPtr.Zero);
        SetForegroundWindow(h);
      }
    }
    return found.Count;
  }
}
`;
const CS_HASH = require('crypto').createHash('md5').update(CS_SOURCE).digest('hex').slice(0, 12);

const SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$src = @'
${CS_SOURCE}
'@
$dll = Join-Path ([IO.Path]::GetTempPath()) ('mailapp-findwin-' + $env:MAILAPP_FINDWIN_HASH + '.dll')
$loaded = $false
if (Test-Path -LiteralPath $dll) {
  try { [void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($dll)); $loaded = $true } catch {}
}
if (-not $loaded) {
  try {
    $tmp = $dll + '.' + $PID + '.tmp'
    Add-Type -TypeDefinition $src -OutputAssembly $tmp -OutputType Library
    [void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes($tmp))
    $loaded = $true
    try { Move-Item -LiteralPath $tmp -Destination $dll -Force } catch { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  } catch {}
}
if (-not $loaded) { Add-Type -TypeDefinition $src }
Write-Output ("windows=" + [MailAppWin]::Find($env:MAILAPP_WINDOW_TITLE, $env:MAILAPP_WINDOW_FOCUS -eq '1'))
`;

// 開いている画面の数を返す。調べられないとき(Windows 以外・失敗)は null
function findAppWindows({ focus = false, title = APP_TITLE } = {}) {
  if (process.env.MAILAPP_FAKE_OS_WINDOWS !== undefined) {
    // テスト用: 答えを与える。'log' なら「開こうとした回数の記録(MAILAPP_OPEN_LOG)の行数 = 開いている窓の数」と見なす
    if (process.env.MAILAPP_FAKE_OS_WINDOWS === 'log') {
      try {
        return fs.readFileSync(process.env.MAILAPP_OPEN_LOG, 'utf8').split('\n').filter(Boolean).length;
      } catch {
        return 0;
      }
    }
    return Number(process.env.MAILAPP_FAKE_OS_WINDOWS);
  }
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')],
      {
        encoding: 'utf8',
        timeout: 20000,
        windowsHide: true,
        env: { ...process.env, MAILAPP_WINDOW_TITLE: title, MAILAPP_WINDOW_FOCUS: focus ? '1' : '0', MAILAPP_FINDWIN_HASH: CS_HASH },
      }
    );
    const m = out.match(/windows=(\d+)/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

// 窓を開く指示を出した時刻の控え。窓が現れるまでの数秒のあいだにもう一度アイコンを押されても、
// 二つ目を開かないようにするため(窓の一覧にはまだ出てこない)。
// 起動口が同時に二つ走ったとき(アイコンの連打・起動の途中での押し直し)にも、開くのは先に控えを取った一つだけにする
const OPENING_MS = process.env.MAILAPP_OPENING_MS !== undefined ? Number(process.env.MAILAPP_OPENING_MS) : 15000;
const OPENING_STAMP = path.join(os.tmpdir(), `mailapp-window-opening-${Number(process.env.PORT) || 3000}.json`);
function markWindowOpening() {
  try {
    fs.writeFileSync(OPENING_STAMP, JSON.stringify({ at: Date.now(), pid: process.pid }));
  } catch {}
}
function windowOpeningRecently(ms = OPENING_MS) {
  try {
    return Date.now() - (JSON.parse(fs.readFileSync(OPENING_STAMP, 'utf8')).at || 0) < ms;
  } catch {
    // 中身が読めない(作った直後で、まだ書き込まれていない)なら、開いている最中と見なす
    try {
      return Date.now() - fs.statSync(OPENING_STAMP).mtimeMs < Math.min(ms, 10 * 1000);
    } catch {
      return false;
    }
  }
}
// 「これから窓を開く」という控えを取る。取れたら true。ほかの処理が少し前(ms 以内)に取っていれば false
// (= その処理が窓を開いている最中なので、こちらは開かない)。控えは「無ければ作る」で取るので、同時でも一つしか取れない
// 開いた窓が実際に表示された(画面が読み込まれて本体に合図を送ってきた)ので、「開いている最中」の控えを外す。
// 外さないと、窓を閉じてすぐ(15 秒以内に)アイコンを押したとき、控えの期限が切れるまで待たされていた
function clearWindowOpening() {
  try {
    fs.rmSync(OPENING_STAMP, { force: true });
  } catch {}
}
function claimWindowOpening(ms = OPENING_MS) {
  if (!(ms > 0)) return true;
  return require('./lock-file').claimLock(OPENING_STAMP, ms);
}

// 窓を開いた・開かなかった判断の記録(mailapp-window.log)。二重に開く不具合が起きたとき、
// どの入口が・なぜ開いたのかを後から確かめられるようにする(設定画面の「同期の状況」に末尾が出る)
const WINDOW_LOG = path.join(__dirname, '..', 'mailapp-window.log');
function windowLog(who, message) {
  try {
    const line = `${new Date().toISOString()} [${who || '?'} pid=${process.pid}] ${message}\n`;
    let size = 0;
    try {
      size = fs.statSync(WINDOW_LOG).size;
    } catch {}
    if (size > 64 * 1024) {
      const keep = fs.readFileSync(WINDOW_LOG, 'utf8').split('\n').filter(Boolean).slice(-150);
      fs.writeFileSync(WINDOW_LOG, keep.join('\n') + '\n');
    }
    fs.appendFileSync(WINDOW_LOG, line);
  } catch {}
}
function readWindowLog(lines = 12) {
  try {
    return fs.readFileSync(WINDOW_LOG, 'utf8').split('\n').filter(Boolean).slice(-lines);
  } catch {
    return [];
  }
}

module.exports = { findAppWindows, markWindowOpening, windowOpeningRecently, claimWindowOpening, clearWindowOpening, windowLog, readWindowLog, APP_TITLE };
