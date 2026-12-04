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

const SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type @'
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
'@
Write-Output ("windows=" + [MailAppWin]::Find($env:MAILAPP_WINDOW_TITLE, $env:MAILAPP_WINDOW_FOCUS -eq '1'))
`;

// 開いている画面の数を返す。調べられないとき(Windows 以外・失敗)は null
function findAppWindows({ focus = false, title = APP_TITLE } = {}) {
  if (process.env.MAILAPP_FAKE_OS_WINDOWS !== undefined) return Number(process.env.MAILAPP_FAKE_OS_WINDOWS); // テスト用
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')],
      {
        encoding: 'utf8',
        timeout: 20000,
        windowsHide: true,
        env: { ...process.env, MAILAPP_WINDOW_TITLE: title, MAILAPP_WINDOW_FOCUS: focus ? '1' : '0' },
      }
    );
    const m = out.match(/windows=(\d+)/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

// 窓を開く指示を出した時刻の控え。窓が現れるまでの数秒のあいだにもう一度アイコンを押されても、
// 二つ目を開かないようにするため(窓の一覧にはまだ出てこない)
const OPENING_STAMP = path.join(os.tmpdir(), 'mailapp-window-opening.json');
function markWindowOpening() {
  try {
    fs.writeFileSync(OPENING_STAMP, JSON.stringify({ at: Date.now() }));
  } catch {}
}
function windowOpeningRecently(ms = 15000) {
  try {
    return Date.now() - (JSON.parse(fs.readFileSync(OPENING_STAMP, 'utf8')).at || 0) < ms;
  } catch {
    return false;
  }
}

module.exports = { findAppWindows, markWindowOpening, windowOpeningRecently, APP_TITLE };
