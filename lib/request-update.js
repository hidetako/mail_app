// すでに動いているアプリに「いま更新して立ち上げ直して」と頼み、終わるまで待つ。
//
// アイコンを押し直す(窓を閉じてまた開く)操作では、裏で動き続けている監視役
// (scripts/start.js)がそのまま残るため、起動時の更新確認が走らない。
// そのため「立ち上げ直したのに版が変わらない」ように見えてしまう。
// ここでは監視役が 5 秒ごとに見ている mailapp-update-request を置き、
// 監視役の更新結果(mailapp-update.json の startup)と本体の版を見て待つ。
//
// 戻り値: 'updated'     新しい版に更新して本体が立ち上がった
//         'uptodate'    最新版だった
//         'failed'      更新できなかった(理由は mailapp-update.json / 同期の状況)
//         'unsupported' 監視役がいない・古い監視役(依頼を受け取れない)
//         'disabled'    NO_UPDATE、または git 管理外でインストーラーでも入れ直せない
const fs = require('fs');
const http = require('http');
const path = require('path');

const root = path.join(__dirname, '..');
const requestPath = path.join(root, 'mailapp-update-request');
const statusPath = path.join(root, 'mailapp-update.json');
const pidPath = path.join(root, 'mailapp-supervisor.pid');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readStatus() {
  try {
    return JSON.parse(fs.readFileSync(statusPath, 'utf8'));
  } catch {
    return {};
  }
}

// 動いている本体の版(応答が無ければ null)
function serverVersion(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/version', timeout: 2000 }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body).version || '');
        } catch {
          resolve('');
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

async function updateRunningApp({ port = 3000, log = () => {}, acceptMs = 15 * 1000, totalMs = 5 * 60 * 1000 } = {}) {
  if (process.env.NO_UPDATE) return 'disabled';
  // .git が無くても、インストーラーで入れた PC なら監視役がインストーラーで入れ直せる
  if (!fs.existsSync(path.join(root, '.git')) && !require('./installer-update').supported(root)) return 'disabled';
  if (!fs.existsSync(pidPath)) return 'unsupported';
  const t0 = Date.now();
  try {
    fs.writeFileSync(requestPath, String(t0));
  } catch {
    return 'unsupported';
  }
  log('更新を確認しています…');
  // 監視役が依頼を受け取る(ファイルを消す)まで待つ。受け取らなければ古い監視役
  while (fs.existsSync(requestPath)) {
    if (Date.now() - t0 > acceptMs) {
      try {
        fs.rmSync(requestPath, { force: true });
      } catch {}
      return 'unsupported';
    }
    await sleep(500);
  }
  // 更新確認の結果が書かれるまで待つ(取り込みと部品の更新で数分かかることがある)
  // (manual が付いたものが最終結果。git で更新できずインストーラーに切り替える途中の記録は読み飛ばす)
  let st = readStatus();
  while (!(st.startup && st.startup.manual && st.startup.at >= t0)) {
    if (Date.now() - t0 > totalMs) return 'failed';
    await sleep(500);
    st = readStatus();
  }
  if (st.startup.result === 'uptodate') return 'uptodate';
  if (st.startup.result !== 'updated' && st.startup.result !== 'installing') return 'failed';
  // 新しい版で本体が立ち上がるまで待つ
  const want = st.startup.version;
  if (st.startup.result === 'installing') {
    // インストーラーでの入れ直し。インストーラーは同梱の Node で動く処理(これ自身も)を止めてから
    // 入れ直し、終わるとアプリを起動し直す
    log(`インストーラーで v${st.startup.from || '?'} → v${want} に入れ直しています(数分かかります)…`);
    totalMs = Math.max(totalMs, 10 * 60 * 1000);
  } else log(`v${st.startup.from || '?'} → v${want} に更新しました。立ち上げ直しています…`);
  while (Date.now() - t0 < totalMs) {
    const v = await serverVersion(port);
    if (v && v === want) return 'updated';
    await sleep(1000);
  }
  return 'updated';
}

// 開いている画面(メインの窓)の数を本体に聞く。focus: true なら、開いている画面に前面へ出るよう頼む。
// 戻り値: { windows, settled }(応答が無ければ null)。settled が false のあいだは、本体が立ち上がった直後で
// 開いている画面がまだ合図を送り直していない(= 0 でも「無い」とは言い切れない)
function presence(port, focus) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: focus ? '/api/presence/focus' : '/api/presence', method: focus ? 'POST' : 'GET', timeout: 2000 },
      (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => {
          try {
            const j = JSON.parse(body);
            resolve({ windows: Number(j.windows) || 0, settled: j.settled !== false }); // 古い本体は settled を返さない(従来どおり)
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

// すでにメインの画面が開いているか(アイコンの押し直しで窓が二重に開くのを防ぐ)。
// Windows では、まず Windows 自身に窓の一覧を聞く(lib/find-window.js)。最小化された窓・裏に回った窓は
// ブラウザが中の処理を間引くため、画面からの合図は途切れることがあり、合図だけでは「無い」と見誤る。
// 見つかれば(focus が true なら)前面に出す。
// Windows 以外では画面からの合図で判断する。本体が立ち上がった直後なら、合図が一巡するまで待つ(最長 40 秒)。
// 更新を頼む「前」に呼ぶこと: 更新で本体が立ち上げ直されると、しばらく画面の数が分からなくなる
async function hasOpenWindow(port = 3000, opts = {}) {
  return (await checkWindows(port, opts)).open;
}
// 戻り値: { open: 開いているか, viaOs: Windows の窓の一覧で確かめたか }
async function checkWindows(port = 3000, { focus = true } = {}) {
  const fw = require('./find-window');
  let n = fw.findAppWindows({ focus });
  if (n !== null) {
    // 窓を開く指示を出した直後は、まだ一覧に出てこない。現れるのを少し待つ(アイコンの連打で二つ開かないように)
    for (let i = 0; n === 0 && fw.windowOpeningRecently() && i < 15; i++) {
      await sleep(1000);
      n = fw.findAppWindows({ focus });
    }
    return { open: n > 0, viaOs: true };
  }
  const t0 = Date.now();
  for (;;) {
    const p = await presence(port, false);
    if (!p) return { open: false, viaOs: false };
    if (p.windows > 0) return { open: true, viaOs: false };
    if (p.settled || Date.now() - t0 > 40 * 1000) return { open: false, viaOs: false };
    await sleep(1000);
  }
}

// ---- アイコンを押したとき(本体はすでに動いている) ----
// 以前は、監視役に更新を頼んで結果を待ってから画面を開いていた(5 秒ごとの見回り待ち + 更新の確認で数秒〜十数秒)。
// そのあいだ何も出ないので、もう一度アイコンを押す → 処理が重なってさらに遅くなる、という悪循環になっていた。
// いまは、先に画面を開く(すでに開いていれば前面に出す)。更新は裏で頼むだけにし、待たない。
// 新しい版が入れば本体が立ち上げ直され、開いた画面は自分で読み込み直す
const CLICK_STAMP = path.join(root, 'mailapp-click.stamp');
// アイコンを押したことの控え(MailApp-App.vbs が作る)を消す。画面を開き終えたので、次に押されたときは待たせない
function clearClickStamp() {
  try {
    fs.rmSync(CLICK_STAMP, { force: true });
  } catch {}
}
// 更新を裏で頼む(待たない)。新しい版があると分かっているか、しばらく確かめていないときだけ
const UPDATE_RECHECK_MS = 2 * 60 * 60 * 1000;
function requestUpdateLater() {
  if (process.env.NO_UPDATE || !fs.existsSync(pidPath)) return false;
  if (!fs.existsSync(path.join(root, '.git')) && !require('./installer-update').supported(root)) return false;
  const st = readStatus();
  if (!(st.available === true || !st.checkedAt || Date.now() - st.checkedAt > UPDATE_RECHECK_MS)) return false;
  try {
    if (!fs.existsSync(requestPath)) fs.writeFileSync(requestPath, String(Date.now()));
    return true;
  } catch {
    return false;
  }
}
// 画面を開く(開いていれば前面に出す)。戻り値: 'focused' | openBrowser の戻り値
async function openOrFocusWindow({ port = 3000, url, who = 'icon', log = () => {} } = {}) {
  const { openBrowser } = require('./open-browser');
  try {
    const w = await checkWindows(port); // 開いていれば前面に出す(最小化も戻す)
    if (w.open) {
      await windowAlreadyOpen(port); // 開いている画面に「アイコンが押されました」と出してもらう
      log('すでに画面が開いています(その画面を使ってください。新しい窓は開きません)');
      if (requestUpdateLater()) log('更新の確認を裏で頼みました');
      return 'focused';
    }
    // (いま Windows の窓の一覧で確かめたばかりなら、開く側で数え直さない)
    const how = openBrowser(url || `http://localhost:${port}`, { who, checked: w.viaOs });
    if (requestUpdateLater()) log('更新の確認を裏で頼みました(新しい版があれば、開いた画面は自動で読み込み直します)');
    return how;
  } finally {
    clearClickStamp();
  }
}

// 開いている画面に、前面へ出るよう頼む(開いていれば true)
async function windowAlreadyOpen(port = 3000) {
  const p = await presence(port, true);
  return Boolean(p && p.windows > 0);
}

module.exports = { updateRunningApp, windowAlreadyOpen, hasOpenWindow, checkWindows, openOrFocusWindow, requestUpdateLater, clearClickStamp, CLICK_STAMP };
