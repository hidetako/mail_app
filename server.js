// シンプル同期メール - サーバー
//
// メールの実体と状態(既読/削除/送信済み)はすべて IMAP/SMTP サーバー側に
// 保存されるため、複数の PC から同じアカウントを設定するだけで同期されます。
// Thunderbird のプロファイル(prefs.js / abook.sqlite)からアカウントと
// アドレス帳をインポートできます。

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { once } = require('events');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const iconv = require('iconv-lite'); // 本文の文字コード変換(mailparser 同梱)
const libmime = require('libmime'); // 添付ファイル名の MIME デコード(同上)
const nodemailer = require('nodemailer');
const initSqlJs = require('sql.js');
const Anthropic = require('@anthropic-ai/sdk');
const MailComposer = require('nodemailer/lib/mail-composer');
const { Pop3Client } = require('./lib/pop3');
const { buildZip } = require('./lib/zip');
const { writeFileSafe, readJsonSafe } = require('./lib/safe-file');
const { requestGuard } = require('./lib/request-guard');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || __dirname; // テスト時に差し替え可能
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const CONTACTS_PATH = path.join(DATA_DIR, 'contacts.json');

// ---- 動作ログをファイルにも残す ----
// 「あのとき同期に失敗した理由」などを後から調べられるように、
// 画面(コンソール)への出力を日付ごとのファイルにも書き足す。
// 古いログは起動時に自動で削除する
const LOG_DIR = path.join(DATA_DIR, 'logs');
const LOG_KEEP_DAYS = 14;

function appendLogLine(line) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    fs.appendFileSync(path.join(LOG_DIR, `mailapp-${day}.log`), line + '\n');
  } catch {}
}

for (const level of ['log', 'error']) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    orig(...args);
    const text = args
      .map((a) => (a instanceof Error ? a.stack : typeof a === 'object' ? JSON.stringify(a) : String(a)))
      .join(' ');
    appendLogLine(`${new Date().toLocaleString('ja-JP')} ${level === 'error' ? '[エラー] ' : ''}${text}`);
  };
}

try {
  for (const f of fs.readdirSync(LOG_DIR)) {
    const m = f.match(/^mailapp-(\d{4}-\d{2}-\d{2})\.log$/);
    if (m && Date.now() - new Date(m[1]).getTime() > LOG_KEEP_DAYS * 86400000) {
      fs.rmSync(path.join(LOG_DIR, f), { force: true });
    }
  }
} catch {}

// 書き終える前に止まったときに残る、書きかけのファイルを片付ける
try {
  for (const f of fs.readdirSync(DATA_DIR)) {
    const p = path.join(DATA_DIR, f);
    if (/\.json\.tmp-\d+$/.test(f) && Date.now() - fs.statSync(p).mtimeMs > 60 * 1000) fs.rmSync(p, { force: true });
  }
} catch {}

const app = express();
app.use(requestGuard({ pin: Boolean(process.env.LAN_PIN), allowedHosts: process.env.ALLOWED_HOSTS }));
app.use(express.json({ limit: '30mb' }));

// 画面(ブラウザ)から最後に使われた時刻。監視役(scripts/start.js)が「画面を閉じて放置している
// 間なら深夜を待たずに更新してよい」と判断するのに使う。起動時点を最後の操作として扱う
let lastUiRequestAt = Date.now();
app.use((req, res, next) => {
  // /api/idle は監視役の問い合わせ、/api/config は更新待ちの版確認にも使うので操作に数えない
  if (req.path.startsWith('/api/') && req.path !== '/api/idle' && req.path !== '/api/config' && req.path !== '/api/version' && !req.path.startsWith('/api/presence')) lastUiRequestAt = Date.now();
  next();
});
// ---- 時間のかかった処理の記録 ----
// 「動きが重い」とき、どの操作に何秒かかったのか・本体が固まっていたのかを後から確かめられるようにする
// (設定画面の「同期の状況」に直近の分が出る)。記録するのは操作の種類とかかった時間だけで、メールの中身は含まない
const slowLog = [];
function noteSlow(kind, what, ms) {
  slowLog.push({ at: Date.now(), kind, what: String(what).slice(0, kind === 'sync' ? 300 : 200), ms: Math.round(ms) });
  if (slowLog.length > 40) slowLog.splice(0, slowLog.length - 40);
}
const SLOW_REQUEST_MS = Number(process.env.SLOW_REQUEST_MS) || 2000;
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();
  const t0 = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - t0;
    if (ms < SLOW_REQUEST_MS) return;
    // どのアカウントの一覧・本文だったか(名前と種類だけ)
    let which = '';
    try {
      const a = req.query.account && loadConfig().accounts.find((x) => x.id === req.query.account);
      if (a) which = ` (${a.name || a.email || ''} ${isPop3(a) ? 'POP3' : 'IMAP'}${req.query.mailbox ? ` ${req.query.mailbox}` : ''})`;
    } catch {}
    // (処理の内訳があれば添える。例: 一覧なら「接続 / フォルダを開く / 一覧の取得」それぞれの時間)
    const detail = res.locals.slowDetail ? ` — ${res.locals.slowDetail}` : '';
    noteSlow('request', `${req.method} ${req.path.replace(/\/[0-9a-f-]{16,}|\/\d+(?=\/|$)/gi, '/…')}${which}${detail}`, ms);
  });
  next();
});
// 本体が固まっていた時間(ほかの依頼に応えられなかった時間)。1 秒ごとの目盛りが遅れた分を見る。
// PC のスリープ明けは大きく遅れるので、1 分を超えるものは数えない
let slowTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const lag = now - slowTick - 1000;
  slowTick = now;
  if (lag >= 700 && lag < 60 * 1000) noteSlow('stall', syncStatus.pullRunning ? `同期中(${syncStatus.pullStage || '?'})` : '', lag);
}, 1000).unref();

// IMAP の未読の数は、数えるたびにメールサーバーと何往復もし、そのあいだ同じ回線を使うほかの操作
// (メールを開く・一覧)を待たせる。画面は操作のたびに数を聞きに来るので、
//   - 少し前(UNREAD_TTL_MS 以内)に数えたばかりなら、その数を返す
//   - 同じアカウントを同時に何度も数えない(数えている最中のものに相乗りする)
//   - この PC での操作(開く・既読・削除・移動など)で数が変わるときは、覚えた数を捨てて数え直す
const UNREAD_TTL_MS = process.env.UNREAD_TTL_MS !== undefined ? Number(process.env.UNREAD_TTL_MS) : 20 * 1000;
const unreadCache = new Map(); // accountId → { at, value }
const unreadInflight = new Map(); // accountId → 数えている最中の処理
const unreadLast = new Map(); // accountId → 最後に数え終えた数(数えるのに時間がかかるとき、代わりに返す)
const UNREAD_WAIT_MS = Number(process.env.UNREAD_WAIT_MS) || 2500;
const unreadDirtyAt = new Map(); // accountId → この PC の操作で数が変わった時刻
let unreadDirtyAll = 0;
function unreadChanged(accountId) {
  if (accountId) {
    unreadCache.delete(accountId);
    unreadDirtyAt.set(accountId, Date.now());
  } else {
    unreadCache.clear();
    unreadDirtyAll = Date.now();
  }
}
const unreadDirtySince = (accountId) => Math.max(unreadDirtyAt.get(accountId) || 0, unreadDirtyAll);
app.use((req, res, next) => {
  if (req.method !== 'GET' && /^\/api\/(messages|mailboxes|send|drafts|accounts|sync)/.test(req.path)) {
    unreadChanged();
    res.on('finish', () => unreadChanged());
  }
  next();
});

// ---- IMAP の一覧の覚え ----
// Gmail などの一覧は、出すたびにメールサーバーへ問い合わせる(数秒かかることがある)。同じ一覧を少しのあいだに
// 何度も出す(フォルダを行き来する・画面に戻る・操作のあとに読み直す)たびに待たされていた。
//   - 少し前(IMAP_LIST_FRESH_MS 以内)に取ったばかりなら、それを返す
//   - それより古ければ、覚えている一覧をすぐ返し、裏で取り直す(refreshing: true。画面が少しして読み直す)
//   - 「受信」ボタン(refresh=1)は、従来どおりメールサーバーに問い合わせて待つ
//   - この PC での操作(削除・移動・既読・送信など)のあとは、覚えた一覧を捨てて問い合わせ直す
const IMAP_LIST_CACHE = process.env.IMAP_LIST_CACHE !== '0';
const IMAP_LIST_FRESH_MS = Number(process.env.IMAP_LIST_FRESH_MS) || 20 * 1000;
const imapListCache = new Map(); // key → { at, value }
const imapListInflight = new Map(); // key → 取り直している最中の処理
function imapListDrop(accountId) {
  for (const k of [...imapListCache.keys()]) if (!accountId || k.startsWith(`${accountId}|`)) imapListCache.delete(k);
}
// メールを開いて既読にしたときは、覚えた一覧の印も既読にする(一覧に戻ったとき未読に戻って見えないように)
function imapListMarkSeen(accountId, mailbox, uid) {
  for (const [k, hit] of imapListCache) {
    if (!k.startsWith(`${accountId}|${mailbox}|`)) continue;
    for (const m of hit.value?.messages || []) if (String(m.uid) === String(uid)) m.seen = true;
  }
}
// fetch: 実際にメールサーバーへ問い合わせる処理。戻り値: { value, refreshing }
async function cachedImapList(key, fetch, { force = false } = {}) {
  const run = () => {
    if (imapListInflight.has(key)) return imapListInflight.get(key);
    const p = fetch()
      .then((value) => {
        imapListCache.set(key, { at: Date.now(), value });
        if (imapListCache.size > 300) imapListCache.delete(imapListCache.keys().next().value);
        return value;
      })
      .finally(() => imapListInflight.delete(key));
    imapListInflight.set(key, p);
    return p;
  };
  const hit = IMAP_LIST_CACHE && !force ? imapListCache.get(key) : null;
  if (hit) {
    if (Date.now() - hit.at < IMAP_LIST_FRESH_MS) return { value: hit.value, refreshing: imapListInflight.has(key) };
    run().catch(() => {}); // 裏で取り直す(画面は少しして読み直す)
    return { value: hit.value, refreshing: true };
  }
  return { value: await run(), refreshing: false };
}
app.use((req, res, next) => {
  if (req.method !== 'GET' && /^\/api\/(messages|mailboxes|send|drafts|accounts|outbox)/.test(req.path)) {
    imapListDrop();
    res.on('finish', () => imapListDrop());
  }
  next();
});

app.get('/api/idle', (req, res) => res.json({ idleMs: Date.now() - lastUiRequestAt, lastUiRequestAt }));
app.get('/api/version', (req, res) => res.json({ version: require('./package.json').version }));

// ---- 開いている画面(メインの窓)の把握 ----
// アイコンを押し直したとき、すでに画面が開いていれば新しい窓を開かない(二重起動に見えるため)。
// 画面は 20 秒ごとに合図を送り、閉じるときに知らせる。起動側は「前面に出して」と頼める
const presence = new Map(); // windowId → 最後の合図の時刻
const presenceClosed = new Map(); // 閉じた窓の windowId → 閉じた時刻
let focusRequestAt = 0;
// 本体が立ち上がった直後(更新の立ち上げ直しなど)は、開いている画面がまだ合図を送り直していないので、
// 「画面は無い」とは言い切れない。合図が一巡するまで(画面は 20 秒ごとに送る)は settled: false を返し、
// 起動側はそれを待ってから判断する(待たないと、更新のたびに窓が二重に開く)
const PRESENCE_STARTED_AT = Date.now();
const PRESENCE_WARMUP_MS = Number(process.env.PRESENCE_WARMUP_MS) || 25 * 1000;
const presenceSettled = () => Date.now() - PRESENCE_STARTED_AT >= PRESENCE_WARMUP_MS;
const presencePurge = () => {
  // (裏に回った窓はブラウザが処理を間引き、合図が 1 分に 1 回ほどに減る。早く忘れすぎないよう長めに持つ)
  for (const [k, t] of presence) if (Date.now() - t > 150 * 1000) presence.delete(k);
};
app.post('/api/presence', (req, res) => {
  const id = String(req.body?.id || '').slice(0, 80);
  if (!id) return res.status(400).json({ error: 'id が必要です' });
  // 閉じたと知らせてきた窓の、遅れて届いた合図は数えない(reopen: その窓を使い続けることにした)
  if (presenceClosed.has(id) && !req.body?.reopen) return res.json({ ok: true, windows: presence.size, focus: 0, closed: true });
  presenceClosed.delete(id);
  // 新しい画面が開いた(初めての合図): 「窓を開いている最中」の控えを外す(次にアイコンが押されたとき待たせない)
  if (!presence.has(id)) require('./lib/find-window').clearWindowOpening();
  presence.set(id, Date.now());
  presencePurge();
  const since = Number(req.body?.since) || 0;
  res.json({ ok: true, windows: presence.size, focus: focusRequestAt > since ? focusRequestAt : 0 });
});
app.post('/api/presence/:id/close', (req, res) => {
  presence.delete(String(req.params.id));
  // 閉じた窓が閉じる直前に出した合図が、遅れて届くことがある。届いても数え直さないよう、閉じた窓を覚えておく
  presenceClosed.set(String(req.params.id), Date.now());
  for (const [k, t] of presenceClosed) if (Date.now() - t > 10 * 60 * 1000) presenceClosed.delete(k);
  res.json({ ok: true, windows: presence.size });
});
app.get('/api/presence', (req, res) => {
  presencePurge();
  res.json({ windows: presence.size, settled: presenceSettled() });
});
// 起動側(アイコンの押し直し)から: 開いている画面に前面へ出るよう頼み、画面があるかどうかを返す
app.post('/api/presence/focus', (req, res) => {
  presencePurge();
  // 立ち上がった直後は、まだ合図を送り直していない画面にも届くように頼んでおく
  if (presence.size || !presenceSettled()) focusRequestAt = Date.now();
  res.json({ ok: true, windows: presence.size, settled: presenceSettled() });
});

// 二重に開いたメインの窓から: 「先に開いていた画面を使ってもらうので、この窓は閉じる」という知らせ。
// (同じ PC・同じブラウザで二つ目のメインの窓が開くと、新しい側が先に開いていた側を見つけて自分で閉じる。public/app.js)
// 閉じ終わるのを少し待ってから、残った窓を前面に出す(Windows の窓の一覧から。本体を待たせないよう別の処理で行う)
app.post('/api/presence/takeover', (req, res) => {
  const fw = require('./lib/find-window');
  fw.windowLog('duplicate', `二重に開いた窓が自分で閉じた(理由: ${String(req.query.why || req.body?.why || '').slice(0, 40) || '先に開いていた画面がある'})`);
  focusRequestAt = Date.now();
  if (process.platform === 'win32' && isLoopbackRequest(req)) {
    setTimeout(() => {
      try {
        require('child_process')
          .spawn(process.execPath, ['-e', "require('./lib/find-window').findAppWindows({ focus: true })"], { cwd: __dirname, stdio: 'ignore', windowsHide: true })
          .unref();
      } catch {}
    }, 900);
  }
  res.json({ ok: true });
});

// LAN公開時(HOST=0.0.0.0)の認証。LAN_PIN 設定時のみ有効。
// ログイン画面+セッションCookie方式(curl等向けにBasic認証も併用可)
const SESSIONS_PATH = () => path.join(DATA_DIR, 'sessions.json');
let authSessions = null;

function loadAuthSessions() {
  if (authSessions) return authSessions;
  try {
    authSessions = new Set(JSON.parse(fs.readFileSync(SESSIONS_PATH(), 'utf8')));
  } catch {
    authSessions = new Set();
  }
  return authSessions;
}

function saveAuthSessions() {
  fs.writeFileSync(SESSIONS_PATH(), JSON.stringify([...loadAuthSessions()]), { mode: 0o600 });
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

const LOGIN_PAGE = `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>ログイン - シンプル同期メール</title>
<style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f2f2f4}
.card{background:#fff;border:1px solid #d4d4d8;border-radius:12px;padding:32px;width:300px;text-align:center}
input{width:100%;padding:10px;font-size:16px;border:1px solid #ccc;border-radius:8px;box-sizing:border-box;margin:12px 0;text-align:center}
button{width:100%;padding:10px;font-size:15px;border:none;border-radius:8px;background:#1373d9;color:#fff;cursor:pointer}
.err{color:#c0392b;font-size:13px;min-height:1em}</style></head><body>
<div class="card"><h2>📮 シンプル同期メール</h2><p>PIN を入力してください</p>
<form id="f"><input type="password" id="pin" autofocus autocomplete="current-password">
<button type="submit">ログイン</button><p class="err" id="err"></p></form>
<script>document.getElementById('f').onsubmit=async(e)=>{e.preventDefault();
const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},
body:JSON.stringify({pin:document.getElementById('pin').value})});
if(r.ok){location.reload()}else{document.getElementById('err').textContent='PINが違います'}};
</script></div></body></html>`;

if (process.env.LAN_PIN) {
  app.post('/api/login', express.json(), async (req, res) => {
    const pin = String(req.body?.pin || '');
    if (pin !== process.env.LAN_PIN) {
      await new Promise((r) => setTimeout(r, 700)); // 総当たり対策の遅延
      return res.status(401).json({ error: 'PINが違います' });
    }
    const token = crypto.randomBytes(24).toString('hex');
    loadAuthSessions().add(token);
    saveAuthSessions();
    res.set(
      'Set-Cookie',
      `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}`
    );
    res.json({ ok: true });
  });

  app.use((req, res, next) => {
    // セッションCookie
    if (loadAuthSessions().has(parseCookies(req).sid)) return next();
    // Google でログインの戻り先は、Google から 127.0.0.1 宛に戻ってくるため、画面(localhost)の
    // Cookie が付かない。このPC自身からの呼び出しに限り PIN なしで通す(state は使い捨ての乱数)
    if (['/api/oauth/google/callback', '/api/oauth/microsoft/callback'].includes(req.path) && isLoopbackRequest(req)) return next();
    // 起動スクリプト(同じPC)からの問い合わせ: 版・放置時間・画面の有無。秘密は含まない
    if (['/api/version', '/api/idle', '/api/presence/focus'].includes(req.path) && isLoopbackRequest(req)) return next();
    // Basic認証(curl等の互換用)
    const [scheme, encoded] = (req.headers.authorization || '').split(' ');
    const pass =
      scheme === 'Basic' && encoded
        ? Buffer.from(encoded, 'base64').toString('utf8').split(':').slice(1).join(':')
        : '';
    if (pass === process.env.LAN_PIN) return next();
    if (req.path.startsWith('/api/')) {
      return res.status(401).json({ error: 'ログインが必要です' });
    }
    res.status(401).type('html').send(LOGIN_PAGE);
  });
}

// メインの画面が読み込みを始めた(= 窓が開いた): 「窓を開いている最中」の控えを外す。
// これまでは画面からの最初の合図(読み込み後 0.6 秒)で外していたため、それより前に窓が閉じられると
// (すぐ閉じた・二重に開いた窓が自分で閉じた など)控えが 15 秒残り、次にアイコンを押したときに待たされていた
app.use((req, res, next) => {
  if (req.method === 'GET' && (req.path === '/' || req.path === '/index.html') && !req.query.standalone) {
    require('./lib/find-window').clearWindowOpening();
  }
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

// ---- 設定の読み書き ----

function loadConfig() {
  const config0 = readJsonSafe(CONFIG_PATH, null);
  if (!config0 || typeof config0 !== 'object') return { accounts: [] };
  let config = config0;
  // 旧形式(単一アカウント)からの移行
  if (config.user && !config.accounts) {
    config = {
      accounts: [
        {
          id: crypto.randomUUID(),
          name: config.user,
          email: config.user,
          user: config.user,
          pass: config.pass,
          imap: config.imap,
          smtp: config.smtp,
        },
      ],
    };
    saveConfig(config);
  }
  if (!Array.isArray(config.accounts)) config.accounts = [];
  return config;
}

function saveConfig(config) {
  writeFileSafe(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
}

function loadContacts() {
  const contacts = readJsonSafe(CONTACTS_PATH, []);
  // 旧データにtags/memoが無い場合の補完
  return Array.isArray(contacts) ? contacts.map((c) => ({ tags: [], memo: '', ...c })) : [];
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  return [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))];
}

function sortContacts(contacts) {
  contacts.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  return contacts;
}

function findDuplicateEmail(contacts, email, excludeId) {
  const key = email.trim().toLowerCase();
  return contacts.find((c) => c.id !== excludeId && c.email.toLowerCase() === key);
}

function saveContacts(contacts) {
  writeFileSafe(CONTACTS_PATH, JSON.stringify(contacts, null, 2));
}

function accountSummary(a) {
  return {
    id: a.id,
    name: a.name || a.email || a.user,
    email: a.email || a.user,
    user: a.user,
    type: a.type || 'imap',
    avatarColor: a.avatarColor || '',
    avatarText: a.avatarText || '',
    imap: { host: a.imap.host, port: a.imap.port, secure: a.imap.secure !== false },
    smtp: { host: a.smtp.host, port: a.smtp.port, secure: a.smtp.secure !== false },
    hasPass: Boolean(a.pass),
    auth: a.auth === 'oauth' ? 'oauth' : 'password', // 認証方式(パスワード / Google・Microsoft でログイン)
    oauthProvider: oauthProviderOf(a),
    oauthEmail: a.oauthEmail || '',
    signature: a.signature || '',
  };
}

// ---- Google OAuth(「Google でログイン」) ----
// アプリパスワードの代わりに、ブラウザで Google にログインして許可する方式。
// 任意の機能で、使わなければ従来のパスワード方式のまま何も変わらない。
// 仕組み:
//  - Google Cloud で作った「デスクトップ アプリ」のクライアント ID / シークレットを設定に入れる
//    (全PC共通。同期で配る。Google はインストール型アプリのシークレットを秘密として扱わない)
//  - 「Google でログイン」で OAuth(PKCE 付き)を行い、更新トークンを受け取る
//  - 更新トークンはそのアカウントの pass 欄に入れ、auth='oauth' を付ける。
//    こうすると既存のパスワード共有(暗号化した束で PC 間に配る)がそのまま使える
//  - 接続時は更新トークンからアクセストークンを得て IMAP/SMTP に XOAUTH2 で入る
//  - ログイン時の id_token のメールアドレスがアカウントのアドレスと違えば拒否する
//    (「別の Google アカウントで作ってしまった」事故を構造的に防ぐ)
const GOOGLE_AUTH_URL = process.env.GOOGLE_OAUTH_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = process.env.GOOGLE_OAUTH_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const GOOGLE_TOKENINFO_URL = process.env.GOOGLE_OAUTH_TOKENINFO_URL || 'https://oauth2.googleapis.com/tokeninfo';
// Google が ID トークンに付ける署名を確かめるための公開鍵の置き場所
const GOOGLE_CERTS_URL = process.env.GOOGLE_OAUTH_CERTS_URL || 'https://www.googleapis.com/oauth2/v3/certs';
const OAUTH_SCOPES = 'https://mail.google.com/ openid email';

// ---- Microsoft でログイン(Hotmail / Outlook.com / Microsoft 365) ----
// Microsoft の個人アカウント(hotmail.com・outlook.com・live.com など)は、パスワードでの IMAP/SMTP 接続が
// 廃止され、OAuth(XOAUTH2)でしか入れない。仕組みは Google と同じで、違いは次のとおり:
//  - クライアント ID は Microsoft Entra(Azure)の「アプリの登録」で作る。シークレットは使わない
//    (デスクトップ アプリ = パブリック クライアント。PKCE で守る)。ID は秘密ではないので本体に組み込める
//  - 戻り先は http://localhost:<ポート>/api/oauth/microsoft/callback(Microsoft は localhost のポート番号を無視して照合する)
//  - 更新トークンは使うたびに新しいものが返る(古いものもしばらく使えるが、最長 90 日で切れる)。
//    新しいものはこの PC に覚えておき、週に 1 回はアカウントの鍵(pass)にも移して他の PC へ届ける
const MS_AUTHORITY = process.env.MS_OAUTH_AUTHORITY || 'https://login.microsoftonline.com/common';
const MS_AUTH_URL = process.env.MS_OAUTH_AUTH_URL || `${MS_AUTHORITY}/oauth2/v2.0/authorize`;
const MS_TOKEN_URL = process.env.MS_OAUTH_TOKEN_URL || `${MS_AUTHORITY}/oauth2/v2.0/token`;
const MS_CERTS_URL = process.env.MS_OAUTH_CERTS_URL || 'https://login.microsoftonline.com/common/discovery/v2.0/keys';
const MS_SCOPES = 'offline_access openid email https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send';
// 本体に組み込みの Microsoft のクライアント ID(アプリの登録で作ったもの)。設定画面で別の ID も入れられる
// (アプリの登録の ID は秘密ではない。シークレットは無く、戻り先は利用者の PC の localhost に限られる)
const MS_BUILTIN_CLIENT_ID = process.env.MS_OAUTH_CLIENT_ID !== undefined ? process.env.MS_OAUTH_CLIENT_ID : 'eca40b31-9d08-4e52-92af-29f607cb3db8';
const MS_HOST_RE = /(^|\.)(office365\.com|outlook\.com|hotmail\.com|live\.com)$/i;
const MS_RT_PROMOTE_MS = Number(process.env.MS_RT_PROMOTE_MS) || 7 * 24 * 3600 * 1000; // 新しい更新トークンを鍵(pass)へ移す間隔
const OAUTH_PROVIDERS = ['google', 'microsoft'];
const OAUTH_LABEL = { google: 'Google', microsoft: 'Microsoft' };

const oauthPending = new Map(); // state → { accountId, verifier, createdAt, provider }
const oauthTokens = new Map(); // accountId → { accessToken, expiresAt, refreshToken }

function isOauth(account) {
  return account?.auth === 'oauth';
}

// OAuth の相手(google / microsoft)。ログインした相手を覚えていればそれ、無ければ受信サーバーから決める
function oauthProviderOf(account) {
  if (OAUTH_PROVIDERS.includes(account?.oauthProvider)) return account.oauthProvider;
  return MS_HOST_RE.test(String(account?.imap?.host || '').trim()) ? 'microsoft' : 'google';
}
const oauthLabelOf = (account) => OAUTH_LABEL[oauthProviderOf(account)];

function oauthClient(config, provider = 'google') {
  const cfg = config || loadConfig();
  if (provider === 'microsoft') {
    const m = cfg.oauth?.microsoft || {};
    const own = String(m.clientId || '').trim();
    return { clientId: own || MS_BUILTIN_CLIENT_ID, clientSecret: '', builtIn: !own && Boolean(MS_BUILTIN_CLIENT_ID) };
  }
  const g = cfg.oauth?.google || {};
  return { clientId: String(g.clientId || '').trim(), clientSecret: String(g.clientSecret || '').trim() };
}

function oauthRedirectUri(provider = 'google') {
  if (provider === 'microsoft') return `http://localhost:${PORT}/api/oauth/microsoft/callback`;
  return `http://127.0.0.1:${PORT}/api/oauth/google/callback`;
}

function oauthError(message, extra = {}) {
  const err = new Error(message);
  err.authenticationFailed = true;
  err.oauth = true;
  Object.assign(err, extra);
  return err;
}

async function oauthTokenRequest(params, provider = 'google') {
  if (provider === 'microsoft') return msTokenRequest(params);
  const body = new URLSearchParams(params);
  let res;
  try {
    res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(20 * 1000),
    });
  } catch (e) {
    throw new Error(`Google のトークンサーバーに接続できません: ${e.message}`);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    const code = json.error || `HTTP ${res.status}`;
    const desc = json.error_description || '';
    if (code === 'invalid_grant') {
      throw oauthError(
        'Google のログインが無効になりました(アクセスの取り消し・パスワード変更・期限切れなど)。設定画面で「Google でログイン」をやり直してください',
        { code }
      );
    }
    if (code === 'invalid_client' || code === 'unauthorized_client') {
      throw oauthError(`Google のクライアント ID / シークレットが正しくありません(${code}${desc ? ': ' + desc : ''})。設定画面の「Google Cloud のクライアント設定」を確認してください`, { code });
    }
    throw oauthError(`Google のトークン取得に失敗しました: ${code}${desc ? ' ' + desc : ''}`, { code });
  }
  return json;
}

async function msTokenRequest(params) {
  let res;
  try {
    res = await fetch(MS_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(20 * 1000),
    });
  } catch (e) {
    throw new Error(`Microsoft のトークンサーバーに接続できません: ${e.message}`);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    const code = json.error || `HTTP ${res.status}`;
    // 説明文は長い(Trace ID などが続く)ので、最初の 1 文(AADSTS の番号つき)だけにする
    const desc = String(json.error_description || '').split(/\r?\n/)[0].slice(0, 300);
    if (code === 'invalid_grant' || code === 'interaction_required') {
      throw oauthError(
        'Microsoft のログインが無効になりました(アクセスの取り消し・パスワード変更・長く使わなかった など)。設定画面で「Microsoft でログイン」をやり直してください',
        { code }
      );
    }
    if (code === 'invalid_client' || code === 'unauthorized_client' || /AADSTS700016|AADSTS50011|AADSTS7000218/.test(desc)) {
      throw oauthError(`Microsoft のアプリ登録(クライアント ID)が正しくありません(${code}${desc ? ': ' + desc : ''})`, { code });
    }
    throw oauthError(`Microsoft のトークン取得に失敗しました: ${code}${desc ? ' ' + desc : ''}`, { code });
  }
  return json;
}

// id_token(JWT)の中身を取り出す(署名検証は、トークンサーバーから直接受け取った応答なので省く)
function idTokenClaims(idToken) {
  try {
    return JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}
// id_token のメールアドレス。Microsoft は email が無いことがあり、そのときはサインイン名(preferred_username)
function emailFromIdToken(idToken) {
  const c = idTokenClaims(idToken);
  return String(c.email || c.preferred_username || '').toLowerCase();
}

// Microsoft の更新トークンは使うたびに新しいものが返る。この PC が最後に受け取ったもの
// (アカウントの鍵 pass が変わったら使わない)
function msLatestRefreshToken(account) {
  const r = account?.oauthRt;
  return r && r.base === account.pass && r.rt ? r.rt : '';
}
// 新しく受け取った更新トークンを覚える。鍵(pass)の更新から 1 週間以上たっていれば鍵そのものを入れ替えて
// 他の PC へも届ける(最初の更新トークンは 90 日で切れるので、同期で配る鍵も新しく保つ)
function msRememberRefreshToken(accountId, base, rt) {
  const config = loadConfig();
  const a = config.accounts.find((x) => x.id === accountId);
  if (!a || a.pass !== base || !rt || rt === base) return;
  if (Date.now() - (a.passTs || 0) > MS_RT_PROMOTE_MS) {
    rememberPrevSecret(a);
    a.pass = rt;
    a.passTs = Date.now();
    delete a.oauthRt;
    const cached = oauthTokens.get(a.id);
    if (cached && cached.refreshToken === base) cached.refreshToken = rt;
    saveConfig(config);
    markSync('passwords');
    return;
  }
  if (a.oauthRt?.rt === rt) return;
  a.oauthRt = { base, rt, at: Date.now() };
  saveConfig(config);
}

// 接続に使うアクセストークン(期限が近ければ更新トークンで取り直す)
async function getAccessToken(account) {
  if (account?.accessTokenOverride) return account.accessTokenOverride; // 受け取った証明を確かめるとき(そのトークンで入れるか)
  const provider = oauthProviderOf(account);
  const label = OAUTH_LABEL[provider];
  if (!account?.pass) throw oauthError(`${label} でログインしていません。設定画面で「${label} でログイン」を押してください`);
  const cached = oauthTokens.get(account.id);
  if (cached && cached.refreshToken === account.pass && cached.expiresAt - 60 * 1000 > Date.now()) return cached.accessToken;
  const { clientId, clientSecret } = oauthClient(null, provider);
  if (!clientId) {
    throw oauthError(
      provider === 'microsoft'
        ? 'Microsoft のクライアント ID が設定されていません。設定画面の「Microsoft のアプリ登録」に入力してください'
        : 'Google のクライアント ID が設定されていません。設定画面の「Google Cloud のクライアント設定」に入力してください'
    );
  }
  let json;
  if (provider === 'microsoft') {
    const latest = msLatestRefreshToken(account);
    const req = (rt) => oauthTokenRequest({ client_id: clientId, refresh_token: rt, grant_type: 'refresh_token', scope: MS_SCOPES }, 'microsoft');
    try {
      json = await req(latest || account.pass);
    } catch (e) {
      if (!latest || e.code !== 'invalid_grant') throw e;
      json = await req(account.pass); // 覚えていた新しい方が使えなければ、元の鍵で
    }
    if (json.refresh_token) msRememberRefreshToken(account.id, account.pass, json.refresh_token);
  } else {
    json = await oauthTokenRequest({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: account.pass,
      grant_type: 'refresh_token',
    });
  }
  const entry = {
    accessToken: json.access_token,
    expiresAt: Date.now() + (Number(json.expires_in) || 3600) * 1000,
    refreshToken: account.pass,
    // Google の署名つきの「このアカウントでログインした」という証(パスワードの受け渡しの証明に使う)
    idToken: json.id_token || (cached && cached.refreshToken === account.pass ? cached.idToken : '') || '',
  };
  oauthTokens.set(account.id, entry);
  return entry.accessToken;
}

// Google の署名つきの ID トークン(無ければ取り直す)。取れなければ空文字
async function getIdToken(account) {
  await getAccessToken(account);
  let entry = oauthTokens.get(account.id);
  if (!entry?.idToken) {
    oauthTokens.delete(account.id); // 手元に無ければ、更新トークンでもう一度もらう
    await getAccessToken(account);
    entry = oauthTokens.get(account.id);
  }
  return entry?.idToken || '';
}

// ID トークン(JWT)が本物かを、Google の公開鍵で確かめる。本物なら中身(claims)を、違えば null を返す。
// 有効期限(1 時間)は見ない: 「いつ・どのアカウントで・どのアプリからログインしたか」を Google が署名した事実は
// 期限が過ぎても変わらないので、発行時刻(iat)が maxAgeMs 以内なら証明として受け入れる
const certCache = new Map(); // 公開鍵の置き場所 → { at, keys }
async function certFor(url, kid) {
  const find = () => (certCache.get(url)?.keys || []).find((k) => k.kid === kid);
  if (find() && Date.now() - (certCache.get(url)?.at || 0) < 6 * 3600 * 1000) return find();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(15 * 1000) });
    if (r.ok) certCache.set(url, { at: Date.now(), keys: (await r.json()).keys || [] });
  } catch {}
  return find() || null;
}
const googleCertFor = (kid) => certFor(GOOGLE_CERTS_URL, kid);

// Microsoft の ID トークンを Microsoft の公開鍵で確かめる(考え方は Google と同じ)。
// 発行元はテナントごと(個人アカウントは 9188040d-… の固定テナント)なので、トークン内の tid と突き合わせる
async function verifyMicrosoftIdToken(idToken, { clientId, email, maxAgeMs }) {
  try {
    const [h, p, sig] = String(idToken || '').split('.');
    if (!h || !p || !sig) return null;
    const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    if (header.alg !== 'RS256' || !header.kid) return null;
    const jwk = await certFor(MS_CERTS_URL, header.kid);
    if (!jwk) return null;
    const key = crypto.createPublicKey({ key: { kty: jwk.kty, n: jwk.n, e: jwk.e }, format: 'jwk' });
    if (!crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(sig, 'base64url'))) return null;
    const iat = Number(claims.iat) * 1000;
    const who = String(claims.email || claims.preferred_username || '').toLowerCase();
    const ok =
      /^[0-9a-f-]{36}$/i.test(String(claims.tid || '')) &&
      claims.iss === `https://login.microsoftonline.com/${claims.tid}/v2.0` &&
      claims.aud === clientId &&
      who === String(email || '').toLowerCase() &&
      iat > 0 &&
      iat <= Date.now() + 5 * 60 * 1000 &&
      Date.now() - iat <= maxAgeMs;
    return ok ? claims : null;
  } catch {
    return null;
  }
}
async function verifyGoogleIdToken(idToken, { clientId, email, maxAgeMs }) {
  try {
    const [h, p, sig] = String(idToken || '').split('.');
    if (!h || !p || !sig) return null;
    const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    if (header.alg !== 'RS256' || !header.kid) return null;
    const jwk = await googleCertFor(header.kid);
    if (!jwk) return null;
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    if (!crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(sig, 'base64url'))) return null;
    const iat = Number(claims.iat) * 1000;
    const ok =
      ['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss) &&
      claims.aud === clientId &&
      String(claims.email || '').toLowerCase() === String(email || '').toLowerCase() &&
      (claims.email_verified === true || claims.email_verified === 'true') &&
      iat > 0 &&
      iat <= Date.now() + 5 * 60 * 1000 &&
      Date.now() - iat <= maxAgeMs;
    return ok ? claims : null;
  } catch {
    return null;
  }
}

// 接続用の認証情報(パスワード方式ならそのまま、OAuth ならアクセストークン)
async function imapAuthFor(account) {
  if (!isOauth(account)) return { user: account.user, pass: account.pass };
  return { user: account.user, accessToken: await getAccessToken(account) };
}

async function smtpAuthFor(account) {
  if (!isOauth(account)) return { user: account.user, pass: account.pass };
  return { type: 'OAuth2', user: account.user, accessToken: await getAccessToken(account) };
}

// ---- IMAP 接続 ----

// POP3 のアカウントでも、同じメールサーバーが IMAP に対応していれば、PC 間の同期(同期データの置き場)にだけ
// IMAP を使う(メールの受信は POP3 のまま)。その接続先(見つかっていれば account.syncImap)
function syncEndpoint(account) {
  if (!account) return null;
  if ((account.type || 'imap') !== 'pop3') return account.imap;
  return account.syncImap && account.syncImap.host ? account.syncImap : null;
}
// 同期の置き場として使えるアカウントか
const canSyncVia = (a) => Boolean(a && a.pass && syncEndpoint(a));

async function createImapClient(account, endpoint) {
  const ep = endpoint || syncEndpoint(account) || account.imap;
  const client = new ImapFlow({
    host: ep.host,
    port: ep.port,
    secure: ep.secure !== false,
    // 暗号化なしの口(143)でも、必ず STARTTLS で暗号化してから入る指定(受信が暗号化ありのアカウント用)
    ...(ep.starttls ? { doSTARTTLS: true } : {}),
    auth: await imapAuthFor(account),
    logger: false,
    // 応答が来なくなった接続(スリープ復帰後など)をいつまでも待たない。
    // socketTimeout は「無通信がこの時間続いたら切る」なので、
    // 大きな添付のダウンロード中(データが流れ続ける)は切られない。
    // 切れたら withImapAccount が新しい接続で1回だけやり直す
    connectionTimeout: 15 * 1000, // 接続確立まで
    greetingTimeout: 15 * 1000, // サーバーの挨拶まで
    socketTimeout: Number(process.env.IMAP_SOCKET_TIMEOUT) || 60 * 1000, // 無通信の上限
  });
  // 使い終わった後に届く切断・タイムアウトの通知でプロセスが落ちないように(どの用途の接続でも)
  client.on('error', () => {});
  // 同期データを置くフォルダ(サーバーによっては「INBOX.」の下にしか作れない)
  client.syncMailbox = ep.mailbox || SYNC_MAILBOX;
  return client;
}

function getAccount(accountId) {
  const config = loadConfig();
  const account = config.accounts.find((a) => a.id === accountId);
  if (!account) {
    const err = new Error('アカウントが見つかりません');
    err.status = 404;
    throw err;
  }
  if (!account.pass) {
    const err = new Error('このアカウントのパスワードが未設定です。設定画面から入力してください');
    err.status = 400;
    err.code = 'NO_PASSWORD';
    throw err;
  }
  return account;
}

// アカウントごとに接続を使い回す(毎回の TLS+ログインを省いて高速化)。
// 切断されたら次のリクエストで自動的に張り直す
// accountId+レーン → { client, pass }。
// 添付ファイルのような大きな転送で画面の操作が待たされないよう、
// 一覧・本文用('main')・ダウンロード用('download')・設定同期用('sync')で接続を分ける。
// 設定同期が一覧と同じ接続を使うと、一覧の読み込み中はフォルダのロック待ちで同期が止まり、
// 逆に同期の打ち切り(接続の張り直し)が一覧の読み込みを道連れにしてしまう
const imapPool = new Map();

// ---- IMAP のメール本文の控え ----
// IMAP のメールは、開くたびにメールサーバーと何往復もして本文を取りに行く(回線の確認・フォルダの確認・
// 構造・本文・HTML・既読の印)。1 往復に 0.3 秒かかれば、開くたびに 2 秒ほど待つことになる。
// 一度取った本文は変わらないので、この PC に控えておき、次からはすぐ表示する(既読の印は裏で付ける)。
// さらに、一覧に出た新しいメールは、開かれる前に裏で取っておく(先読み)。添付ファイルの中身は控えない
const BODY_CACHE_DIR = path.join(DATA_DIR, 'cache', 'body');
const BODY_CACHE_MAX_BYTES = 3 * 1024 * 1024; // これより大きい本文は控えない
const BODY_CACHE_KEEP_MS = 45 * 24 * 60 * 60 * 1000;
// `${accountId}|${mailbox}` → そのフォルダの通し番号の世代(変わったら控えは使わない)。
// PC を起動した直後(まだメールサーバーにつながっていないうち)から控えを使えるよう、ファイルにも残す
const UID_VALIDITY_PATH = path.join(DATA_DIR, 'cache', 'body-validity.json');
const imapUidValidity = new Map(
  (() => {
    try {
      return Object.entries(JSON.parse(fs.readFileSync(UID_VALIDITY_PATH, 'utf8')));
    } catch {
      return [];
    }
  })()
);
let uidValiditySaveTimer = null;
function rememberUidValidity(key, value) {
  if (imapUidValidity.get(key) === value) return;
  imapUidValidity.set(key, value);
  clearTimeout(uidValiditySaveTimer);
  uidValiditySaveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(path.dirname(UID_VALIDITY_PATH), { recursive: true });
      fs.writeFileSync(UID_VALIDITY_PATH, JSON.stringify(Object.fromEntries(imapUidValidity)));
    } catch {}
  }, 500);
}
function bodyCachePath(accountId, mailbox, uid) {
  const v = imapUidValidity.get(`${accountId}|${mailbox}`);
  if (!v || !/^\d+$/.test(String(uid))) return null;
  return path.join(BODY_CACHE_DIR, String(accountId).replace(/[^\w-]/g, '_'), `${md5(String(mailbox))}-${v}-${uid}.json`);
}
function readBodyCache(accountId, mailbox, uid) {
  const file = bodyCachePath(accountId, mailbox, uid);
  if (!file) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}
let bodyCacheWrites = 0;
function writeBodyCache(accountId, mailbox, uid, message) {
  const file = bodyCachePath(accountId, mailbox, uid);
  if (!file) return;
  try {
    const text = JSON.stringify(message);
    if (text.length > BODY_CACHE_MAX_BYTES) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o600 });
    if (++bodyCacheWrites % 200 === 0) setTimeout(pruneBodyCache, 1000);
  } catch {}
}
// 古い控え(45 日より前)を片付ける
function pruneBodyCache() {
  try {
    for (const acc of fs.readdirSync(BODY_CACHE_DIR)) {
      const dir = path.join(BODY_CACHE_DIR, acc);
      if (!fs.statSync(dir).isDirectory()) continue; // (世代の控え validity.json など)
      for (const f of fs.readdirSync(dir)) {
        const file = path.join(dir, f);
        if (Date.now() - fs.statSync(file).mtimeMs > BODY_CACHE_KEEP_MS) fs.rmSync(file, { force: true });
      }
    }
  } catch {}
}
setTimeout(pruneBodyCache, 60 * 1000).unref();

async function pooledImapClient(account, lane = 'main') {
  const poolKey = `${account.id}|${lane}`;
  let entry = imapPool.get(poolKey);
  if (entry && entry.pass === account.pass && entry.client.usable) {
    // しばらく使っていなかった接続は、スリープ復帰後などに「見た目は生きて
    // いるが返事が来ない」状態になっていることがある。短い生存確認をして、
    // 返事が無ければ捨てて張り直す(全操作が詰まったままになるのを防ぐ)
    const idleCheckMs = Number(process.env.IMAP_IDLE_CHECK_MS) || 30 * 1000;
    if (Date.now() - (entry.lastUsed || 0) < idleCheckMs) {
      entry.lastUsed = Date.now();
      return entry.client;
    }
    const alive = await Promise.race([
      entry.client
        .noop()
        .then(() => true)
        .catch(() => false),
      new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
    ]);
    if (alive && entry.client.usable) {
      entry.lastUsed = Date.now();
      return entry.client;
    }
    console.log(`IMAP接続の応答がないため張り直します: ${account.email} (${lane})`);
    imapPool.delete(poolKey);
    try {
      entry.client.close(); // 死んだ接続に logout を待たず、即座に切る
    } catch {}
    entry = null;
  }
  if (entry) {
    imapPool.delete(poolKey);
    entry.client.logout().catch(() => {});
  }
  const client = await createImapClient(account);
  client.on('error', () => {}); // 切断時の未処理例外でプロセスが落ちないように
  client.on('close', () => {
    if (imapPool.get(poolKey)?.client === client) imapPool.delete(poolKey);
  });
  await client.connect();
  // 使い回し接続では同じフォルダの再SELECTが省かれ、他の端末が追加したメールに
  // 気づけないことがある。ロック取得のたびに NOOP を送って最新状態を反映させる
  const origGetLock = client.getMailboxLock.bind(client);
  const noteValidity = (box) => {
    const v = client.mailbox && client.mailbox.uidValidity;
    if (v !== undefined && v !== null) rememberUidValidity(`${account.id}|${box}`, String(v));
  };
  client.getMailboxLock = async (path, opts) => {
    const lock = await origGetLock(path, opts);
    try {
      await client.noop();
    } catch {}
    noteValidity(path);
    return lock;
  };
  // 決まった 1 通を読むだけの処理用: 最新状態の確認(NOOP)を省いて、やり取りを 1 回減らす
  client.getMailboxLockQuick = async (path, opts) => {
    const lock = await origGetLock(path, opts);
    noteValidity(path);
    return lock;
  };
  imapPool.set(poolKey, { client, pass: account.pass, lastUsed: Date.now() });
  return client;
}

// ---- アカウントごとの接続状態と自動診断 ----
// 接続・認証に失敗したアカウントを覚えておき、裏で自動診断(lib/diagnose.js)を走らせる。
// 画面は /api/health を見て、失敗中のアカウントと原因・対処を上部に出す
const accountHealth = new Map(); // accountId → { failing, since, lastError, lastErrorAt, diagnosis, diagnosedAt, diagnosing }
const HEALTH_DIAG_INTERVAL_MS = Number(process.env.HEALTH_DIAG_INTERVAL_MS) || 10 * 60 * 1000;

function healthOf(accountId) {
  let h = accountHealth.get(accountId);
  if (!h) {
    h = { failing: false, since: 0, lastError: '', lastErrorAt: 0, diagnosis: null, diagnosedAt: 0, diagnosing: false };
    accountHealth.set(accountId, h);
  }
  return h;
}

function noteAccountOk(account) {
  if (!account?.id) return;
  const h = healthOf(account.id);
  if (h.failing) console.log(`接続が回復しました: ${account.email || account.user}`);
  h.failing = false;
  h.since = 0;
  h.lastError = '';
  h.diagnosis = null;
  h.diagnosedAt = 0; // 次に失敗したときはすぐ診断し直す
}

// このPC側の通信の問題(ネットワーク断・名前解決不可・接続拒否・TLS失敗)か。
// 認証エラーと違い、全アカウントで同時に起き、つながれば何もしなくても直る
function isNetworkError(err) {
  const code = String(err?.code || '');
  if (/^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EPIPE)$/.test(code)) return true;
  if (/^(ERR_TLS_|ERR_SSL_|UNABLE_TO_|CERT_|DEPTH_ZERO|SELF_SIGNED)/.test(code)) return true;
  const msg = String(err?.message || err || '');
  return /socket hang up|getaddrinfo|handshake|ECONN|ETIMEDOUT|network|Connection not available|Connection closed/i.test(msg) && !isAuthError(err);
}

function runDiagnosis(account, h) {
  h.diagnosing = true;
  const { diagnoseAccount } = require('./lib/diagnose');
  return diagnoseAccount({
    user: account.user,
    pass: account.pass,
    type: account.type,
    imap: account.imap,
    smtp: account.smtp,
  })
    .then((r) => {
      h.diagnosis = r;
      h.diagnosedAt = Date.now();
      if (r.verdict?.kind === 'network') h.network = true;
      console.log(`自動診断: ${account.email || account.user} → ${r.verdict?.title || '?'}`);
      // 診断で受信・送信ともにログインできたなら、接続は回復している(つながるのを待っていた場合)
      if (r.verdict?.severity === 'ok') noteAccountOk(account);
      return r;
    })
    .catch((e) => {
      h.diagnosis = { checks: [], verdict: { title: `診断に失敗しました: ${e.message}`, severity: 'error', steps: [] } };
      h.diagnosedAt = Date.now();
      return h.diagnosis;
    })
    .finally(() => {
      h.diagnosing = false;
    });
}

function noteAccountFailure(account, err) {
  if (!account?.id || !account.pass) return;
  const h = healthOf(account.id);
  if (!h.failing) h.since = Date.now();
  h.failing = true;
  const text = describeConnError(err, account).split('\n')[0];
  const changed = text !== h.lastError;
  h.lastError = text;
  h.lastErrorAt = Date.now();
  h.network = isNetworkError(err);
  // 立て続けに失敗しても診断は一定間隔で1回だけ(診断自体が接続を試すため)。
  // ただし失敗の内容が変わったときはすぐ診断し直す
  if (h.diagnosing || (!changed && Date.now() - h.diagnosedAt < HEALTH_DIAG_INTERVAL_MS)) return;
  runDiagnosis(account, h);
}

// 通信の問題で失敗しているアカウントは、つながったかどうかを1分ごとに確かめる
// (PC起動直後に Wi-Fi がまだつながっていない、などは放っておけば直るので、
//  いつまでも「接続できません」を出し続けないため)。認証エラーは対象外(試し続けると
//  ロックされることがあるため、10分ごとの診断に任せる)
const HEALTH_RETRY_MS = Number(process.env.HEALTH_RETRY_MS) || 60 * 1000;
setInterval(() => {
  let config;
  try {
    config = loadConfig();
  } catch {
    return;
  }
  for (const a of config.accounts) {
    const h = accountHealth.get(a.id);
    if (!h?.failing || !h.network || h.diagnosing || !a.pass) continue;
    if (Date.now() - h.diagnosedAt < HEALTH_RETRY_MS * 0.9) continue;
    runDiagnosis(a, h).catch(() => {});
  }
}, HEALTH_RETRY_MS).unref();

app.get('/api/health', (req, res) => {
  const config = loadConfig();
  const withPass = config.accounts.filter((a) => a.pass);
  const failing = withPass.filter((a) => accountHealth.get(a.id)?.failing);
  // 全アカウントが「通信の問題」で同時に失敗 → このPCがインターネットにつながっていない
  const networkDown =
    withPass.length > 0 &&
    failing.length === withPass.length &&
    failing.every((a) => {
      const h = accountHealth.get(a.id);
      return h.network || h.diagnosis?.verdict?.kind === 'network';
    });
  for (const [id, r] of joinSeen) {
    if (config.joinHandled?.[id] || Date.now() - r.seenAt > 30 * 60 * 1000) joinSeen.delete(id);
  }
  const mine = config.joinRequest;
  res.json({
    version: APP_VERSION,
    update: readUpdateStatus(), // 新しい版の案内と、本体が入れ替わったときの画面の読み込み直しに使う
    networkDown,
    // パスワードの受け渡し: このPCが待っているもの / ほかの PC から頼まれているもの
    join: {
      waiting: mine
        ? {
            code: mine.code,
            missing: mine.missing,
            at: mine.at,
            // 届かない理由(分かっている範囲で)
            diag: joinDiag && joinDiag.id === mine.id
              ? { oldPeer: joinDiag.oldPeer, givers: joinDiag.givers, canProve: joinDiag.canProve, proofSent: joinDiag.proofSent, proofsAt: joinDiag.proofsAt, delivered: joinDiag.delivered, at: joinDiag.at }
              : null,
          }
        : null,
      requests: [...joinSeen.values()].map((r) => ({ id: r.id, host: r.host, code: r.code, missing: r.missing, canGive: r.canGive, at: r.at })),
    },
    accounts: config.accounts
      .filter((a) => a.pass)
      .map((a) => {
        const h = accountHealth.get(a.id);
        return {
          id: a.id,
          name: a.name || a.email || a.user,
          email: a.email || a.user,
          failing: Boolean(h?.failing),
          since: h?.since || 0,
          lastError: h?.lastError || '',
          diagnosing: Boolean(h?.diagnosing),
          network: Boolean(h?.failing && h.network),
          diagnosis: h?.failing ? h.diagnosis : null,
        };
      }),
  });
});

async function withImapAccount(account, fn, lane = 'main') {
  try {
    // (POP3 のアカウントの IMAP は同期専用。その成否でメールの接続状態(画面の「接続できません」)は変えない)
    const viaSyncOnly = (account.type || 'imap') === 'pop3';
    const client = await pooledImapClient(account, lane);
    const r = await fn(client, account);
    if (!viaSyncOnly) noteAccountOk(account);
    return r;
  } catch (err) {
    // アプリ由来のエラー(404など)はそのまま。接続切れの可能性だけ張り直して1回再試行
    if (err.status) throw err;
    imapPool.delete(`${account.id}|${lane}`);
    try {
      const client = await pooledImapClient(account, lane);
      const r = await fn(client, account);
      if ((account.type || 'imap') !== 'pop3') noteAccountOk(account);
      return r;
    } catch (err2) {
      if (!err2.status && (account.type || 'imap') !== 'pop3') noteAccountFailure(account, err2);
      throw err2;
    }
  }
}

async function withImap(accountId, fn, lane = 'main') {
  return withImapAccount(getAccount(accountId), fn, lane);
}

// ---- POP3 対応 ----
// POP3 はサーバー側にフラグ/フォルダが無いため、メールを端末に取り込み、
// 既読状態はローカル(DATA_DIR/pop3/<accountId>/)で管理する。

function isPop3(account) {
  return account.type === 'pop3';
}

async function withPop3(account, fn) {
  const client = new Pop3Client({
    host: account.imap.host,
    port: account.imap.port,
    secure: account.imap.secure !== false,
    user: account.user,
    pass: account.pass,
  });
  await client.connect();
  await client.login();
  try {
    return await fn(client);
  } finally {
    await client.quit();
  }
}

function md5(s) {
  return crypto.createHash('md5').update(s).digest('hex');
}

function pop3Paths(accountId) {
  const dir = path.join(DATA_DIR, 'pop3', accountId);
  return { dir, indexPath: path.join(dir, 'index.json') };
}

function loadPop3Index(accountId) {
  return readJsonSafe(pop3Paths(accountId).indexPath, {}, { remember: false }) || {};
}

function savePop3Index(accountId, index) {
  const { dir, indexPath } = pop3Paths(accountId);
  fs.mkdirSync(dir, { recursive: true });
  writeFileSafe(indexPath, JSON.stringify(index), { flush: false, remember: false }); // (大きく、何度も書くので軽くする)
}

// index.json の読み書きを直列化する(並行リクエストの「読んで書き戻す」が
// 交錯すると、片方の変更がもう片方の古い内容で上書きされてしまうため)
const pop3IndexQueues = new Map();

function withPop3Index(accountId, fn) {
  const prev = pop3IndexQueues.get(accountId) || Promise.resolve();
  const next = prev.then(async () => {
    const index = loadPop3Index(accountId);
    const result = await fn(index);
    savePop3Index(accountId, index);
    return result;
  });
  pop3IndexQueues.set(accountId, next.catch(() => {}));
  return next;
}

// サーバーから新着を取り込む(既存はスキップ)。失敗時は呼び出し側でキャッシュにフォールバック
//
// 大量の積み残し(初回取り込みなど)を画面のリクエストの中で全部落とすと、
// その間このアカウントの処理が数分単位で塞がってしまう。新しい分だけを
// すぐ取り込み、残りは裏で少しずつ取り込む(合間に他の処理を通す)
const POP3_FOREGROUND_BATCH = 30; // 画面を待たせてよい件数
const pop3RefreshInflight = new Map(); // 同じアカウントの受信の相乗り用
const pop3BackfillRunning = new Set();

// パスワードが拒否された(認証失敗)アカウントは、しばらく受信を試さない。
// 3分ごとの自動更新で失敗を繰り返すと、サーバーによっては一時ロックされて
// 正しいパスワードでも入れなくなり、他の端末まで巻き込むため
const POP3_AUTH_BACKOFF_MS = Number(process.env.POP3_AUTH_BACKOFF_MS) || 15 * 60 * 1000;
const pop3AuthFailedAt = new Map(); // accountId → 最後に認証失敗した時刻
const isAuthError = (err) =>
  Boolean(err?.authenticationFailed) ||
  /AUTHENTICATIONFAILED/i.test(String(err?.serverResponseCode || '')) ||
  /auth|password|login|credential|認証/i.test(`${err?.message || ''} ${err?.responseText || err?.response || ''}`);

// 接続エラーを人が読める形にする。imapflow は認証失敗などで「Command failed」としか
// 言わないことがあり、サーバーの応答文(Invalid credentials など)は別の項目に入っている
function describeConnError(err, account) {
  const text = String(err?.responseText || (typeof err?.response === 'string' ? err.response : '') || '').trim();
  const code = err?.serverResponseCode ? ` [${err.serverResponseCode}]` : '';
  let msg = err?.message || String(err);
  if (text && !msg.includes(text)) msg = `${msg}: ${text}`;
  msg += code;
  if (err?.oauth) return msg; // OAuth のトークン取得の失敗は、それ自体が対処を含む文
  if (isAuthError(err)) {
    msg = `認証に失敗しました(ユーザー名かパスワードが拒否されました): ${msg}`;
    const host = `${account?.imap?.host || ''} ${account?.smtp?.host || ''}`;
    if (account?.auth === 'oauth') {
      const label = oauthLabelOf(account);
      msg += `\n${label} でログインした許可が無効になった可能性があります。設定画面でこのアカウントの「${label} でログイン」をやり直してください`;
    } else if (/office365\.com|outlook\.com|hotmail\.com|live\.com/i.test(host)) {
      msg +=
        '\nHotmail・Outlook.com など Microsoft のメールは、パスワードでの接続が廃止されています。' +
        '設定画面の「認証方式」を「Google / Microsoft でログイン」にして「Microsoft でログイン」を押してください';
    } else if (/gmail\.com|google/i.test(host)) {
      msg +=
        '\nGoogle のアプリパスワードが無効になった可能性があります(Google 側でのパスワード変更・' +
        '2段階認証の設定変更・Workspace 管理者による制限など)。' +
        'myaccount.google.com/apppasswords で新しいアプリパスワードを発行して入れ直してください。' +
        'Gmail の設定で IMAP が無効になっていないかも確認してください';
    }
  }
  return msg;
}

// 一覧は、取り込み済みのメール(この PC に保存してあるもの)からすぐ返す。メールサーバーへ新着を見に行くのは裏で行う。
//
// 以前は一覧を出すたび(フォルダを開く・続きを読み込む・検索・絞り込み・操作のあとの描き直し)にメールサーバーへ
// 接続し、その応答を待ってから返していた。サーバーの応答に 2 秒かかれば、どの操作にも 2 秒かかる。同じ受信箱を
// 何台もの PC が見に行くと応答はさらに遅くなり(POP3 は同時に 1 台しか入れない)、画面全体が重くなっていた。
//   - 少し前(POP3_FRESH_MS 以内)に見に行ったばかりなら、サーバーへは行かない
//   - それより古ければ、取り込み済みの一覧をすぐ返し、裏で新着を見に行く(refreshing: true。画面が少しして読み直す)
//   - 「受信」ボタン(force)と、まだ 1 通も取り込んでいないときだけ、サーバーの応答を待つ
// 受信が長引くとき(作り直し後の取り直し・大きな添付など)は、待つ場合でも POP3_LIST_WAIT_MS で切り上げ、裏で続ける
const POP3_LIST_WAIT_MS = Number(process.env.POP3_LIST_WAIT_MS) || 20 * 1000;
const POP3_FRESH_MS = process.env.POP3_FRESH_MS !== undefined ? Number(process.env.POP3_FRESH_MS) : 60 * 1000;
const pop3CheckedAt = new Map(); // accountId → 最後に新着を見に行き終えた時刻(成功・失敗とも)
const pop3Backlog = new Map(); // accountId → まだ取り込んでいない通数(初回の取り込みなど。残っているあいだは裏で取り込み続ける)
function pop3RefreshOrCache(account, { force = false } = {}) {
  if (!force) {
    const index = loadPop3Index(account.id);
    if (Object.keys(index).length) {
      if (pop3RefreshInflight.has(account.id)) return Promise.resolve({ index, refreshing: true }); // 見に行っている最中
      if (pop3BackfillRunning.has(account.id)) return Promise.resolve({ index, refreshing: true }); // 積み残しを取り込んでいる最中
      if (pop3Backlog.get(account.id) > 0) {
        schedulePop3Backfill(account); // 積み残しがあれば、続きを取り込む
        return Promise.resolve({ index, refreshing: true });
      }
      if (Date.now() - (pop3CheckedAt.get(account.id) || 0) < POP3_FRESH_MS) return Promise.resolve({ index, refreshing: false });
      pop3Refresh(account).catch((err) => console.log(`POP3受信に失敗(取り込み済みのメールで表示): ${err.message}`));
      return Promise.resolve({ index, refreshing: pop3RefreshInflight.has(account.id) });
    }
  }
  let timer;
  const refresh = pop3Refresh(account);
  refresh.catch(() => {});
  return Promise.race([
    refresh.then((index) => ({ index, refreshing: false })),
    new Promise((resolve) => {
      timer = setTimeout(
        () => resolve({ index: loadPop3Index(account.id), refreshing: true }),
        POP3_LIST_WAIT_MS
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function pop3Refresh(account) {
  const failedAt = pop3AuthFailedAt.get(account.id) || 0;
  if (failedAt && Date.now() - failedAt < POP3_AUTH_BACKOFF_MS) {
    pop3CheckedAt.set(account.id, Date.now()); // 休止中も「見に行った」扱いにして、一覧のたびに試さない
    const min = Math.ceil((POP3_AUTH_BACKOFF_MS - (Date.now() - failedAt)) / 60000);
    return Promise.reject(
      new Error(
        `パスワードがサーバーに拒否されたため、${min}分ほど受信を休止しています` +
          '(サーバー側でパスワードを変えていないか確認し、アカウント設定で入れ直してください)'
      )
    );
  }
  // すでに同じアカウントの受信が動いていれば、それに相乗りする
  // (3分ごとの自動更新が積み重なって順番待ちが伸びるのを防ぐ)
  const running = pop3RefreshInflight.get(account.id);
  if (running) return running;
  const { dir } = pop3Paths(account.id);
  fs.mkdirSync(dir, { recursive: true });
  const p = withPop3Index(account.id, async (index) => {
    try {
      const { remaining, deduped } = await pop3RefreshInto(account, dir, index, POP3_FOREGROUND_BATCH);
      pop3Backlog.set(account.id, remaining);
      pop3AuthFailedAt.delete(account.id);
      noteAccountOk(account);
      if (remaining > 0) schedulePop3Backfill(account);
      // 付け替えた識別子で既読状態を他のPCにも届ける(index 保存後に送る)
      if (deduped > 0) setTimeout(() => markSync('pop3'), 500);
    } catch (err) {
      noteAccountFailure(account, err);
      if (isAuthError(err)) {
        pop3AuthFailedAt.set(account.id, Date.now());
        console.log(
          `POP3のパスワードが拒否されました: ${account.email} (${err.message})。` +
            `${POP3_AUTH_BACKOFF_MS / 60000}分は受信を休止します`
        );
      }
      throw err;
    }
    return index;
  }).finally(() => {
    pop3RefreshInflight.delete(account.id);
    pop3CheckedAt.set(account.id, Date.now());
  });
  pop3RefreshInflight.set(account.id, p);
  return p;
}

// 積み残しを裏で順に取り込む。1回の塊を小さくして、塊の合間に
// 既読マークなど他の処理が割り込めるようにする
function schedulePop3Backfill(account) {
  if (pop3BackfillRunning.has(account.id)) return;
  pop3BackfillRunning.add(account.id);
  (async () => {
    const { dir } = pop3Paths(account.id);
    let imported = 0;
    while (imported < POP3_FETCH_BATCH) {
      const r = await withPop3Index(account.id, (index) =>
        pop3RefreshInto(account, dir, index, 50)
      );
      imported += r.imported;
      pop3Backlog.set(account.id, r.imported === 0 ? 0 : r.remaining); // (1 通も取れなければ、次の受信まで待つ)
      if (r.imported === 0 || r.remaining === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    if (imported > 0) console.log(`POP3の積み残しを取り込みました: ${account.email} ${imported}件`);
  })()
    .catch((err) => console.log(`POP3の裏取り込みに失敗(次回の受信で再開): ${err.message}`))
    .finally(() => pop3BackfillRunning.delete(account.id));
}

// 同じメールかどうかの合鍵。Message-ID があればそれ、無ければ差出人・件名・日時
function pop3DupKey(m) {
  if (m.messageId) return `id:${String(m.messageId).trim().toLowerCase()}`;
  if (!m.from && !m.subject) return '';
  return `hdr:${m.from || ''}|${m.subject || ''}|${m.date || ''}`;
}

// .eml の先頭から Message-ID だけを取り出す(全文を解析しない)
function readMessageIdFromEml(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const head = buf.slice(0, n).toString('latin1').split(/\r?\n\r?\n/)[0];
    const m = head.replace(/\r?\n[ \t]+/g, ' ').match(/^Message-ID:\s*(<[^>]+>|\S+)/im);
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

// 同じメールが2件以上あれば1件に統合する(既読・★・↩は合わせる)。
// サーバー側でメールボックスが作り直されると全メールの識別子(UIDL)が変わり、
// 「見たことのない識別子=新着」として全件をもう一度取り込んでしまう。
// その後始末として、サーバーに今ある識別子の方を残し、古い方の既読状態を引き継ぐ
function dedupePop3Index(index, dir, serverUidls) {
  let removed = 0;
  const groups = new Map();
  for (const [id, m] of Object.entries(index)) {
    if (!m.uidl) continue; // ローカルの送信控えなどは対象外
    if (m.messageId === undefined) m.messageId = readMessageIdFromEml(path.join(dir, id + '.eml'));
    const key = pop3DupKey(m);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(id);
  }
  for (const ids of groups.values()) {
    if (ids.length < 2) continue;
    // 残す1件: サーバーに今ある識別子のもの > 既読など情報があるもの > 先に取り込んだもの
    const score = (id) => {
      const m = index[id];
      return (serverUidls?.has(m.uidl) ? 4 : 0) + (m.seen || m.flagged || m.needsReply ? 2 : 0);
    };
    ids.sort((a, b) => score(b) - score(a));
    const keep = index[ids[0]];
    for (const id of ids.slice(1)) {
      const m = index[id];
      keep.seen = Boolean(keep.seen || m.seen);
      keep.flagged = Boolean(keep.flagged || m.flagged);
      keep.needsReply = Boolean(keep.needsReply || m.needsReply);
      keep.flagTs = Math.max(keep.flagTs || 0, m.flagTs || 0);
      if (!serverUidls?.has(keep.uidl) && serverUidls?.has(m.uidl)) keep.uidl = m.uidl;
      delete index[id];
      try {
        fs.rmSync(path.join(dir, id + '.eml'), { force: true });
      } catch {}
      removed++;
    }
    if (keep.seen || keep.flagged || keep.needsReply) keep.flagTs = keep.flagTs || Date.now();
  }
  return removed;
}

async function pop3RefreshInto(account, dir, index, limit = POP3_FETCH_BATCH) {
  // 他のPCから同期済みの既読・★・↩(まだ取り込んでいなかったメール分)
  const pendingPath = path.join(dir, 'pending-flags.json');
  let pending = {};
  try {
    pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
  } catch {}
  let pendingDirty = false;
  let imported = 0;
  let remaining = 0;
  let deduped = 0;
  await withPop3(account, async (client) => {
    const list = await client.uidl();
    const serverUidls = new Set(list.map((e) => e.uid));
    // 以前の二重取り込みを片付ける(識別子の付け替え後の1回目に効く)
    deduped = dedupePop3Index(index, dir, serverUidls);
    // 取り込み済みかどうかは「識別子を知っているか」で見る(キー名に頼らない)
    const known = new Set(Object.values(index).map((m) => m.uidl).filter(Boolean));
    const byDup = new Map();
    for (const [id, m] of Object.entries(index)) {
      const k = pop3DupKey(m);
      if (k) byDup.set(k, id);
    }
    // 新しい順に limit 件まで取り込む。積み残しは裏取り込み・次回の受信で順に
    const missing = list.filter((e) => !known.has(e.uid));
    const fresh = missing.slice(-limit).reverse(); // 新しいメールから先に
    remaining = missing.length - fresh.length;
    const metaOf = (parsed) => ({
      messageId: parsed.messageId || '',
      subject: parsed.subject || '(件名なし)',
      from: parsed.from?.text || '',
      to: parsed.to?.text || '',
      date: (parsed.date || new Date()).toISOString(),
    });
    let topSupported = byDup.size > 0; // 手元に何も無ければヘッダーだけ見ても意味がない
    for (const e of fresh) {
      // まずヘッダーだけ取り、既に持っているメール(識別子が変わっただけ)なら本文を落とさない。
      // サーバー側でメールボックスが作り直されたとき、全件を取り直して何分も待たせないため
      if (topSupported) {
        try {
          const head = await client.top(e.num, 0);
          const meta = metaOf(await simpleParser(head));
          const dupId = byDup.get(pop3DupKey(meta));
          if (dupId && index[dupId]) {
            index[dupId].uidl = e.uid;
            if (!index[dupId].messageId) index[dupId].messageId = meta.messageId;
            known.add(e.uid);
            deduped++;
            continue;
          }
        } catch {
          topSupported = false; // TOP に対応していないサーバー。本文ごと取る
        }
      }
      const raw = await client.retr(e.num);
      const parsed = await simpleParser(raw);
      const meta = metaOf(parsed);
      // 同じメールを既に持っている(識別子だけ変わった)なら、識別子を付け替えて終わり
      const dupId = byDup.get(pop3DupKey(meta));
      if (dupId && index[dupId]) {
        index[dupId].uidl = e.uid;
        if (!index[dupId].messageId) index[dupId].messageId = meta.messageId;
        known.add(e.uid);
        deduped++;
        continue;
      }
      const id = md5(e.uid);
      fs.writeFileSync(path.join(dir, id + '.eml'), raw);
      index[id] = {
        uidl: e.uid,
        seen: false,
        ...meta,
        hasAttachment: (parsed.attachments || []).length > 0,
      };
      pop3TextCacheSet(account.id, id, pop3SearchTextFromParsed(parsed)); // 本文検索用
      byDup.set(pop3DupKey(meta), id);
      known.add(e.uid);
      const p = pending[e.uid];
      if (p) {
        index[id].seen = Boolean(p.seen);
        index[id].flagged = Boolean(p.flagged);
        index[id].needsReply = Boolean(p.needsReply);
        index[id].flagTs = p.ts || 0;
        delete pending[e.uid];
        pendingDirty = true;
      }
      imported++;
    }
  });
  if (pendingDirty) fs.writeFileSync(pendingPath, JSON.stringify(pending));
  if (imported) sweepPop3Index(index); // 迷惑メールの設定に当てはまるものは、一覧に出す前に移す
  pop3TextCacheFlush(account.id);
  if (deduped > 0) {
    console.log(`POP3: 同じメールの二重取り込みを ${deduped} 件片付けました (${account.email})`);
  }
  // 旧バージョンで取り込んだ分の添付有無を補完
  for (const [id, m] of Object.entries(index)) {
    if (m.hasAttachment !== undefined) continue;
    try {
      const parsed = await simpleParser(fs.readFileSync(path.join(dir, id + '.eml')));
      m.hasAttachment = (parsed.attachments || []).length > 0;
    } catch {
      m.hasAttachment = false;
    }
  }
  return { imported, remaining, deduped };
}

function addressToText(addr) {
  if (!addr || !addr.length) return '';
  return addr
    .map((a) => (a.name ? `${a.name} <${a.address}>` : a.address))
    .join(', ');
}

// ---- Thunderbird インポート: prefs.js の解析 ----

function parsePrefsValue(raw) {
  if (raw.startsWith('"')) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw.slice(1, -1);
    }
  }
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return Number(raw);
}

function parsePrefs(text) {
  const prefs = {};
  const re = /user_pref\(\s*"([^"]+)"\s*,\s*("(?:[^"\\]|\\.)*"|-?\d+|true|false)\s*\)/g;
  let m;
  while ((m = re.exec(text))) prefs[m[1]] = parsePrefsValue(m[2]);

  const accountIds = String(prefs['mail.accountmanager.accounts'] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const accounts = [];
  let skipped = 0;

  for (const accId of accountIds) {
    const serverKey = prefs[`mail.account.${accId}.server`];
    if (!serverKey) continue;
    const type = prefs[`mail.server.${serverKey}.type`];
    if (type !== 'imap') {
      // POP3 / ローカルフォルダ / RSS などは対象外
      if (type === 'pop3') skipped++;
      continue;
    }

    const identityKey = String(prefs[`mail.account.${accId}.identities`] || '')
      .split(',')[0]
      .trim();
    const email = prefs[`mail.identity.${identityKey}.useremail`] || '';
    const fullName = prefs[`mail.identity.${identityKey}.fullName`] || '';

    const imapHost = prefs[`mail.server.${serverKey}.hostname`];
    if (!imapHost) continue;
    const socketType = prefs[`mail.server.${serverKey}.socketType`];
    const imapSecure = socketType === undefined ? true : socketType === 3;
    const imapPort =
      Number(prefs[`mail.server.${serverKey}.port`]) || (imapSecure ? 993 : 143);
    const user = prefs[`mail.server.${serverKey}.userName`] || email;

    // 対応する SMTP サーバー(identity 指定 → デフォルト → 最初の定義の順)
    let smtpKey =
      prefs[`mail.identity.${identityKey}.smtpServer`] ||
      prefs['mail.smtp.defaultserver'];
    if (!smtpKey || !prefs[`mail.smtpserver.${smtpKey}.hostname`]) {
      const anyKey = Object.keys(prefs).find((k) =>
        /^mail\.smtpserver\.smtp\d+\.hostname$/.test(k)
      );
      smtpKey = anyKey ? anyKey.split('.')[2] : null;
    }
    let smtp = null;
    if (smtpKey && prefs[`mail.smtpserver.${smtpKey}.hostname`]) {
      const trySsl = prefs[`mail.smtpserver.${smtpKey}.try_ssl`];
      const smtpPort =
        Number(prefs[`mail.smtpserver.${smtpKey}.port`]) ||
        (trySsl === 3 ? 465 : 587);
      smtp = {
        host: prefs[`mail.smtpserver.${smtpKey}.hostname`],
        port: smtpPort,
        secure: trySsl === 3 || smtpPort === 465,
      };
    }
    if (!smtp) continue;

    accounts.push({
      name: fullName || prefs[`mail.server.${serverKey}.name`] || email || user,
      email: email || user,
      user,
      imap: { host: imapHost, port: imapPort, secure: imapSecure },
      smtp,
    });
  }

  return { accounts, skipped };
}

// ---- Thunderbird インポート: アドレス帳の解析 ----

let sqlJsPromise = null;
function getSqlJs() {
  if (!sqlJsPromise) {
    sqlJsPromise = initSqlJs({
      locateFile: (f) => path.join(__dirname, 'node_modules/sql.js/dist', f),
    });
  }
  return sqlJsPromise;
}

function unfoldLines(text) {
  return text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '');
}

function parseVCard(vcard) {
  const contacts = [];
  let name = '';
  const emails = [];
  for (const line of unfoldLines(vcard).split('\n')) {
    let m = line.match(/^FN(?:;[^:]*)?:(.+)$/i);
    if (m) name = m[1].trim();
    m = line.match(/^EMAIL(?:;[^:]*)?:(.+)$/i);
    if (m) emails.push(m[1].trim());
  }
  for (const email of emails) contacts.push({ name, email });
  return contacts;
}

// 姓と名から表示名を作る。日本語などは「姓 名」、英字だけなら「名 姓」
function joinPersonName(last, first) {
  const l = String(last || '').trim();
  const f = String(first || '').trim();
  if (!l || !f) return l || f;
  return /[^\x00-\x7f]/.test(l + f) ? `${l} ${f}` : `${f} ${l}`;
}

// vCard ファイル(.vcf)。Google コンタクトや iPhone の連絡先から書き出したもの(1 ファイルに何人も入っている)。
// 1 人に複数のメールアドレスがあれば、それぞれを連絡先にする。グループ(CATEGORIES)とメモ(NOTE)も取り込む
function parseVCards(text) {
  const contacts = [];
  const unescape = (v) => v.replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1').trim();
  const decodeQp = (v, charset) => {
    const bytes = [];
    const str = v.replace(/=\r?\n/g, '');
    for (let i = 0; i < str.length; i++) {
      if (str[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(str.slice(i + 1, i + 3))) {
        bytes.push(parseInt(str.slice(i + 1, i + 3), 16));
        i += 2;
      } else bytes.push(...Buffer.from(str[i], 'utf8'));
    }
    try {
      return new TextDecoder(/shift|sjis|932/i.test(charset || '') ? 'shift_jis' : 'utf-8').decode(Buffer.from(bytes));
    } catch {
      return Buffer.from(bytes).toString('utf8');
    }
  };
  // 折り返し(次の行が空白で始まる)と、quoted-printable の行末 = による継続をつなぐ
  const lines = unfoldLines(text).replace(/=\n(?=\S)/g, '').split('\n');
  let card = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^BEGIN:VCARD$/i.test(line)) {
      card = { fn: '', n: '', org: '', emails: [], tags: [], memo: '' };
      continue;
    }
    if (/^END:VCARD$/i.test(line)) {
      if (card) {
        const name = card.fn || card.n || card.org;
        for (const email of card.emails) contacts.push({ name, email, tags: card.tags, memo: card.memo });
      }
      card = null;
      continue;
    }
    if (!card) continue;
    // 例: item1.EMAIL;TYPE=INTERNET:taro@example.com(「item1.」のようなまとまりの名前が付くことがある)
    const m = line.match(/^(?:[\w-]+\.)?([A-Za-z-]+)((?:;[^:]*)?):(.*)$/);
    if (!m) continue;
    const prop = m[1].toUpperCase();
    const params = m[2] || '';
    let value = m[3];
    if (/QUOTED-PRINTABLE/i.test(params)) value = decodeQp(value, (params.match(/CHARSET=([^;:]+)/i) || [])[1]);
    if (prop === 'FN') card.fn = unescape(value);
    else if (prop === 'N') {
      const [family, given] = value.split(';').map(unescape);
      card.n = joinPersonName(family, given);
    } else if (prop === 'ORG') card.org = unescape(value.split(';')[0] || '');
    else if (prop === 'EMAIL') {
      const email = unescape(value);
      if (email.includes('@')) card.emails.push(email);
    } else if (prop === 'CATEGORIES') card.tags.push(...value.split(',').map(unescape).filter((t) => t && !/^\*?\s*mycontacts$/i.test(t)));
    else if (prop === 'NOTE') card.memo = unescape(value).slice(0, 2000);
  }
  return contacts;
}

// Thunderbird 78+ の abook.sqlite / history.sqlite(properties テーブル)
async function parseAbookSqlite(buffer) {
  const SQL = await getSqlJs();
  const contacts = [];
  let db;
  try {
    db = new SQL.Database(new Uint8Array(buffer));
    const res = db.exec('SELECT card, name, value FROM properties');
    if (!res.length) return contacts;
    const cards = new Map();
    for (const [card, name, value] of res[0].values) {
      if (!cards.has(card)) cards.set(card, {});
      cards.get(card)[name] = value;
    }
    for (const props of cards.values()) {
      if (props._vCard) {
        // TB 102+ は vCard 形式で保存
        contacts.push(...parseVCard(props._vCard));
        continue;
      }
      const name =
        props.DisplayName ||
        [props.FirstName, props.LastName].filter(Boolean).join(' ');
      for (const email of [props.PrimaryEmail, props.SecondEmail].filter(Boolean)) {
        contacts.push({ name, email });
      }
    }
  } finally {
    if (db) db.close();
  }
  return contacts;
}

// Thunderbird の LDIF エクスポート
function parseLdif(text) {
  const contacts = [];
  for (const block of unfoldLines(text).split(/\n\s*\n/)) {
    let name = '';
    const emails = [];
    for (const line of block.split('\n')) {
      const m = line.match(/^(\w[\w-]*)(::?)\s*(.*)$/);
      if (!m) continue;
      const [, attr, sep, rawValue] = m;
      const value =
        sep === '::' ? Buffer.from(rawValue, 'base64').toString('utf8') : rawValue;
      const key = attr.toLowerCase();
      if (key === 'mail' || key === 'mozillasecondemail') emails.push(value.trim());
      if ((key === 'cn' || key === 'displayname') && !name) name = value.trim();
    }
    for (const email of emails) contacts.push({ name, email });
  }
  return contacts;
}

// テキストファイルの文字コード判定つきデコード。
// 日本語環境の CSV は UTF-8 のほか Shift_JIS(Excel 経由など)のことが多い。
function decodeTextBuffer(buf) {
  try {
    // UTF-8 として不正なバイト列があれば例外 → Shift_JIS とみなす
    return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^\uFEFF/, '');
  } catch {}
  try {
    return new TextDecoder('shift_jis').decode(buf);
  } catch {}
  return buf.toString('utf8').replace(/^\uFEFF/, '');
}

// Thunderbird / Outlook / Excel の CSV エクスポート
// 引用符内の改行・カンマ・"" エスケープに対応した行分割
function parseCsvRecords(text, delim) {
  const rows = [];
  let row = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(cur);
      cur = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cur);
      cur = '';
      if (row.some((c) => c.trim())) rows.push(row);
      row = [];
    } else {
      cur += ch;
    }
  }
  row.push(cur);
  if (row.some((c) => c.trim())) rows.push(row);
  return rows;
}

function parseCsv(text) {
  text = text.replace(/^\uFEFF/, '');
  // 区切り文字の自動判定(Thunderbird は「タブ区切り」でも書き出せる)
  const delim = [',', '\t', ';']
    .map((d) => ({ d, cols: parseCsvRecords(text, d)[0]?.length || 0 }))
    .sort((a, b) => b.cols - a.cols)[0].d;
  const rows = parseCsvRecords(text, delim);
  if (!rows.length) return [];

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const col = (re) => headers.findIndex((h) => re.test(h));
  const cols = (re) => headers.map((h, i) => (re.test(h) ? i : -1)).filter((i) => i !== -1);
  // メールアドレスの列。1 人に何個もあることがある:
  //   Google コンタクト: 「E-mail 1 - Value」「E-mail 2 - Value」…(隣の「E-mail 1 - Label」は種類なので読まない)
  //   Outlook 形式:      「E-mail Address」「E-mail 2 Address」…
  let emailCols = cols(/^e-?mail \d+ - value$/);
  if (!emailCols.length) emailCols = cols(/^e-?mail( \d+)? address$/);
  if (!emailCols.length) {
    const one = col(/primary e-?mail|^e-?mail|メール/);
    if (one !== -1) emailCols = [one, ...cols(/^secondary e-?mail$/)];
  }
  const nameCol = col(/^name$|display name|表示名/);
  const firstCol = col(/^first name$|^given name$|^名$/);
  const lastCol = col(/^last name$|^family name$|^姓$/);
  const orgCol = col(/^organization name$|^organization 1 - name$|^company$|^会社名?$/);
  const labelCol = col(/^labels$|^group membership$|^categories$/); // Google のラベル(グループ)
  const noteCol = col(/^notes$|^メモ$/);

  // 見出しから見つからないとき(想定外の言語・文字化けなど)は
  // 「@ を含むセルが最も多い列」をメールアドレス列とみなす
  let dataRows = rows.slice(1);
  if (!emailCols.length) {
    const counts = new Map();
    for (const row of rows) {
      row.forEach((cell, i) => {
        if (cell.includes('@')) counts.set(i, (counts.get(i) || 0) + 1);
      });
    }
    if (!counts.size) return [];
    emailCols = [[...counts.entries()].sort((a, b) => b[1] - a[1])[0][0]];
    // 見出し行自体がデータ(見出しなしCSV)の場合は取り込み対象に含める
    if ((rows[0][emailCols[0]] || '').includes('@')) dataRows = rows;
  }

  const cell = (cells, i) => (i !== -1 ? (cells[i] || '').trim() : '');
  const contacts = [];
  for (const cells of dataRows) {
    // 1 つのセルに複数入っていることもある(Google は「 ::: 」で区切る)
    const emails = emailCols
      .flatMap((i) => (cells[i] || '').split(/\s*:::\s*/))
      .map((e) => e.trim())
      .filter((e) => e.includes('@'));
    if (!emails.length) continue;
    const name = cell(cells, nameCol) || joinPersonName(cell(cells, lastCol), cell(cells, firstCol)) || cell(cells, orgCol);
    // ラベルのうち「* myContacts」のような Google の決まりもの(* で始まる)は取り込まない
    const tags = cell(cells, labelCol)
      .split(/\s*:::\s*|\s*;\s*/)
      .map((t) => t.trim())
      .filter((t) => t && !t.startsWith('*'));
    const memo = cell(cells, noteCol).slice(0, 2000);
    for (const email of emails) contacts.push({ name, email, tags, memo });
  }
  return contacts;
}

// ---- Thunderbird プロファイルの自動検出 ----

function thunderbirdBaseDirs() {
  const home = os.homedir();
  const dirs = [
    path.join(home, '.thunderbird'),
    path.join(home, '.icedove'),
    path.join(home, 'snap/thunderbird/common/.thunderbird'),
    path.join(home, '.var/app/org.mozilla.Thunderbird/.thunderbird'),
    path.join(home, 'Library/Thunderbird'), // macOS
  ];
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'Thunderbird')); // Windows
  return dirs.filter((d) => {
    try {
      return fs.statSync(d).isDirectory();
    } catch {
      return false;
    }
  });
}

function findProfileDirs() {
  const profiles = [];
  for (const base of thunderbirdBaseDirs()) {
    const ini = path.join(base, 'profiles.ini');
    let found = false;
    try {
      const text = fs.readFileSync(ini, 'utf8');
      let section = null;
      let cur = {};
      const flush = () => {
        if (section && /^Profile/i.test(section) && cur.Path) {
          const dir =
            cur.IsRelative === '0' ? cur.Path : path.join(base, cur.Path);
          profiles.push({ dir, name: cur.Name || path.basename(dir) });
          found = true;
        }
      };
      for (const line of text.split(/\r?\n/)) {
        const sec = line.match(/^\[(.+)\]$/);
        if (sec) {
          flush();
          section = sec[1];
          cur = {};
          continue;
        }
        const kv = line.match(/^(\w+)=(.*)$/);
        if (kv) cur[kv[1]] = kv[2];
      }
      flush();
    } catch {
      // profiles.ini が無い場合は prefs.js を持つサブディレクトリを探す
    }
    if (!found) {
      try {
        for (const entry of fs.readdirSync(base)) {
          const dir = path.join(base, entry);
          if (fs.existsSync(path.join(dir, 'prefs.js'))) {
            profiles.push({ dir, name: entry });
          }
        }
      } catch {}
    }
  }
  // 実在するものだけ・重複除去
  const seen = new Set();
  return profiles.filter((p) => {
    if (seen.has(p.dir) || !fs.existsSync(path.join(p.dir, 'prefs.js'))) return false;
    seen.add(p.dir);
    return true;
  });
}

function abookFilesIn(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => /^(abook|history).*\.sqlite$/.test(f))
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

// ---- インポートの共通処理 ----

function importAccounts(parsedAccounts) {
  const config = loadConfig();
  let added = 0;
  for (const acc of parsedAccounts) {
    const exists = config.accounts.some(
      (a) => a.user === acc.user && a.imap.host === acc.imap.host
    );
    if (exists) continue;
    config.accounts.push({ id: crypto.randomUUID(), pass: '', ...acc });
    added++;
  }
  saveConfig(config);
  if (added > 0) markSync('accounts');
  return added;
}

// 取り込んだ連絡先をアドレス帳に足す。戻り値は新しく足した件数。
// すでにある連絡先(同じメールアドレス)は重ねて作らず、グループ(タグ)だけ足す。名前が空だった(アドレスのまま)なら
// 名前も入れる。stats.updated に、そうして書き足した件数を入れる
function importContacts(parsedContacts, stats = {}) {
  const contacts = loadContacts();
  const byEmail = new Map(contacts.map((c) => [c.email.toLowerCase(), c]));
  let added = 0;
  const updated = new Set();
  for (const c of parsedContacts) {
    const email = (c.email || '').trim();
    if (!email || !email.includes('@')) continue;
    const key = email.toLowerCase();
    const name = (c.name || '').trim();
    const tags = normalizeTags(c.tags);
    const memo = String(c.memo || '').trim();
    const existing = byEmail.get(key);
    if (existing) {
      let changed = false;
      const merged = normalizeTags([...(existing.tags || []), ...tags]);
      if (merged.length !== (existing.tags || []).length) {
        existing.tags = merged;
        changed = true;
      }
      if (name && (!existing.name || existing.name === existing.email)) {
        existing.name = name;
        changed = true;
      }
      if (memo && !existing.memo) {
        existing.memo = memo;
        changed = true;
      }
      if (changed) {
        existing.updatedAt = Date.now();
        if (!existing.importedNow) updated.add(key);
      }
      continue;
    }
    const contact = { id: crypto.randomUUID(), name: name || email, email, tags, memo, updatedAt: Date.now(), importedNow: true };
    contacts.push(contact);
    byEmail.set(key, contact);
    added++;
  }
  for (const c of contacts) delete c.importedNow;
  stats.updated = updated.size;
  contacts.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  saveContacts(contacts);
  if (added > 0 || updated.size > 0) markSync('contacts');
  return added;
}

// ---- AI 返信アシスト (Claude API) ----

const AI_MODEL = 'claude-opus-5-6';
// 職員用の版(org-presets.json がある版)では、AI の機能を画面に出さず、呼び出しも受け付けない。
// 使えるようにするときは、org-presets.json の先頭の設定に "ai": true を足す
const aiAvailable = () => (IS_STAFF_EDITION ? ORG_PRESETS[0]?.ai === true : ORG_PRESETS[0]?.ai !== false);
const aiOff = (res) => res.status(403).json({ error: 'この版では AI の機能を使いません', code: 'AI_OFF' });
// このモデルは必ず考えてから書く。考える分も max_tokens に数えられるので、上限は書く長さより広く取る。
// 安全判定で断られたときは、同じ依頼の中で別のモデルが引き継ぐ(fallbacks)
const askClaude = (client, { effort, ...body }) =>
  client.beta.messages.create({
    model: AI_MODEL,
    output_config: { effort },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    ...body,
  });
const AI_PATTERN_LIMIT = 3; // 返信パターンは 3 種類まで(名前と指示文は自由に変更できる)

// 初期の返信パターン(あくまで初期値。名前・指示文ともAI設定画面で自由に編集・追加・削除できる)
// 以前の院内用の指示文。硬すぎるという声を受けて書き換えたため、
// 保存済み・同期済みの設定がこの文のままなら新しい文に読み替える
// (自分で書き換えた指示文はそのまま尊重する)
const OLD_INTERNAL_INSTRUCTION =
  '院内の同僚・他部署のスタッフ宛の返信です。過度にかしこまらず、簡潔で要点がすぐ伝わる文面にしてください。冒頭は「お疲れ様です。」で始めてください。';

const DEFAULT_AI_PATTERNS = [
  {
    id: 'internal',
    label: '院内用',
    instruction:
      '院内の同僚・他部署のスタッフ宛です。同僚同士の会話に近い、フランクで親しみやすい文面にしてください。' +
      '冒頭は「お疲れ様です。」。です・ます調は保ちつつ、「〜いたします」「〜させていただきます」のような堅い謙譲表現や、' +
      '「ご多忙のところ恐れ入りますが」「何卒」などの定型的なビジネス文句は使わず、短い文で要点だけを伝えてください。' +
      '結びは「よろしくお願いします。」程度で軽く。',
  },
  {
    id: 'external',
    label: '外部用',
    instruction:
      '院外の取引先・関係機関宛の返信です。「いつもお世話になっております。」で始まる丁寧なビジネス敬語で、失礼のない文面にしてください。',
  },
];

function getAiSettings() {
  const config = loadConfig();
  const ai = config.ai || {};
  return {
    apiKey: ai.apiKey || process.env.ANTHROPIC_API_KEY || '',
    patterns: (Array.isArray(ai.patterns) && ai.patterns.length
      ? ai.patterns
      : DEFAULT_AI_PATTERNS
    ).map((p) =>
      p.instruction === OLD_INTERNAL_INSTRUCTION
        ? { ...p, instruction: DEFAULT_AI_PATTERNS[0].instruction }
        : p
    ),
  };
}

// APIキーは返さない
app.get('/api/ai/config', (req, res) => {
  if (!aiAvailable()) return res.json({ available: false, configured: false, patterns: [], patternLimit: AI_PATTERN_LIMIT });
  const ai = getAiSettings();
  res.json({ available: true, configured: Boolean(ai.apiKey), model: AI_MODEL, patterns: ai.patterns, patternLimit: AI_PATTERN_LIMIT });
});

app.post('/api/ai/config', (req, res) => {
  if (!aiAvailable()) return aiOff(res);
  const { apiKey, patterns } = req.body || {};
  const config = loadConfig();
  if (!config.ai) config.ai = {};
  if (apiKey) config.ai.apiKey = apiKey.trim();
  if (Array.isArray(patterns)) {
    const cleaned = patterns
      .map((p) => ({
        id: p.id || crypto.randomUUID(),
        label: String(p.label || '').trim(),
        instruction: String(p.instruction || '').trim(),
      }))
      .filter((p) => p.label && p.instruction)
      .slice(0, AI_PATTERN_LIMIT); // 画面のボタンに収まる数(3 種類まで)
    if (!cleaned.length) {
      return res.status(400).json({ error: '返信パターンを1つ以上設定してください' });
    }
    config.ai.patterns = cleaned;
  }
  saveConfig(config);
  if (Array.isArray(patterns)) markSync('ai');
  const ai = getAiSettings();
  res.json({ ok: true, configured: Boolean(ai.apiKey), patterns: ai.patterns });
});

// 返信下書きの生成
const { checkOwnName, nameLines } = require('./lib/ai-names');
app.post('/api/ai/reply', async (req, res) => {
  if (!aiAvailable()) return aiOff(res);
  const { original, patternId, instructions, senderName, signature, wantSubject, recipientLine } =
    req.body || {};
  const ai = getAiSettings();
  if (!ai.apiKey) {
    return res
      .status(400)
      .json({ error: 'Claude APIキーが未設定です。「AI設定」から入力してください', code: 'NO_API_KEY' });
  }
  const pattern = ai.patterns.find((p) => p.id === patternId) || ai.patterns[0];

  const system = [
    'あなたは日本語のメール返信を下書きするアシスタントです。',
    wantSubject
      ? '出力の1行目は「件名: 〜」として簡潔な件名(20文字前後)を書き、空行を1つ挟んでから本文を書いてください。それ以外の前置き・説明・記号による装飾は一切含めないでください。'
      : '出力はメール本文のみとし、件名・前置き・説明・記号による装飾は一切含めないでください。',
    '差出人(メールを書く本人)のアカウントの表示名は「' + (senderName || '') + '」です。末尾は「よろしくお願いいたします。」等の簡単な結びで終えてください。',
    nameLines(signature).length ? '差出人の署名にある名前・所属: 「' + nameLines(signature).join(' / ') + '」' : '',
    '',
    '## 名前の書き方(必ず守ること)',
    '- 差出人の名前や所属を本文に書くときは、上の表示名か署名にある文字を、一字一句そのまま写す。',
    '  読みが同じ別の漢字にしない。メールアドレスやローマ字・読みから漢字を推測しない。',
    '- 氏名が上に書かれていなければ、氏名は書かない(分かっている姓や所属だけにする)。',
    '- 元のメールの中で差出人の名前が違う字で書かれていても、上の表記を使う。',
    '- 相手やほかの人の名前・組織名も、元のメール・宛名・追加指示にある文字をそのまま写す。',
    '',
    recipientLine
      ? '本文の書き出しは宛名「' + recipientLine + '」をそのまま書き、その後に挨拶を続けてください。'
      : '',
    '署名ブロック(氏名・所属・連絡先の羅列)は含めないでください。アプリ側で自動挿入されます。',
    '',
    '## 敬語のルール(必ず守ること)',
    '敬語の「向き」を絶対に間違えないでください。',
    '- 自分(差出人)や自分の組織の行動に尊敬語を使わない。謙譲語で書く。',
    '- 自分側の行動のうち、相手に向かう行為(連絡・報告・案内・送付・回答など)だけは',
    '  「ご連絡いたします」「お送りいたします」のように ご/お を付けてよい。',
    '- 相手に向かわない自己完結の行為(準備・確認・検討・手配・調整など)には ご/お を付けない。',
    '  誤「こちらでご準備いたします」→ 正「こちらで準備いたします」',
    '  誤「日程をご調整の上、ご確認させていただきます」→ 正「日程を調整の上、確認いたします」',
    '- 相手の行動には尊敬語を使う。「ご確認ください」「お越しいただけますでしょうか」など。',
    '- 「させていただく」を多用しない。基本は「いたします」。',
    '- 二重敬語を使わない。誤「おっしゃられる」「ご覧になられる」「伺わせていただきます」。',
    '- ただし、下のトーン指定が院内向け・フランク・くだけた文面を求めている場合は、',
    '  上の敬語ルールより「自然で親しみやすい丁寧語(です・ます)」を優先し、謙譲語や定型句を使わない。',
    '',
    '## 返信のトーン・スタイル指定',
    pattern.instruction,
    instructions ? '\n## ユーザーからの追加指示\n' + instructions : '',
  ].join('\n');

  const userContent = original?.text
    ? [
        '以下のメールへの返信を下書きしてください。',
        '',
        `差出人: ${original.from || ''}`,
        `件名: ${original.subject || ''}`,
        `日時: ${original.date || ''}`,
        '--- 本文 ---',
        original.text,
      ].join('\n')
    : '新規メールの本文を下書きしてください。内容は追加指示に従ってください。';

  const client = new Anthropic({ apiKey: ai.apiKey });
  try {
    const response = await askClaude(client, {
      effort: 'medium',
      max_tokens: 16000,
      system,
      messages: [{ role: 'user', content: userContent }],
    });
    if (response.stop_reason === 'refusal') {
      return res.status(400).json({ error: 'AIがこの内容の生成を拒否しました' });
    }
    // 途中で切れた文面を、書き終わったものとして渡さない
    if (response.stop_reason === 'max_tokens') {
      return res.status(502).json({ error: '文章が長くなりすぎて途中で切れました。追加の指示で短くするよう伝えて、もう一度お試しください' });
    }
    let draft = response.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (!draft) return res.status(500).json({ error: '下書きを生成できませんでした' });
    // 件名も頼んだ場合: 1行目の「件名: 〜」を取り出して本文と分ける
    let subject;
    if (wantSubject) {
      const m = draft.match(/^件名[::]\s*(.+)\s*\n+/);
      if (m) {
        subject = m[1].trim();
        draft = draft.slice(m[0].length).trim();
      }
    }
    // 自分の名前が、読みの同じ別の漢字などになっていないかを確かめる
    const names = checkOwnName(draft, {
      senderName,
      signature,
      source: [original?.from, original?.subject, original?.text, instructions, recipientLine].filter(Boolean).join('\n'),
    });
    res.json({ draft: names.draft, subject, pattern: pattern.label, nameFixed: names.fixed, nameDoubtful: names.doubtful });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) {
      return res.status(400).json({ error: 'Claude APIキーが無効です。「AI設定」を確認してください' });
    }
    if (err instanceof Anthropic.RateLimitError) {
      return res.status(429).json({ error: 'Claude APIのレート制限に達しました。少し待ってから再試行してください' });
    }
    if (err instanceof Anthropic.APIError) {
      return res.status(502).json({ error: `Claude APIエラー: ${err.message}` });
    }
    return res.status(502).json({ error: `Claude APIに接続できませんでした: ${err.message}` });
  }
});

// 件名だけの提案(送信時に件名が空だったとき、本文から考えて人間に確認してもらう)
app.post('/api/ai/subject', async (req, res) => {
  if (!aiAvailable()) return aiOff(res);
  const { text, to } = req.body || {};
  const ai = getAiSettings();
  if (!ai.apiKey) return res.status(400).json({ error: 'Claude APIキーが未設定です', code: 'NO_API_KEY' });
  if (!String(text || '').trim()) return res.status(400).json({ error: '本文がありません' });
  const client = new Anthropic({ apiKey: ai.apiKey });
  try {
    const response = await askClaude(client, {
      effort: 'low',
      max_tokens: 4000,
      system:
        'あなたは日本語のメールの件名を考えるアシスタントです。' +
        '与えられた本文にふさわしい簡潔な件名(20文字前後)を、件名だけを1行で出力してください。' +
        '「件名:」などの前置き・引用符・説明は付けないでください。',
      messages: [
        {
          role: 'user',
          content: `宛先: ${to || ''}\n--- 本文 ---\n${String(text).slice(0, 4000)}`,
        },
      ],
    });
    const subject = response.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .split(/\r?\n/)[0]
      .replace(/^件名[::]\s*/, '')
      .replace(/^["「『]|["」』]$/g, '')
      .trim();
    if (!subject) return res.status(500).json({ error: '件名を考えられませんでした' });
    res.json({ subject });
  } catch (err) {
    return res.status(502).json({ error: `Claude APIエラー: ${err.message}` });
  }
});

// ---- 設定の自動同期(IMAPサーバー上の専用フォルダに保存) ----
//
// アドレス帳(グループ含む)・署名・AI返信パターンを、最初のアカウントの
// IMAPサーバー上の SimpleSyncMail フォルダに JSON で保存する。
// 各PCは起動時+定期的に取り込むため、全PCで自動的に同じ設定になる。
// セクションごとのタイムスタンプで「新しい方が勝つ」方式(パスワードや
// APIキーなどの秘密情報は同期しない)。

const SYNC_MAILBOX = process.env.SYNC_MAILBOX || 'SimpleSyncMail';
// 同期データの件名。以前の英語件名(v1)は Gmail に迷惑メール扱いされやすかったため、
// 日本語の説明つきの件名に変更。取り込みは新旧どちらの件名でも受け付ける
const SYNC_SUBJECT_LEGACY = 'simple-sync-mail-settings-v1';
const SYNC_SUBJECT = '[シンプル同期メール] 設定データ(自動同期用・削除しないでください)';
// サーバーによってはエンコードされた件名の折り返し位置で空白が入ることがあるため、
// 空白を除いた前方一致で判定する
// 同期の状況(設定画面で確認できるようにする。他のPCの既読が届かない等の切り分け用)
const syncStatus = {
  lastPullAt: 0, // 直近の取り込みが終わった時刻
  pullStartedAt: 0, // 進行中(または直近)の取り込みを始めた時刻
  pullRunning: false,
  pullStage: '', // いまどの段階か(途中で止まっているときの切り分け用)
  lastPullVia: [],
  lastPullErrors: [],
  lastApplied: null, // 直近の取り込みで反映した内容(件数)
  remote: null, // 取り込んだ同期データの保存日時・保存元PC
  lastPushAt: 0,
  lastPushError: '',
  lastPushSkipped: false, // 内容が変わらないので送信を省略した
};

const setSyncStage = (stage) => {
  if (syncStatus.pullRunning) syncStatus.pullStage = stage; // 送信側の段階は記録しない
};

// 中身の比較用(キーの並びに左右されない文字列にする)
function canonicalJson(v) {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  if (v && typeof v === 'object') {
    return (
      '{' +
      Object.keys(v)
        .sort()
        .filter((k) => v[k] !== undefined)
        .map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(v);
}

const isSyncSubject = (subj) =>
  subj === SYNC_SUBJECT_LEGACY ||
  String(subj || '').replace(/\s+/g, '').startsWith('[シンプル同期メール]設定データ');

// サーバー上の特別なフォルダ(ゴミ箱・迷惑メール)を見つける
async function findSpecialBox(client, specialUse) {
  try {
    const boxes = await client.list();
    return boxes.find((b) => b.specialUse === specialUse)?.path || null;
  } catch {
    return null;
  }
}
const SYNC_INTERVAL_MS = Number(process.env.SYNC_INTERVAL_MS) || 5 * 60 * 1000;

function getSyncStamps(config) {
  return {
    contacts: 0,
    ai: 0,
    signatures: 0,
    accounts: 0,
    pop3: 0,
    passwords: 0,
    oauth: 0,
    ...(config.syncStamps || {}),
  };
}

// アカウント定義(パスワード以外)の同期用ヘルパー
function accountSyncKey(a) {
  return String(a.email || a.user || '').toLowerCase();
}

function accountDefs(config) {
  return config.accounts.map((a) => ({
    name: a.name || '',
    email: a.email || a.user,
    user: a.user,
    type: a.type || 'imap',
    auth: a.auth === 'oauth' ? 'oauth' : 'password',
    ...(OAUTH_PROVIDERS.includes(a.oauthProvider) ? { oauthProvider: a.oauthProvider } : {}),
    avatarColor: a.avatarColor || '',
    avatarText: a.avatarText || '',
    imap: { host: a.imap.host, port: a.imap.port, secure: a.imap.secure !== false },
    smtp: { host: a.smtp.host, port: a.smtp.port, secure: a.smtp.secure !== false },
  }));
}

// ---- POP3 の既読・★・↩の同期 ----
// POP3 はサーバーに既読を保存できない(仕様)ため、設定同期の文書に
// 「アカウント × サーバー上のメールID(UIDL)」単位で載せて他のPCへ引き継ぐ。
// メール1通ごとに「最後に変更した時刻」が新しい方を採用する

function pop3StateLocal(config) {
  const out = {};
  for (const a of config.accounts.filter((x) => isPop3(x))) {
    const key = accountSyncKey(a);
    if (!key) continue;
    const msgs = {};
    for (const m of Object.values(loadPop3Index(a.id))) {
      if (!m.uidl) continue; // ローカルの送信控えなどは対象外
      if (!m.flagTs && !m.seen && !m.flagged && !m.needsReply) continue; // 情報なし
      msgs[m.uidl] = {
        seen: Boolean(m.seen),
        flagged: Boolean(m.flagged),
        needsReply: Boolean(m.needsReply),
        ts: m.flagTs || 0,
      };
    }
    out[key] = msgs;
  }
  return out;
}

function mergePop3State(local, remote) {
  const out = {};
  for (const key of new Set([...Object.keys(local || {}), ...Object.keys(remote || {})])) {
    out[key] = { ...((remote || {})[key] || {}) };
    for (const [uidl, st] of Object.entries((local || {})[key] || {})) {
      const r = out[key][uidl];
      if (!r || (st.ts || 0) >= (r.ts || 0)) out[key][uidl] = st;
    }
  }
  // 文書が際限なく育たないよう、アカウントごとに新しい3000件まで
  for (const key of Object.keys(out)) {
    const entries = Object.entries(out[key]);
    if (entries.length <= 3000) continue;
    entries.sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0));
    out[key] = Object.fromEntries(entries.slice(0, 3000));
  }
  return out;
}

function pop3PendingPath(accountId) {
  return path.join(pop3Paths(accountId).dir, 'pending-flags.json');
}

// 取り込んだ同期状態をローカルの POP3 インデックスへ適用する。
// まだダウンロードしていないメール分は「保留」に置き、取り込み時に適用する
async function applyPop3State(account, remoteMsgs) {
  let changed = false;
  let applied = 0;
  let pendingAdded = 0;
  setSyncStage(`${account.email || account.user}: 受信処理の完了待ち(既読・★・↩の反映)`);
  await withPop3Index(account.id, (index) => {
    setSyncStage(`${account.email || account.user}: 既読・★・↩を反映中`);
    const byUidl = new Map(Object.values(index).map((m) => [m.uidl, m]));
    let pending = {};
    try {
      pending = JSON.parse(fs.readFileSync(pop3PendingPath(account.id), 'utf8'));
    } catch {}
    let pendingDirty = false;
    for (const [uidl, st] of Object.entries(remoteMsgs || {})) {
      const m = byUidl.get(uidl);
      // 同期機能より前に既読にした分は時刻(ts)が 0 のまま。こちらで一度も
      // 触っていないメールなら、それでも既読などを引き継ぐ(0 > 0 で弾かない)
      const marked = Boolean(st.seen || st.flagged || st.needsReply);
      if (m) {
        const untouched = !m.flagTs && !m.seen && !m.flagged && !m.needsReply;
        if ((st.ts || 0) > (m.flagTs || 0) || (untouched && marked)) {
          m.seen = Boolean(st.seen);
          m.flagged = Boolean(st.flagged);
          m.needsReply = Boolean(st.needsReply);
          m.flagTs = st.ts || 0;
          changed = true;
          applied++;
        }
      } else if ((st.ts || 0) > (pending[uidl]?.ts || 0) || (!pending[uidl] && marked)) {
        pending[uidl] = st;
        pendingDirty = true;
        pendingAdded++;
      }
    }
    if (pendingDirty) {
      fs.mkdirSync(pop3Paths(account.id).dir, { recursive: true });
      fs.writeFileSync(pop3PendingPath(account.id), JSON.stringify(pending));
      changed = true;
    }
  });
  return { changed, applied, pending: pendingAdded };
}

// ---- POP3 アカウントの下書きの同期 ----
// POP3 はサーバーに下書きフォルダを作れないので、設定同期の文書に載せて
// 他のPCと共有する。IMAP アカウントの下書きはサーバー側に本来の
// 下書きフォルダがあるため対象にしない(このPC内のみ)

function pop3AccountKeyById(config) {
  return new Map(config.accounts.filter((a) => isPop3(a)).map((a) => [a.id, accountSyncKey(a)]));
}

function draftsForSync(config) {
  const keyById = pop3AccountKeyById(config);
  const out = {};
  for (const d of loadDrafts()) {
    const key = keyById.get(d.account);
    if (!key) continue;
    (out[key] ||= []).push({ ...draftLinksForSync(d, config), account: undefined });
  }
  return out;
}

const draftTime = (d) => new Date(d?.savedAt || 0).getTime() || 0;

// 消した下書きが同期で復活しないよう、削除の記録(新しい500件まで)を持つ
function addDraftTombstone(id) {
  const config = loadConfig();
  const tombs = { ...(config.draftTombstones || {}), [id]: Date.now() };
  config.draftTombstones = capTombstones(tombs);
  saveConfig(config);
}

function capTombstones(tombs) {
  const entries = Object.entries(tombs);
  if (entries.length <= 500) return tombs;
  entries.sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(entries.slice(0, 500));
}

// ローカルとサーバーの下書きを1通ずつ突き合わせ、新しい方を残す
function mergeDraftSets(local, remote, tombs) {
  const out = {};
  for (const key of new Set([...Object.keys(local || {}), ...Object.keys(remote || {})])) {
    const byId = new Map();
    for (const d of [...((remote || {})[key] || []), ...((local || {})[key] || [])]) {
      if (!d?.id) continue;
      const cur = byId.get(d.id);
      if (!cur || draftTime(d) >= draftTime(cur)) byId.set(d.id, d);
    }
    for (const [id, d] of [...byId]) {
      if ((tombs[id] || 0) >= draftTime(d)) byId.delete(id); // 削除済み
    }
    out[key] = [...byId.values()];
  }
  return out;
}

// 取り込んだ下書きをこのPCの下書きへ反映する
function applyRemoteDrafts(config, doc) {
  const idByKey = new Map(
    config.accounts.filter((a) => isPop3(a)).map((a) => [accountSyncKey(a), a.id])
  );
  const tombs = { ...(config.draftTombstones || {}), ...(doc.draftsDeleted || {}) };
  const drafts = loadDrafts();
  let dirty = false;
  for (const [key, list] of Object.entries(doc.drafts || {})) {
    const accId = idByKey.get(key);
    if (!accId || !Array.isArray(list)) continue;
    for (const r of list) {
      if (!r?.id || (tombs[r.id] || 0) >= draftTime(r)) continue;
      const i = drafts.findIndex((d) => d.id === r.id);
      if (i < 0) {
        drafts.push({ ...draftLinksFromSync(r, config), account: accId });
        dirty = true;
      } else if (draftTime(r) > draftTime(drafts[i])) {
        drafts[i] = { ...draftLinksFromSync(r, config), account: accId };
        dirty = true;
      }
    }
  }
  // 他のPCで削除された下書きはこのPCでも消す
  for (const [id, ts] of Object.entries(doc.draftsDeleted || {})) {
    const i = drafts.findIndex((d) => d.id === id);
    if (i >= 0 && ts >= draftTime(drafts[i])) {
      drafts.splice(i, 1);
      dirty = true;
    }
  }
  if (dirty) saveDrafts(drafts);
  // 受け取った削除記録は自分でも持ち続ける(他のPCへ中継するため)
  const merged = capTombstones(tombs);
  if (JSON.stringify(merged) !== JSON.stringify(config.draftTombstones || {})) {
    config.draftTombstones = merged;
    dirty = true;
  }
  return dirty;
}

// ---- 連絡先の同期(1件ごとの突き合わせ) ----
// 以前は「アドレス帳を丸ごと新しい方で置き換え」だったため、2台のPCで
// ほぼ同時に別の連絡先を編集すると片方の変更が消えた。1件ごとに
// 「最後に編集した時刻(updatedAt)」の新しい方を残す方式にする。
// 削除は記録(contactTombstones)を持ち回って全PCへ伝える

const contactTime = (c) => c?.updatedAt || 0;

function addContactTombstones(ids) {
  const config = loadConfig();
  const tombs = { ...(config.contactTombstones || {}) };
  for (const id of ids) tombs[id] = Date.now();
  config.contactTombstones = capTombstones(tombs);
  saveConfig(config);
}

function mergeContactLists(a, b, tombsIn) {
  const tombs = { ...(tombsIn || {}) };
  const byId = new Map();
  const byEmail = new Map();
  const add = (raw) => {
    if (!raw?.id || !raw.email) return;
    const c = { tags: [], memo: '', ...raw };
    const idHit = byId.get(c.id);
    if (idHit) {
      if (contactTime(c) > contactTime(idHit)) Object.assign(idHit, c);
      return;
    }
    const key = c.email.toLowerCase();
    const eHit = byEmail.get(key);
    if (eHit) {
      // 同じ相手を別々のPCで登録していた場合: idの小さい方に寄せて1件に統一
      // (両方のPCが同じ結論になるよう、選び方を決め打ちにする)
      const keepId = eHit.id < c.id ? eHit.id : c.id;
      const dropId = keepId === eHit.id ? c.id : eHit.id;
      const fields = contactTime(c) > contactTime(eHit) ? c : eHit;
      tombs[dropId] = Math.max(tombs[dropId] || 0, Math.max(contactTime(c), contactTime(eHit)) + 1);
      byId.delete(eHit.id);
      Object.assign(eHit, fields, { id: keepId });
      byId.set(keepId, eHit);
      return;
    }
    const copy = { ...c };
    byId.set(copy.id, copy);
    byEmail.set(key, copy);
  };
  for (const c of a || []) add(c);
  for (const c of b || []) add(c);
  // 削除の適用。削除の記録より後に編集されていれば、編集の方を残す
  for (const [id, ts] of Object.entries(tombs)) {
    const c = byId.get(id);
    if (c && ts >= contactTime(c)) {
      byId.delete(id);
      byEmail.delete(c.email.toLowerCase());
    }
  }
  return { contacts: sortContacts([...byId.values()]), tombs: capTombstones(tombs) };
}

// ---- パスワードの同期(暗号化) ----
// パスワードはそのままでは同期文書に載せない。「共通アカウントのパスワードを
// 知っているPCだけが復号できる」ように、同期経由アカウント自身のパスワードを
// 鍵にして AES-256-GCM で暗号化した束を、経由アカウントごとに置く。
// 同期文書を盗み見られても、経由アカウントのパスワードが無ければ解読できない

// パスワードから暗号の鍵を作る計算(scrypt)は、わざと重くしてある(1 回あたり数十〜百数十ミリ秒)。
// そのあいだ本体はほかの依頼に応えられない。以前は同期のたびに、同期に使うアカウントの数 × 束の数だけ
// 同じ計算をやり直していたため、アカウントや PC が増えるほど、同期のたびに画面が数秒固まるようになっていた。
// 同じパスワード・同じ塩(salt)なら答えは同じなので、一度計算した鍵は覚えておく(この処理の中だけ。保存はしない)
const scryptKeys = new Map(); // パスワードの指紋 + 塩 → 鍵
const scryptStats = { calls: 0, computed: 0, ms: 0 };
const secretPrint = (password) => crypto.createHash('sha256').update(String(password)).digest('base64');
function deriveKey(password, salt) {
  scryptStats.calls++;
  const id = `${secretPrint(password)}:${salt.toString('base64')}`;
  let key = scryptKeys.get(id);
  if (key) {
    scryptKeys.delete(id); // 最近使ったものを後ろへ(古いものから捨てる)
    scryptKeys.set(id, key);
    return key;
  }
  const t0 = Date.now();
  key = crypto.scryptSync(String(password), salt, 32);
  scryptStats.computed++;
  scryptStats.ms += Date.now() - t0;
  scryptKeys.set(id, key);
  if (scryptKeys.size > 400) scryptKeys.delete(scryptKeys.keys().next().value);
  return key;
}
// 暗号化に使う塩は、パスワードごとに(この処理が動いているあいだ)同じものを使い回す。
// 塩は秘密ではなく、文ごとに変えるべきなのは iv のほう(下で毎回作り直している)
const encryptSalts = new Map(); // パスワードの指紋 → 塩
function saltFor(password) {
  const id = secretPrint(password);
  let salt = encryptSalts.get(id);
  if (!salt) {
    salt = crypto.randomBytes(16);
    encryptSalts.set(id, salt);
    if (encryptSalts.size > 200) encryptSalts.delete(encryptSalts.keys().next().value);
  }
  return salt;
}

function encryptJson(obj, password) {
  const salt = saltFor(password);
  const key = deriveKey(password, salt);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return {
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

function decryptJson(entry, password) {
  const key = deriveKey(password, Buffer.from(entry.salt, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(entry.iv, 'base64'));
  d.setAuthTag(Buffer.from(entry.tag, 'base64'));
  const out = Buffer.concat([d.update(Buffer.from(entry.data, 'base64')), d.final()]);
  return JSON.parse(out.toString('utf8'));
}

// パスワード束の項目を {pass, ts} の形で取り出す(旧形式の文字列は束全体の時刻を使う)
function bundleItem(bundle, key, bundleTs) {
  const v = bundle?.[key];
  if (!v) return null;
  if (typeof v === 'string') return { pass: v, ts: bundleTs || 0, auth: 'password' };
  return v.pass ? { pass: v.pass, ts: v.ts || bundleTs || 0, auth: v.auth === 'oauth' ? 'oauth' : 'password' } : null;
}

// ---- 束を鍵ごとに別々に置く(上書きし合わない) ----
// 同じアカウントでも、PC ごとに鍵(パスワード)が違うことがある。
//  - Google でログイン(OAuth)の更新トークンは、ログインするたびに PC ごとに別のものが発行される
//  - Google のアプリパスワードは、作り直しても古い方がしばらく有効なまま残る
// 以前は 1 アカウントに束 1 つで、鍵の違う PC 同士が互いの束を上書きして壊し合っていた。
// いまは鍵ごとに別の束(variant)として並べて置き、自分の鍵の束だけを書き換える。
// どの鍵の束かは「鍵の印」(kid: 鍵から作った短いハッシュ)で見分ける
const VARIANT_KEEP_MS = 60 * 24 * 3600 * 1000; // 60 日書き直されない束は片付ける
const VARIANT_REFRESH_MS = 7 * 24 * 3600 * 1000; // 自分の束は内容が同じでも週 1 回は書き直す(片付け対象にならないように)
const VARIANT_MAX = 10;
const PREV_SECRET_KEEP_MS = 30 * 24 * 3600 * 1000; // 変える前の鍵は 30 日覚えておく(古い鍵の PC にも新しい鍵を届けるため)
const kidOf = (secret) => crypto.createHash('sha256').update('mailapp-kid:' + String(secret)).digest('hex').slice(0, 16);

function passwordVariants(doc, key) {
  const list = Array.isArray(doc?.passwordVariants?.[key]) ? doc.passwordVariants[key].filter((v) => v && v.data) : [];
  const legacy = doc?.passwords?.[key];
  if (legacy?.data && !list.some((v) => v.data === legacy.data)) list.push(legacy); // 以前の版が置いた束
  return list;
}

// このPCが持つ、そのアカウントの鍵(いまの鍵と、最近まで使っていた鍵)
function secretsOf(a) {
  const out = [];
  if (a?.pass) out.push(a.pass);
  for (const p of a?.prevSecrets || []) {
    if (p?.secret && Date.now() - (p.at || 0) < PREV_SECRET_KEEP_MS && !out.includes(p.secret)) out.push(p.secret);
  }
  return out;
}

function decryptVariant(v, secrets) {
  if (v.kid) {
    const s = secrets.find((x) => kidOf(x) === v.kid);
    if (!s) return null;
    try {
      return decryptJson(v, s);
    } catch {
      return null;
    }
  }
  for (const s of secrets.slice(0, 2)) {
    try {
      return decryptJson(v, s); // 鍵の印の無い以前の形式
    } catch {}
  }
  return null;
}

// 鍵(パスワード・更新トークン)を変える前に、いまの鍵を覚えておく
function rememberPrevSecret(a) {
  if (!a?.pass) return;
  a.prevSecrets = [{ secret: a.pass, at: Date.now() }, ...(a.prevSecrets || []).filter((p) => p.secret !== a.pass)].slice(0, 3);
}

// ---- 新しい PC へのパスワードの受け渡し(許可制) ----
// Google でログインした PC は、他の PC と同じ鍵を持たない(更新トークンが PC ごとに違う)ため、
// 既存の束を開けない。そこで新しい PC は使い捨ての鍵ペアを作って「受け渡しの依頼」を同期データに置き、
// すでに使えている PC の画面で人が「許可」を押すと、その PC が依頼の公開鍵あてに暗号化して渡す。
// 依頼には確認コード(公開鍵から作る 6 桁)を付け、両方の画面で同じかを見比べてもらう
// (同期データを書き換えられる第三者が偽の依頼を置いても、コードが合わないので見分けられる)
const JOIN_TTL_MS = 7 * 24 * 3600 * 1000;
const joinCode = (pub) =>
  String(parseInt(crypto.createHash('sha256').update(String(pub)).digest('hex').slice(0, 8), 16) % 1000000).padStart(6, '0');

function newJoinRequest(missing) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  return {
    id: crypto.randomUUID(),
    pub,
    priv: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    at: Date.now(),
    code: joinCode(pub),
    missing,
  };
}

function sealJoinGrant(items, pubB64) {
  const eph = crypto.generateKeyPairSync('x25519');
  const shared = crypto.diffieHellman({
    privateKey: eph.privateKey,
    publicKey: crypto.createPublicKey({ key: Buffer.from(pubB64, 'base64'), format: 'der', type: 'spki' }),
  });
  return { epk: eph.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), ...encryptJson(items, shared.toString('hex')) };
}

function openJoinGrant(grant, privB64) {
  const shared = crypto.diffieHellman({
    privateKey: crypto.createPrivateKey({ key: Buffer.from(privB64, 'base64'), format: 'der', type: 'pkcs8' }),
    publicKey: crypto.createPublicKey({ key: Buffer.from(grant.epk, 'base64'), format: 'der', type: 'spki' }),
  });
  return decryptJson(grant, shared.toString('hex'));
}

const joinSeen = new Map(); // 他の PC からの受け渡しの依頼(自動で確かめられなかった分。画面に出す)
// 証明を確かめられなかった依頼(id → { firstAt, lastAt })。確かめ直しは自動で続ける。
// 人に「許可」を求めるのは、長いあいだ確かめられないときだけ(PC の間を行き来して確認コードを見比べるのは
// 現実的でないため、ふだんは人の操作なしで渡す)
const joinProofFailed = new Map();
const JOIN_MANUAL_AFTER_MS = process.env.JOIN_MANUAL_AFTER_MS !== undefined ? Number(process.env.JOIN_MANUAL_AFTER_MS) : 30 * 60 * 1000;
const JOIN_VERIFY_RETRY_MS = process.env.JOIN_VERIFY_RETRY_MS !== undefined ? Number(process.env.JOIN_VERIFY_RETRY_MS) : 45 * 1000;
// このPCが頼んだ受け渡しが、いまどこまで進んでいるか(届かない理由を画面に出すため)
let joinDiag = null;
// 自動の受け渡しに対応した最初の版。これより前の版は依頼を読めず、保存のたびに依頼を消してしまう
const JOIN_MIN_VERSION = '1.14.56';
// 古い版の PC が保存すると、依頼・受け渡し・PC の一覧が同期データから消える。消されたのに気づいたら出し直す
// (出し直しは間隔を空ける。古い版の PC と交互に保存し合って通信を使い続けないように)
let joinRepublishAt = 0;
function republishJoinState(reason) {
  if (Date.now() - joinRepublishAt < (Number(process.env.JOIN_REPUBLISH_MS) || 45 * 1000)) return;
  joinRepublishAt = Date.now();
  console.log(`設定同期: ${reason}ので、出し直します`);
  scheduleSyncPush();
}
// 古い版で動いている PC の覚え書き(どの PC が受け渡しを止めているかを、待っている PC の画面に出すため)。
// 見かけた PC が同期データに書いて全 PC で共有する(新しい版の PC が保存し直すと「最後に保存した PC」からは
// 分からなくなるため)。その PC が新しい版になって登録し直すか、2 時間見かけなければ消える
const OLD_PEER_KEEP_MS = 2 * 60 * 60 * 1000;
function activeOldPeers(config, doc) {
  return Object.entries(config.oldPeers || {})
    .filter(([host, o]) => Date.now() - (o.at || 0) < OLD_PEER_KEEP_MS && !Object.values(doc?.devices || {}).some((d) => d?.host === host && (d.at || 0) > (o.at || 0)))
    .map(([host, o]) => ({ host, version: o.version, savedAt: o.at }))
    .sort((a, b) => b.savedAt - a.savedAt);
}
const savedByOldVersion = (doc) =>
  /^\d+\.\d+\.\d+/.test(String(doc?.savedVersion || '')) &&
  require('./lib/installer-update').compareVersions(String(doc.savedVersion), JOIN_MIN_VERSION) < 0;

// パスワードと一緒に届ける「アプリの更新用トークン」(GitHub の読み取り専用)。束の中ではこの名前で扱う
const UPDATE_TOKEN_KEY = '__update__';
function hasSecretFor(config, key) {
  if (key === UPDATE_TOKEN_KEY) return Boolean(config.updateToken);
  return Boolean(config.accounts.find((a) => accountSyncKey(a) === key)?.pass);
}
function secretItems(config) {
  const items = Object.fromEntries(
    config.accounts
      .filter((a) => a.pass)
      .map((a) => [accountSyncKey(a), { pass: a.pass, ts: a.passTs || 0, auth: a.auth === 'oauth' ? 'oauth' : 'password' }])
  );
  if (config.updateToken) items[UPDATE_TOKEN_KEY] = { pass: config.updateToken, ts: config.updateTokenTs || 0, auth: 'token' };
  return items;
}

// ---- 自動の受け渡し ----
// 人が「許可」を押さなくても渡せるよう、受け取る側は「そのアカウントに本当にログインできる」証明を付ける。
//  - Google でログインしたアカウント: このアプリの Google ログインで得た(1 時間有効の)アクセストークン。
//    渡す側が Google に照合し、発行先がこのアプリ(クライアント ID)で、アカウントが一致すれば本物
//  - パスワードのアカウント: そのパスワード。渡す側が実際にサーバーへログインして確かめる
// 証明は渡す側の PC の公開鍵(デバイス鍵)あてに暗号化するので、同期データを見られても盗めない。
// 結果として、パスワードを受け取れるのは「そのアカウントにこのアプリでログインできる人」だけ
function deviceKeyOf(config) {
  if (!config.deviceId) config.deviceId = crypto.randomUUID();
  if (!config.deviceKey?.priv) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
    config.deviceKey = {
      pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      priv: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    };
  }
  return config.deviceKey;
}

// このPCが持つ、そのアカウントにログインできる証明(依頼に付ける)
async function loginProofFor(account) {
  if (isOauth(account)) {
    // アクセストークン(1 時間有効)に加えて、署名つきの ID トークンも付ける。
    // 受け取る PC と渡す PC が同時に動いているとは限らない(家と職場の PC など)。アクセストークンだけだと、
    // 渡す PC が 1 時間以上あとに動き出したときに確かめられず、いつまでも渡せなかった
    return { account: accountSyncKey(account), type: 'oauth', accessToken: await getAccessToken(account), idToken: await getIdToken(account).catch(() => '') };
  }
  return { account: accountSyncKey(account), type: 'password', pass: account.pass };
}

// 受け取った証明を確かめる(本物なら true)
async function verifyLoginProof(proof, config) {
  const acc = config.accounts.find((a) => accountSyncKey(a) === proof?.account && syncEndpoint(a));
  if (!acc) return false;
  if (proof.type === 'oauth' && oauthProviderOf(acc) === 'microsoft') {
    const { clientId } = oauthClient(config, 'microsoft');
    if (!clientId) return false;
    // (1) Microsoft のアクセストークンは中身を照合する窓口が無いので、そのトークンで実際にメールサーバーへ入れるかで確かめる
    if (proof.accessToken) {
      try {
        const client = await createImapClient({ ...acc, auth: 'oauth', accessTokenOverride: String(proof.accessToken) });
        await client.connect();
        await client.logout().catch(() => {});
        return true;
      } catch {}
    }
    // (2) 署名つきの ID トークン(Google と同じく、依頼の有効期間内に発行されたものなら受け入れる)
    if (proof.idToken) {
      return Boolean(await verifyMicrosoftIdToken(proof.idToken, { clientId, email: proof.account, maxAgeMs: JOIN_TTL_MS }));
    }
    return false;
  }
  if (proof.type === 'oauth') {
    const { clientId } = oauthClient(config);
    if (!clientId) return false;
    // (1) アクセストークンを Google に照合する(発行から 1 時間以内なら通る)
    if (proof.accessToken) {
      try {
        const r = await fetch(`${GOOGLE_TOKENINFO_URL}?access_token=${encodeURIComponent(proof.accessToken)}`, {
          signal: AbortSignal.timeout(15 * 1000),
        });
        if (r.ok) {
          const info = await r.json();
          if (
            (info.aud === clientId || info.azp === clientId) &&
            String(info.email || '').toLowerCase() === proof.account &&
            Number(info.expires_in || 0) > 0
          ) {
            return true;
          }
        }
      } catch {}
    }
    // (2) 署名つきの ID トークンを Google の公開鍵で確かめる。期限が切れていても、依頼の有効期間内に
    //     発行されたものなら受け入れる(PC が同時に動いていなくても、あとから動き出した PC が渡せるように)
    if (proof.idToken) {
      return Boolean(await verifyGoogleIdToken(proof.idToken, { clientId, email: proof.account, maxAgeMs: JOIN_TTL_MS }));
    }
    return false;
  }
  if (proof.type === 'password' && proof.pass) {
    try {
      const client = await createImapClient({ ...acc, pass: proof.pass, auth: 'password' });
      await client.connect();
      await client.logout().catch(() => {});
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function sealTo(obj, pubB64) {
  return sealJoinGrant(obj, pubB64); // 同じ仕組み(使い捨て鍵 + 相手の公開鍵)
}

function normalizeBundle(bundle, bundleTs) {
  const out = {};
  for (const k of Object.keys(bundle || {})) {
    const item = bundleItem(bundle, k, bundleTs);
    if (item) out[k] = item;
  }
  return out;
}

// ローカルで同期対象データが変わったときに呼ぶ
function markSync(section) {
  const config = loadConfig();
  config.syncStamps = getSyncStamps(config);
  config.syncStamps[section] = Date.now();
  saveConfig(config);
  scheduleSyncPush();
}

let syncPushTimer = null;
function scheduleSyncPush() {
  clearTimeout(syncPushTimer);
  syncPushTimer = setTimeout(() => {
    syncPush().catch((e) => console.error('設定同期(送信)に失敗:', e.message));
  }, 2000);
}

// 設定同期はフォルダを使うため IMAP アカウントのみ対象。
// 「最初の1つ」だけに頼ると、PCごとにパスワードを入れたアカウントが違うとき
// お互い別のサーバーを見てしまい永遠に同期しない。そのため
// パスワード設定済みの全IMAPアカウントに保存し、全てから取り込む
// (どれか1つでも共通のアカウントがあれば同期が成立する)
function getSyncAccounts() {
  const config = loadConfig();
  return config.accounts.filter(canSyncVia);
}

// 同期メールから設定データ(JSON)を取り出す。
// 新形式は添付 settings.json、旧形式は本文そのものが JSON
function parseSyncDoc(parsed) {
  const att = (parsed.attachments || []).find((a) => a.filename === 'settings.json');
  try {
    if (att) return { doc: JSON.parse(att.content.toString('utf8')), legacy: false };
    return { doc: JSON.parse(parsed.text), legacy: true }; // v1.14.12 より前の版が保存した形式
  } catch {
    return { doc: null, legacy: false };
  }
}

// 同期データ(数百 KB)は、前回読んだものと同じなら取り直さない。
// 各 PC は 1 分ごとに確かめに行くので、毎回まるごと取ると PC 1 台につき 1 日数百 MB の通信になる。
// 台数が増えると Gmail の IMAP の通信量の上限(1 日 2.5 GB ほど)に届き、そのアカウントのメール全体が
// 一時的に読めなくなるおそれがあった。一覧(件名と日付だけ)を見て、変わっていたときだけ中身を取る
const syncDocCache = new Map(); // cacheKey → { uid, date, messageId, json, legacy }
// 同期データの「いま読んだばかりの写し」。同期 1 回のあいだに、同じアカウントの同期データを取り込みと送信で
// 2 度読みに行っていた(1 回読むのにメールサーバーと 4〜5 往復)。読んでから数秒以内なら、その写しを使う。
// 送信で実際に書き込むときだけは、書く直前に読み直す(ほかの PC の変更を上書きしないように)
const SYNC_SNAPSHOT_MS = process.env.SYNC_SNAPSHOT_MS !== undefined ? Number(process.env.SYNC_SNAPSHOT_MS) : 8000;
const syncSnapshots = new Map(); // accountId → { at, json, legacy, uids, latestUid, latestDate } | { at, error }
const syncReadDetail = new Map(); // accountId → { count: 同期用フォルダのメールの数, downloaded: 中身を取り直したか }
function syncSnapshotOf(cacheKey) {
  const snap = cacheKey ? syncSnapshots.get(cacheKey) : null;
  return snap && Date.now() - snap.at < SYNC_SNAPSHOT_MS ? snap : null;
}
async function fetchRemoteSyncDoc(client, cacheKey, { fresh = false } = {}) {
  const snap = fresh ? null : syncSnapshotOf(cacheKey);
  if (snap && !snap.error) {
    return { doc: snap.json ? JSON.parse(snap.json) : null, uids: [...snap.uids], latestUid: snap.latestUid, latestDate: snap.latestDate, legacy: snap.legacy, fromSnapshot: true };
  }
  let lock;
  const box = client.syncMailbox || SYNC_MAILBOX;
  setSyncStage(`${box} フォルダを開く`);
  try {
    lock = await client.getMailboxLock(box);
  } catch (e) {
    setSyncStage(`${box} フォルダを開けない (${e.message})`);
    return { doc: null, uids: [], latestUid: 0, latestDate: 0, legacy: false }; // フォルダ未作成
  }
  try {
    const uids = [];
    let doc = null;
    let legacy = false;
    let latestDate = 0;
    // 件数(EXISTS)は同じ接続で追加した直後だと古いままのことがあるため、
    // 手元の件数に頼らずサーバーに全件を検索して確かめる
    setSyncStage('同期データの一覧を取得');
    const all = (await client.search({ all: true }, { uid: true }).catch(() => [])) || [];
    if (cacheKey) syncReadDetail.set(cacheKey, { count: all.length, downloaded: false });
    let latestUid = 0;
    if (all.length) {
      const found = [];
      for await (const msg of client.fetch(all.join(','), { uid: true, envelope: true }, { uid: true })) {
        if (isSyncSubject(msg.envelope.subject)) {
          uids.push(msg.uid);
          found.push({ uid: msg.uid, date: new Date(msg.envelope.date || 0).getTime() || 0, messageId: msg.envelope.messageId || '' });
        }
      }
      if (found.length) {
        // 「最新」は保存日時(Date ヘッダー)で選ぶ。迷惑メールから戻した分などは
        // UID が後になっても古い内容のことがあるため、UID の大小だけでは決めない
        found.sort((a, b) => a.date - b.date || a.uid - b.uid);
        const latest = found[found.length - 1];
        latestUid = latest.uid;
        latestDate = latest.date;
        const cached = cacheKey ? syncDocCache.get(cacheKey) : null;
        if (cached && cached.uid === latest.uid && cached.date === latest.date && cached.messageId === latest.messageId) {
          // 前回読んだものと同じメール。中身は取り直さない(毎回、新しく読み直したのと同じ形で返す)
          doc = JSON.parse(cached.json);
          legacy = cached.legacy;
          syncStatus.docCacheHits = (syncStatus.docCacheHits || 0) + 1;
          setSyncStage('同期データは前回と同じ(取り直さない)');
        } else {
          setSyncStage('同期データをダウンロード');
          const dl = await client.download(String(latestUid), undefined, { uid: true });
          const parsed = await simpleParser(dl.content);
          ({ doc, legacy } = parseSyncDoc(parsed));
          syncStatus.docDownloads = (syncStatus.docDownloads || 0) + 1;
          if (cacheKey) syncReadDetail.set(cacheKey, { count: all.length, downloaded: true });
          if (cacheKey) {
            if (doc) syncDocCache.set(cacheKey, { uid: latest.uid, date: latest.date, messageId: latest.messageId, json: JSON.stringify(doc), legacy });
            else syncDocCache.delete(cacheKey);
          }
          setSyncStage(doc ? '同期データを読み込んだ' : '同期データを読めない(形式不明)');
        }
      } else {
        setSyncStage(`同期データなし(フォルダ内 ${all.length}通は別のメール)`);
      }
    } else {
      setSyncStage('同期データなし(フォルダが空)');
    }
    if (cacheKey) syncSnapshots.set(cacheKey, { at: Date.now(), json: doc ? JSON.stringify(doc) : '', legacy, uids: [...uids], latestUid, latestDate });
    if (cacheKey) syncBoxReady.add(cacheKey);
    return { doc, uids, latestUid, latestDate, legacy };
  } finally {
    lock.release();
  }
}
const syncBoxReady = new Set(); // 同期用のフォルダがあると分かっているアカウント(送信のたびに作り直しを試さない)

// サーバー → このPC(全アカウントのサーバーから取り込み、新しいセクションだけ適用)
const SYNC_PULL_TIMEOUT_MS = Number(process.env.SYNC_PULL_TIMEOUT_MS) || 120 * 1000;
let pullRemoteSeen = null; // 今回の取り込みで見た同期データのうち最新のもの

// ---- POP3 のアカウント(病院のメールなど)を、PC 間の同期にも使えるようにする ----
// 同期データの置き場には IMAP のフォルダが要る。POP3 でつないでいるアカウントでも、同じメールサーバーが
// IMAP に対応していることは多い(お名前メールなど)。同じ ID とパスワードで IMAP に入れるかを自動で確かめ、
// 入れればそこを同期の置き場にする(メールの受信は POP3 のまま変えない)。
// 見つからなければ、そのアカウントだけでは PC 間で同期できない(「同期の状況」に理由を出す)
const SYNC_IMAP_RECHECK_MS = 7 * 24 * 3600 * 1000;
function syncImapCandidates(account) {
  const host = String(account.imap?.host || '');
  const email = String(account.email || account.user || '').toLowerCase();
  const preset = ORG_PRESETS.find((o) => email.endsWith(`@${o.domain}`));
  const list = (preset?.syncImap || []).map((c) => ({ host: c.host, port: Number(c.port), secure: c.secure !== false }));
  const hosts = [host];
  const alt = host.replace(/^pop3?(\d*)\./i, 'imap$1.'); // pop4.example.jp → imap4.example.jp
  if (alt !== host) hosts.push(alt);
  // 受信(POP3)を暗号化ありでつないでいるアカウントでは、IMAP も暗号化できるときだけ使う
  // (同期のためにパスワードを暗号化なしで流すことはしない)。受信が暗号化なしなら、同じ条件で試す
  const popEncrypted = account.imap?.secure !== false;
  for (const h of hosts.filter(Boolean)) {
    list.push({ host: h, port: 993, secure: true });
    list.push({ host: h, port: 143, secure: false, ...(popEncrypted ? { starttls: true } : {}) });
  }
  const seen = new Set();
  return list.filter((c) => c.host && c.port && !seen.has(`${c.host}:${c.port}`) && seen.add(`${c.host}:${c.port}`));
}
async function probeSyncImap(account) {
  const tried = [];
  for (const c of syncImapCandidates(account)) {
    let client = null;
    try {
      client = await createImapClient(account, c);
      await Promise.race([
        client.connect(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('時間内に応答がありません')), 12 * 1000)),
      ]);
      // 同期データのフォルダを作って開けるか(サーバーによっては「INBOX.」の下にしか作れない)
      let mailbox = SYNC_MAILBOX;
      const open = async (path) => {
        await client.mailboxCreate(path).catch(() => {});
        const lock = await client.getMailboxLock(path);
        lock.release();
      };
      try {
        await open(mailbox);
      } catch {
        mailbox = `${client.namespace?.prefix || 'INBOX.'}${SYNC_MAILBOX}`;
        await open(mailbox);
      }
      await client.logout().catch(() => {});
      return { ok: true, host: c.host, port: c.port, secure: c.secure, mailbox, ...(c.starttls ? { starttls: true } : {}) };
    } catch (e) {
      tried.push(`${c.host}:${c.port} ${String(e.responseText || e.message || e).slice(0, 80)}`);
      try {
        client?.close();
      } catch {}
    }
  }
  return { ok: false, error: tried.join(' / ') || '候補がありません' };
}
let syncImapProbing = false;
async function ensureSyncImapProbes() {
  if (syncImapProbing) return;
  syncImapProbing = true;
  try {
    const need = loadConfig().accounts.filter((a) => {
      if (!isPop3(a) || !a.pass) return false;
      const p = a.syncImapProbe;
      if (!p || p.passTs !== (a.passTs || 0)) return true; // まだ確かめていない / パスワードが変わった
      return !a.syncImap && Date.now() - (p.at || 0) > SYNC_IMAP_RECHECK_MS; // 使えなかったものは週 1 回確かめ直す
    });
    for (const a of need) {
      const r = await probeSyncImap(a);
      const config = loadConfig();
      const cur = config.accounts.find((x) => x.id === a.id);
      if (!cur) continue;
      if (r.ok) cur.syncImap = { host: r.host, port: r.port, secure: r.secure, mailbox: r.mailbox, ...(r.starttls ? { starttls: true } : {}) };
      else delete cur.syncImap;
      cur.syncImapProbe = { at: Date.now(), ok: r.ok, passTs: cur.passTs || 0, error: r.ok ? '' : r.error };
      saveConfig(config);
      console.log(
        r.ok
          ? `設定同期: ${cur.email || cur.user} のサーバーは IMAP に対応しています(${r.host}:${r.port})。PC 間の同期に使います`
          : `設定同期: ${cur.email || cur.user} のサーバーには IMAP で入れませんでした(このアカウントだけでは PC 間で同期できません): ${r.error}`
      );
      if (r.ok) scheduleSyncPush();
    }
  } catch (e) {
    console.log(`設定同期: IMAP の確認に失敗しました(${e.message})`);
  } finally {
    syncImapProbing = false;
  }
}

async function syncPull() {
  await ensureSyncImapProbes();
  const result = { changed: false, via: [], errors: [] };
  // 前回の取り込みがまだ終わっていなければ重ねない(詰まったまま積み上がるのを防ぐ)。
  // ただし、あまりに長く終わらないものは見限って新しく始める
  if (syncStatus.pullRunning && Date.now() - syncStatus.pullStartedAt < SYNC_PULL_TIMEOUT_MS * 2) {
    result.errors.push(
      `前回の取り込みがまだ終わっていません(段階: ${syncStatus.pullStage || '?'}、開始 ${new Date(syncStatus.pullStartedAt).toLocaleTimeString('ja-JP')})`
    );
    return result;
  }
  const accounts = getSyncAccounts();
  syncStatus.pullRunning = true;
  syncStatus.pullStartedAt = Date.now();
  syncStatus.lastApplied = null;
  pullRemoteSeen = null;
  try {
    // まず、全アカウントの同期データを同時に読みに行く(以前は 1 つずつ順番で、アカウントの数だけ時間がかかっていた)。
    // 読んだものは写しとして数秒覚えておき、下の取り込み(1 つずつ順に反映)と、そのあとの送信が使う
    setSyncStage('全アカウントの同期データを確認');
    const tRead = Date.now();
    const readTimes = [];
    await Promise.all(
      accounts.map((account) => {
        let timer;
        const t0 = Date.now();
        return Promise.race([
          withImapAccount(account, (client) => fetchRemoteSyncDoc(client, account.id, { fresh: true }), 'sync'),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${SYNC_PULL_TIMEOUT_MS / 1000}秒以内に終わりませんでした(段階: 同期データの確認)`)), SYNC_PULL_TIMEOUT_MS);
          }),
        ])
          .catch((error) => syncSnapshots.set(account.id, { at: Date.now(), error })) // 失敗は下の順番の処理で、従来どおり報告する
          .finally(() => {
            clearTimeout(timer);
            const d = syncReadDetail.get(account.id) || {};
            readTimes.push({ who: account.email || account.user, ms: Date.now() - t0, count: d.count, downloaded: d.downloaded });
          });
      })
    );
    syncStatus.lastPullTimings = { readMs: Date.now() - tRead, reads: readTimes, applyStartedAt: Date.now() };
    for (const account of accounts) {
      const label = account.email || account.user;
      setSyncStage(`${label}: 接続`);
      try {
        const failed = syncSnapshotOf(account.id);
        if (failed?.error) throw failed.error; // いま確かめて失敗したばかり(同じ接続をもう一度待たない)
        // 途中で止まったまま返ってこない(接続が固まった等)場合は、どこで止まったかを残して打ち切る
        let timer;
        const changed = await Promise.race([
          withImapAccount(
            account,
            async (client) => pullFromClient(client, account),
            'sync'
          ),
          new Promise((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    `${SYNC_PULL_TIMEOUT_MS / 1000}秒以内に終わりませんでした(段階: ${syncStatus.pullStage})`
                  )
                ),
              SYNC_PULL_TIMEOUT_MS
            );
          }),
        ]).finally(() => clearTimeout(timer));
        result.via.push(label);
        if (changed) {
          result.changed = true;
          imapListDrop(); // 他の PC での変更を取り込んだので、覚えた一覧は使わず問い合わせ直す
        }
      } catch (e) {
        let msg = describeConnError(e, account);
        if (isAuthError(e)) {
          // 同期の暗号鍵はこのアカウントのパスワード自身。パスワードが変わると、
          // 新しいパスワードを他のPCから自動で受け取ることはできない(鍵が無いため)
          msg +=
            '\n→ このアカウントのパスワード(アプリパスワード)を他のPCで変えた可能性があります。' +
            '同期に使う他のアカウント(IMAP/Google)のどれか1つでもつながっていれば、新しいパスワードはそこから自動で届きます。' +
            'どれもつながらない場合だけ、このPCの「⚙️ アカウント設定」でどれか1つを入れ直してください(残りは自動で届きます)';
        }
        result.errors.push(`${label}: ${msg}`);
        if (/秒以内に終わりません/.test(e.message)) {
          // 固まった接続は捨てて、次回は張り直す
          const entry = imapPool.get(`${account.id}|sync`);
          imapPool.delete(`${account.id}|sync`);
          try {
            entry?.client.close();
          } catch {}
        }
      }
    }
  } finally {
    if (syncStatus.lastPullTimings?.applyStartedAt) syncStatus.lastPullTimings.applyMs = Date.now() - syncStatus.lastPullTimings.applyStartedAt;
    // 以前の版が「すべてのメール」に残した古い同期データの片付け(アカウントごとに 1 回だけ)は、裏で行う
    // (以前は取り込みの途中で 1 つずつ行い、起動して最初の同期を数秒遅らせていた)
    for (const account of accounts) {
      if (syncAllMailCleaned.has(account.id)) continue;
      withImapAccount(account, (client) => cleanupSyncAllMail(client, account), 'sync').catch((e) =>
        console.log(`古い同期データの片付けに失敗: ${e.message}`)
      );
    }
    setSyncStage('完了');
    syncStatus.pullRunning = false;
    syncStatus.lastPullAt = Date.now();
    syncStatus.remote = pullRemoteSeen;
  }
  syncStatus.lastPullVia = result.via;
  syncStatus.lastPullErrors = result.errors;
  for (const e of result.errors) console.log(`設定同期(取り込み)に失敗: ${e}`);
  if (accounts.length && !result.via.length) {
    throw new Error(result.errors.join(' / '));
  }
  return result;
}

async function pullFromClient(client, viaAccount) {
  {
    const { doc, legacy, latestDate } = await fetchRemoteSyncDoc(client, viaAccount?.id);
    if (!doc || doc.type !== 'simple-sync-mail-settings') return false;
    const config = loadConfig();
    const stamps = getSyncStamps(config);
    const remote = doc.stamps || {};
    let changed = false;
    // 反映した内容の記録(設定画面の「同期の状況」用)
    const applied = { pop3: 0, pop3Pending: 0 };
    const errorsInDoc = [];
    // セクションごとに独立して取り込む。どれか1つが失敗しても
    // (例: アドレス帳の不整合)、既読状態など他の分は届くようにする
    const section = async (name, fn) => {
      setSyncStage(`${viaAccount.email || viaAccount.user}: ${name}を反映`);
      try {
        await fn();
      } catch (e) {
        errorsInDoc.push(`${name}: ${e.message}`);
        console.log(`設定同期: ${name}の取り込みに失敗しました (${e.message})`);
      }
    };
    const savedAt = doc.savedAt || latestDate || 0;
    if (savedAt >= (pullRemoteSeen?.savedAt || 0)) {
      pullRemoteSeen = {
        savedAt,
        savedBy: doc.savedBy || '',
        savedVersion: doc.savedVersion || (legacy ? '1.14.11以前' : '1.14.12'),
        legacy, // 古い版(v1.14.12 より前)のPCが保存した形式。そのPCは新しい形式を読めない
        via: viaAccount.email || viaAccount.user,
      };
    }

    await section('アカウント', async () => {
    // アカウント定義(パスワード以外)。
    // 「追加」は安全なのでタイムスタンプに関係なく常に取り込む。
    // 既存アカウントの「上書き」はリモートが新しい場合のみ。削除は各PCで行う
    if (Array.isArray(doc.accounts)) {
      const tombs = new Set((config.accountTombstones || []).map((e) => e.toLowerCase()));
      const remoteNewer = (remote.accounts || 0) > stamps.accounts;
      for (const r of doc.accounts) {
        const key = accountSyncKey(r);
        if (!key || tombs.has(key) || !r.imap?.host || !r.smtp?.host) continue;
        const local = config.accounts.find((a) => accountSyncKey(a) === key);
        if (local && r.type === undefined) continue; // 古い形式のデータで受信方式(POP3等)を上書きしない
        if (!local) {
          config.accounts.push({
            id: crypto.randomUUID(),
            name: r.name || key,
            email: r.email || key,
            user: r.user || key,
            type: r.type === 'pop3' ? 'pop3' : 'imap',
            auth: r.auth === 'oauth' ? 'oauth' : 'password',
            ...(OAUTH_PROVIDERS.includes(r.oauthProvider) ? { oauthProvider: r.oauthProvider } : {}),
            pass: '', // パスワードは同期しない(このPCで入力)
            imap: r.imap,
            smtp: r.smtp,
            // 新規に降ってきたアカウントには署名も即適用
            signature: (doc.signatures || {})[r.email || r.user] || '',
            avatarColor: r.avatarColor || '',
            avatarText: r.avatarText || '',
          });
          changed = true;
        } else if (remoteNewer) {
          if (r.name) local.name = r.name;
          local.type = r.type === 'pop3' ? 'pop3' : 'imap';
          if (r.auth) local.auth = r.auth === 'oauth' ? 'oauth' : 'password';
          if (OAUTH_PROVIDERS.includes(r.oauthProvider)) local.oauthProvider = r.oauthProvider;
          local.imap = r.imap;
          local.smtp = r.smtp;
          if (r.avatarColor !== undefined) local.avatarColor = r.avatarColor;
          if (r.avatarText !== undefined) local.avatarText = r.avatarText;
          changed = true;
        }
      }
      if (remoteNewer) {
        // 表示順もサーバーの並びにそろえる(サーバーに無いアカウントは末尾で現状維持)
        const order = new Map(doc.accounts.map((r, i) => [accountSyncKey(r), i]));
        config.accounts.sort(
          (a, b) =>
            (order.get(accountSyncKey(a)) ?? 1e9) - (order.get(accountSyncKey(b)) ?? 1e9)
        );
        stamps.accounts = remote.accounts;
        changed = true;
      }
    }
    });
    await section('アドレス帳', async () => {
    if (Array.isArray(doc.contacts)) {
      const beforeJson = JSON.stringify(loadContacts());
      const merged = mergeContactLists(loadContacts(), doc.contacts, {
        ...(doc.contactsDeleted || {}),
        ...(config.contactTombstones || {}),
      });
      if (JSON.stringify(merged.contacts) !== beforeJson) {
        saveContacts(merged.contacts);
        changed = true;
      }
      if (JSON.stringify(merged.tombs) !== JSON.stringify(config.contactTombstones || {})) {
        config.contactTombstones = merged.tombs;
        changed = true;
      }
      if ((remote.contacts || 0) > stamps.contacts) {
        stamps.contacts = remote.contacts;
        changed = true;
      }
    }
    });
    await section('AI設定', async () => {
    if ((remote.ai || 0) > stamps.ai && Array.isArray(doc.aiPatterns) && doc.aiPatterns.length) {
      if (!config.ai) config.ai = {};
      config.ai.patterns = doc.aiPatterns;
      stamps.ai = remote.ai;
      changed = true;
    }
    });
    await section('迷惑メールの設定', async () => {
    // 1 件ずつ新しい方を採る(別のファイルに保存するので、下の saveConfig とは関係しない)
    if (applyRemoteSpamRules(doc.spam)) changed = true;
    });
    await section('Google ログイン設定', async () => {
    // Google Cloud のクライアント ID / シークレット(全PC共通)。新しい方を採用
    if ((remote.oauth || 0) > stamps.oauth && doc.oauth && typeof doc.oauth === 'object') {
      config.oauth = doc.oauth;
      stamps.oauth = remote.oauth;
      changed = true;
    }
    });
    await section('署名', async () => {
    if ((remote.signatures || 0) > stamps.signatures && doc.signatures) {
      for (const a of config.accounts) {
        const key = a.email || a.user;
        if (doc.signatures[key] !== undefined) a.signature = doc.signatures[key];
      }
      stamps.signatures = remote.signatures;
      changed = true;
    }
    });
    await section('既読・★・↩', async () => {
    // POP3 の既読・★・↩(メール単位で新しい方を採用するのでスタンプ比較は不要)
    if (doc.pop3) {
      for (const a of config.accounts.filter((x) => isPop3(x))) {
        const st = doc.pop3[accountSyncKey(a)];
        if (!st) continue;
        const r = await applyPop3State(a, st);
        applied.pop3 += r.applied;
        applied.pop3Pending += r.pending;
        if (r.changed) changed = true;
      }
    }
    });
    await section('下書き', async () => {
    // POP3 アカウントの下書き(1通ずつ新しい方を採用)
    if (doc.drafts || doc.draftsDeleted) {
      if (applyRemoteDrafts(config, doc)) changed = true;
    }
    });
    await section('パスワード', async () => {
    // パスワード束はアカウントごと・鍵ごとに置かれている。このPCが鍵を持つ束は全部開けて取り込む。
    // 経由アカウントのどれか1つでも正しい鍵を知っていれば、残りのアカウントの
    // パスワード(他の Google アカウント、GMO の POP3 など)は全部そこから届く
    let applied = false;
    // 古い版の PC が保存した同期データを見かけたら覚えて、ほかの PC にも知らせる
    {
      const seen = { ...(config.oldPeers || {}) };
      let dirty = false;
      if (savedByOldVersion(doc) && doc.savedBy && doc.savedBy !== os.hostname()) {
        const at = doc.savedAt || Date.now();
        if (!seen[doc.savedBy] || at - (seen[doc.savedBy].at || 0) > 60 * 1000) {
          seen[doc.savedBy] = { version: String(doc.savedVersion), at };
          dirty = true;
          scheduleSyncPush();
        }
      }
      for (const [host, o] of Object.entries(doc.oldPeers || {})) {
        if (host !== os.hostname() && o?.version && (!seen[host] || (seen[host].at || 0) < (o.at || 0))) {
          seen[host] = { version: String(o.version), at: o.at || 0 };
          dirty = true;
        }
      }
      for (const [host, o] of Object.entries(seen)) {
        if (Date.now() - (o.at || 0) > OLD_PEER_KEEP_MS) {
          delete seen[host];
          dirty = true;
        }
      }
      if (dirty) {
        config.oldPeers = seen;
        changed = true;
      }
    }
    // このPCで認証に失敗しているアカウント(古いアプリパスワード等)。届いたものが違えば時刻に関係なく試す
    const authFailing = (a) => {
      const h = accountHealth.get(a.id);
      return Boolean(a.pass && h?.failing && !h.network);
    };
    const applyItems = (bundle, bundleTs) => {
      let any = false;
      for (const a of config.accounts) {
        const item = bundleItem(bundle, accountSyncKey(a), bundleTs);
        if (!item || item.pass === a.pass) continue;
        // 未入力はいつでも埋める。入力済みの上書きは、そのパスワードの方が新しい場合のみ
        // (束ごとの新旧ではなくパスワード1つずつの新旧で決める。束ごとだと、古い
        //  パスワードしか知らないPCの保存が新しいパスワードを押し戻してしまう)
        if (!a.pass || item.ts > (a.passTs || 0) || authFailing(a)) {
          rememberPrevSecret(a);
          a.pass = item.pass;
          a.passTs = item.ts;
          if (item.auth) a.auth = item.auth; // OAuth の更新トークンならその印も一緒に
          any = true;
        }
      }
      const tok = bundleItem(bundle, UPDATE_TOKEN_KEY, bundleTs);
      if (tok && tok.pass !== config.updateToken && (!config.updateToken || tok.ts > (config.updateTokenTs || 0))) {
        config.updateToken = tok.pass;
        config.updateTokenTs = tok.ts;
        any = true;
      }
      return any;
    };
    const undecrypted = []; // このPCの鍵では開けなかった束(中身を持っている PC がほかにある)
    const keys = new Set([...Object.keys(doc.passwords || {}), ...Object.keys(doc.passwordVariants || {})]);
    for (const key of keys) {
      const keyAcc = config.accounts.find((a) => accountSyncKey(a) === key && canSyncVia(a));
      for (const v of passwordVariants(doc, key)) {
        const bundle = keyAcc ? decryptVariant(v, secretsOf(keyAcc)) : null;
        if (bundle) {
          if (applyItems(bundle, v.ts || 0)) applied = true;
        } else {
          undecrypted.push(v);
        }
      }
    }
    // 他の PC で許可された受け渡しを受け取る
    const myReq = config.joinRequest;
    const grant = myReq && doc.joinGrants?.[myReq.id];
    if (grant) {
      try {
        if (applyItems(openJoinGrant(grant, myReq.priv), 0)) applied = true;
        config.joinConsumed = { ...(config.joinConsumed || {}), [myReq.id]: Date.now() };
        delete config.joinRequest;
        changed = true;
        console.log(`設定同期: ${grant.by || '他のPC'} からパスワードを受け取りました`);
        scheduleSyncPush(); // 依頼と受け渡しを同期データから片付ける
      } catch (e) {
        errorsInDoc.push(`パスワードの受け渡し: 開けませんでした(${e.message})`);
      }
    }
    if (!config.deviceId || !config.deviceKey?.priv) {
      deviceKeyOf(config); // このPCの公開鍵(自動の受け渡しで、証明を受け取るため)
      changed = true;
      scheduleSyncPush();
    }
    // まだ届いていないパスワードを、ほかの PC が持っていそうなら受け渡しを頼む
    // (束に入っているアカウントの一覧は暗号化していないので、誰が持っているかは分かる)
    const lacking = config.accounts.filter((a) => !a.pass || authFailing(a)).map(accountSyncKey).filter(Boolean);
    if (!config.updateToken) lacking.push(UPDATE_TOKEN_KEY);
    const helpable = lacking.filter((k) => undecrypted.some((v) => Array.isArray(v.keys) && v.keys.includes(k)));
    if (!config.joinRequest || !doc.joinGrants?.[config.joinRequest.id]) {
      const cur = config.joinRequest;
      if (helpable.length) {
        if (!cur || Date.now() - (cur.at || 0) > JOIN_TTL_MS) {
          config.joinRequest = newJoinRequest(helpable);
          changed = true;
          console.log(`設定同期: 他のPCにパスワードの受け渡しを頼みます(${helpable.join(', ')})。確認コード ${config.joinRequest.code}`);
          scheduleSyncPush();
        } else if (JSON.stringify([...cur.missing].sort()) !== JSON.stringify([...helpable].sort())) {
          cur.missing = helpable;
          changed = true;
          scheduleSyncPush();
        }
      } else if (cur && !grant) {
        delete config.joinRequest; // 足りないものが無くなった(手で入力した等)
        changed = true;
        scheduleSyncPush();
      }
    }
    // 依頼には、渡せる PC ごとに「このアカウントにログインできる」証明を付ける(30 分ごとに作り直す)
    const req = config.joinRequest;
    if (req && !doc.joinGrants?.[req.id]) {
      const proofAcc =
        config.accounts.find((a) => canSyncVia(a) && isOauth(a) && !authFailing(a)) ||
        config.accounts.find((a) => canSyncVia(a) && !authFailing(a));
      const givers = Object.entries(doc.devices || {}).filter(
        ([id, d]) => id !== config.deviceId && d?.pub && (d.gives || []).some((k) => req.missing.includes(k))
      );
      const have = Object.keys(req.proofs || {});
      // (証明は 10 分ごとに作り直す。渡す側が確かめそこねても、新しい証明で自動的にやり直せるように)
      const stale = !req.proofsAt || Date.now() - req.proofsAt > (Number(process.env.JOIN_PROOF_REFRESH_MS) || 10 * 60 * 1000);
      if (proofAcc && givers.length && (stale || givers.some(([id]) => !have.includes(id)))) {
        try {
          const proof = await loginProofFor(proofAcc);
          req.proofs = Object.fromEntries(givers.map(([id, d]) => [id, sealTo({ ...proof, req: req.id }, d.pub)]));
          req.proofsAt = Date.now();
          changed = true;
          scheduleSyncPush();
        } catch (e) {
          console.log(`設定同期: 受け渡しの依頼に付ける証明を作れませんでした(${e.message})`);
        }
      }
      // 届かない理由を画面に出せるよう、進み具合を控える。
      // 古い版で動いている PC がいれば、その PC が受け渡しを止めている
      const oldPeer = activeOldPeers(config, doc)[0] || null;
      const prevDiag = joinDiag && joinDiag.id === req.id ? joinDiag : null;
      const sameRound = prevDiag && prevDiag.round === syncStatus.pullStartedAt;
      const diag = {
        id: req.id,
        round: syncStatus.pullStartedAt,
        at: Date.now(),
        oldPeer,
        givers: givers.map(([, d]) => d.host || '別のPC'),
        canProve: Boolean(proofAcc),
        proofSent: givers.length > 0 && givers.every(([id]) => req.proofs?.[id]),
        proofsAt: req.proofsAt || 0,
        delivered: Boolean(doc.joinRequests?.[req.id]), // 依頼が同期データに載っているか
      };
      // 経由アカウントが複数あるとき、渡せる PC が見えている方の結果を残す
      joinDiag = sameRound && prevDiag.givers.length && !diag.givers.length ? { ...prevDiag, oldPeer: diag.oldPeer } : diag;
    }
    // ほかの PC からの依頼: 証明を確かめられたら自動で渡す
    for (const [id, r] of Object.entries(doc.joinRequests || {})) {
      if (!r?.pub || id === config.joinRequest?.id || Date.now() - (r.at || 0) > JOIN_TTL_MS) continue;
      // 対応済みの依頼は飛ばす。ただし、渡した記録はあるのに受け渡しがどこにも残っていない依頼
      // (古い版の PC に消された等)は、もう一度確かめて渡し直す。拒否したものは渡さない
      if (config.joinHandled?.[id] && (config.joinDenied?.[id] || config.joinGrantsOut?.[id] || doc.joinGrants?.[id])) continue;
      if (joinCode(r.pub) !== r.code) continue;
      const sealed = r.proofs?.[config.deviceId];
      if (!sealed) continue;
      let proof = null;
      try {
        proof = openJoinGrant(sealed, config.deviceKey.priv);
      } catch {}
      if (!proof || proof.req !== id) continue;
      const canGive = (r.missing || []).filter((k) => hasSecretFor(config, k));
      if (!canGive.length) continue;
      const failed = joinProofFailed.get(id);
      if (failed && Date.now() - failed.lastAt < JOIN_VERIFY_RETRY_MS) continue; // 確かめ直しは間隔を空ける
      if (!(await verifyLoginProof(proof, config))) {
        console.log(`設定同期: ${r.host || '別のPC'} の依頼の証明を確かめられませんでした(${proof.account})。次の同期で確かめ直します`);
        joinProofFailed.set(id, { firstAt: failed?.firstAt || Date.now(), lastAt: Date.now() });
        continue; // 自動で確かめ直す(長く続くときだけ、画面の「許可」に回る)
      }
      joinProofFailed.delete(id);
      const items = secretItems(config);
      config.joinGrantsOut = { ...(config.joinGrantsOut || {}), [id]: { by: os.hostname(), at: Date.now(), auto: true, ...sealJoinGrant(items, r.pub) } };
      config.joinHandled = { ...(config.joinHandled || {}), [id]: Date.now() };
      joinSeen.delete(id);
      changed = true;
      console.log(`設定同期: ${r.host || '別のPC'} に自動でパスワードを渡しました(${proof.account} へのログインを確認)`);
      scheduleSyncPush();
    }
    // 自分が許可した受け渡しのうち、相手が受け取った(依頼が消えた)ものは片付ける
    // (依頼が消えたのが、受け渡しを知らない古い版の PC の保存のせいなら、相手はまだ受け取っていない。捨てずに残す)
    for (const [id, g] of Object.entries(config.joinGrantsOut || {})) {
      const expired = Date.now() - (g?.at || 0) > JOIN_TTL_MS;
      if (expired || (!doc.joinRequests?.[id] && !savedByOldVersion(doc))) {
        delete config.joinGrantsOut[id];
        changed = true;
      } else if (doc.joinRequests?.[id] && !doc.joinGrants?.[id]) {
        republishJoinState('渡したパスワードが同期データから消えていた'); // 依頼はあるのに受け渡しが載っていない
      }
    }
    // このPCの依頼・この PC の登録が同期データから消されていたら出し直す
    if (config.joinRequest && !config.joinConsumed?.[config.joinRequest.id] && !doc.joinRequests?.[config.joinRequest.id]) {
      republishJoinState('このPCの受け渡しの依頼が同期データから消えていた');
    }
    if (config.deviceId && config.deviceKey?.pub && Object.keys(secretItems(config)).length && !doc.devices?.[config.deviceId] && savedByOldVersion(doc)) {
      republishJoinState('このPCの登録が同期データから消えていた');
    }
    for (const field of ['joinHandled', 'joinDenied', 'joinConsumed']) {
      for (const [id, at] of Object.entries(config[field] || {})) {
        if (Date.now() - at > JOIN_TTL_MS + 24 * 3600 * 1000) {
          delete config[field][id];
          changed = true;
        }
      }
    }
    // ほかの PC からの依頼のうち、このPCが渡せるもの(画面に「許可」を出す)
    for (const [id, r] of Object.entries(doc.joinRequests || {})) {
      if (!r?.pub || id === config.joinRequest?.id || config.joinHandled?.[id] || Date.now() - (r.at || 0) > JOIN_TTL_MS) continue;
      const canGive = (r.missing || []).filter((k) => hasSecretFor(config, k));
      // 画面の「許可」は最後の手段: 証明を確かめられない状態が長く続いたときだけ出す。
      // (証明がまだ付いていない依頼は待つ。相手の PC が動いていれば、数分で証明付きに変わる)
      const failedFor = joinProofFailed.get(id);
      const manual = Boolean(failedFor) && Date.now() - failedFor.firstAt >= JOIN_MANUAL_AFTER_MS;
      if (canGive.length && manual && joinCode(r.pub) === r.code) joinSeen.set(id, { ...r, id, canGive, seenAt: Date.now() });
    }
    if (applied) {
      // このPCが知るパスワードの集合が変わったので、次の送信で束を作り直す
      stamps.passwords = Date.now();
      changed = true;
      console.log(`設定同期: 他のPCからパスワードを取り込みました(${viaAccount?.email || viaAccount?.user} 経由)`);
    }
    });
    if (changed) {
      config.syncStamps = stamps;
      saveConfig(config);
      console.log(
        `設定同期: サーバーから最新の設定を取り込みました` +
          (applied.pop3 ? `(既読・★・↩ ${applied.pop3}件を反映)` : '')
      );
    }
    syncStatus.lastApplied = {
      pop3: (syncStatus.lastApplied?.pop3 || 0) + applied.pop3,
      pop3Pending: (syncStatus.lastApplied?.pop3Pending || 0) + applied.pop3Pending,
      changed: Boolean(syncStatus.lastApplied?.changed) || changed,
      errors: [...(syncStatus.lastApplied?.errors || []), ...errorsInDoc],
    };
    return changed;
  }
}

// このPC → サーバー(全アカウントのサーバーへ保存)
// 送信は同時に走らせない(手動の「今すぐ同期」と自動送信が重なると、
// 同じ古いデータを見て二重に保存してしまうため、順番に実行する)
let syncPushChain = Promise.resolve();
function syncPush() {
  const run = syncPushChain.then(() => syncPushOnce());
  syncPushChain = run.catch(() => {});
  return run;
}

// 全アカウントへ同時に送る(以前は 1 つずつ順番で、書き込みが要るときはアカウントの数だけ時間がかかっていた)。
// アカウントごとに置き場(メールサーバー)が別なので、同時に送っても互いに影響しない
async function syncPushOnce() {
  const errors = [];
  const results = await Promise.all(
    getSyncAccounts().map(async (account) => {
      const t0 = Date.now();
      try {
        const r = await withImapAccount(account, (client) => pushToClient(client, account), 'sync');
        return { account, ok: true, written: r !== 'skipped', ms: Date.now() - t0 };
      } catch (e) {
        syncBoxReady.delete(account.id); // (フォルダが消されていた場合に備えて、次回は作り直しを試す)
        syncSnapshots.delete(account.id);
        errors.push(`${account.email || account.user}: ${describeConnError(e, account)}`);
        console.log(`設定同期(送信)に失敗 (${account.email || account.user}): ${describeConnError(e, account)}`);
        return { account, ok: false, ms: Date.now() - t0 };
      }
    })
  );
  const pushed = results.some((x) => x.ok);
  syncStatus.lastPushSkipped = pushed && results.every((x) => !x.ok || !x.written);
  syncStatus.lastPushTimings = results.map((x) => ({ who: x.account.email || x.account.user, ms: x.ms, written: Boolean(x.written), ok: x.ok }));
  if (pushed) syncStatus.lastPushAt = Date.now();
  syncStatus.lastPushError = errors.join(' / ');
  return pushed;
}

async function pushToClient(client, account, opts = {}) {
  {
    if (!syncBoxReady.has(account.id)) await client.mailboxCreate(client.syncMailbox || SYNC_MAILBOX).catch(() => {});
    // (opts.fresh: 写しを使わずに読み直す。写しで組み立てて「書き込みが要る」と分かったときの、書く直前の読み直し)
    const { doc: remoteDoc, uids: oldUids, latestUid, fromSnapshot } = await fetchRemoteSyncDoc(client, account.id, { fresh: Boolean(opts.fresh) });
    const config = loadConfig();
    // アカウント定義は他PC分と統合して書き戻す(他PCで追加した分を消さない)
    const tombs = new Set((config.accountTombstones || []).map((e) => e.toLowerCase()));
    const localDefs = accountDefs(config);
    const remoteOnlyDefs = (remoteDoc?.accounts || []).filter((r) => {
      const key = accountSyncKey(r);
      return (
        key &&
        !tombs.has(key) &&
        r.imap?.host &&
        r.smtp?.host &&
        !localDefs.some((l) => accountSyncKey(l) === key)
      );
    });
    // セクションごとに「新しい方」を残して書き戻す。
    // 丸ごと置き換えると、まだ最新を取り込んでいないPCの保存で
    // サーバー上の署名・アドレス帳・AI設定が古い内容に戻ってしまう
    const localStamps = getSyncStamps(config);
    const remoteStamps = remoteDoc?.stamps || {};
    const remoteNewer = (sec) => (remoteStamps[sec] || 0) > (localStamps[sec] || 0);
    // 下書きの削除記録は自分の分とサーバーの分を合わせて持ち回る
    const draftTombs = capTombstones({
      ...(remoteDoc?.draftsDeleted || {}),
      ...(config.draftTombstones || {}),
    });
    const doc = {
      type: 'simple-sync-mail-settings',
      version: 1,
      savedAt: Date.now(),
      savedBy: os.hostname(), // どのPCが保存したか(設定画面の「同期の状況」用)
      savedVersion: APP_VERSION, // どの版が保存したか(古い版のPCが混ざっていないかの確認用)
      stamps: {
        accounts: Math.max(localStamps.accounts || 0, remoteStamps.accounts || 0),
        contacts: remoteNewer('contacts') ? remoteStamps.contacts : localStamps.contacts || 0,
        ai: remoteNewer('ai') ? remoteStamps.ai : localStamps.ai || 0,
        signatures: remoteNewer('signatures')
          ? remoteStamps.signatures
          : localStamps.signatures || 0,
        oauth: remoteNewer('oauth') ? remoteStamps.oauth || 0 : localStamps.oauth || 0,
      },
      accounts: [...localDefs, ...remoteOnlyDefs],
      // Google ログイン(OAuth)のクライアント設定(全PC共通)
      oauth: remoteNewer('oauth') && remoteDoc?.oauth ? remoteDoc.oauth : config.oauth || remoteDoc?.oauth || {},
      // 連絡先は丸ごと置き換えず、サーバー上の一覧と1件ごとに突き合わせる
      contacts: mergeContactLists(loadContacts(), remoteDoc?.contacts, {
        ...(remoteDoc?.contactsDeleted || {}),
        ...(config.contactTombstones || {}),
      }).contacts,
      contactsDeleted: mergeContactLists(loadContacts(), remoteDoc?.contacts, {
        ...(remoteDoc?.contactsDeleted || {}),
        ...(config.contactTombstones || {}),
      }).tombs,
      aiPatterns:
        remoteNewer('ai') && Array.isArray(remoteDoc?.aiPatterns) && remoteDoc.aiPatterns.length
          ? remoteDoc.aiPatterns
          : config.ai?.patterns || [],
      spam: spamRulesForSync(remoteDoc?.spam),
      signatures:
        remoteNewer('signatures') && remoteDoc?.signatures
          ? remoteDoc.signatures
          : Object.fromEntries(
              config.accounts.map((a) => [a.email || a.user, a.signature || ''])
            ),
      // POP3 の既読・★・↩: 丸ごと置き換えず、メール単位で新しい方を残す
      pop3: mergePop3State(pop3StateLocal(config), remoteDoc?.pop3),
      // POP3 アカウントの下書き(1通ずつ新しい方を残す)
      drafts: mergeDraftSets(draftsForSync(config), remoteDoc?.drafts, draftTombs),
      draftsDeleted: draftTombs,
      // パスワード束(アカウントごと・鍵ごと。鍵を持つPCにだけ開ける)。
      // passwords には各アカウントの最新の束を 1 つ(以前の版の PC 向け)、passwordVariants に鍵ごとの全部を置く
      ...(() => {
        const variantsOut = {};
        const keySet = new Set([...Object.keys(remoteDoc?.passwords || {}), ...Object.keys(remoteDoc?.passwordVariants || {})]);
        for (const key of keySet) variantsOut[key] = passwordVariants(remoteDoc, key);
        const withPass = config.accounts.filter((a) => a.pass);
        const localTs = localStamps.passwords || 0;
        // 束の中身は「パスワード1つずつに更新時刻を付けた形」{key: {pass, ts, auth}}(アプリの更新用トークンも)
        const bundle = Object.fromEntries(
          withPass.map((a) => [accountSyncKey(a), { pass: a.pass, ts: a.passTs || localTs, auth: a.auth === 'oauth' ? 'oauth' : 'password' }])
        );
        if (config.updateToken) bundle[UPDATE_TOKEN_KEY] = { pass: config.updateToken, ts: config.updateTokenTs || 0, auth: 'token' };
        const canon = (o) =>
          JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k].pass, o[k].ts, o[k].auth || 'password']));
        if (withPass.length) {
          for (const t of getSyncAccounts()) {
            const key = accountSyncKey(t);
            // 認証に失敗している鍵(古いパスワード等)では新しく束を作らない
            const h = accountHealth.get(t.id);
            const authFailing = h?.failing && !h.network;
            const list = variantsOut[key] || [];
            // いまの鍵の束は作る/更新する。変える前の鍵の束は、残っていれば中身だけ新しくする
            // (古い鍵しか知らない PC にも、新しい鍵を届けるため)
            for (const secret of secretsOf(t)) {
              const kid = kidOf(secret);
              const isCurrent = secret === t.pass;
              let idx = list.findIndex((v) => v.kid === kid);
              if (idx < 0) idx = list.findIndex((v) => !v.kid && decryptVariant(v, [secret])); // 以前の版の束
              if (idx < 0 && (!isCurrent || authFailing)) continue;
              const old = idx >= 0 ? list[idx] : null;
              const oldBundle = old ? normalizeBundle(decryptVariant(old, [secret]) || {}, old.ts || 0) : null;
              const merged = { ...(oldBundle || {}) };
              for (const [k, v] of Object.entries(bundle)) {
                if (!merged[k] || v.ts >= merged[k].ts) merged[k] = v;
              }
              const fresh = old && old.kid === kid && Date.now() - (old.at || 0) < VARIANT_REFRESH_MS;
              if (oldBundle && canon(merged) === canon(oldBundle) && fresh) continue; // 変化なし
              const ts = Math.max(0, ...Object.values(merged).map((v) => v.ts || 0));
              const variant = { ts, kid, at: Date.now(), by: os.hostname(), keys: Object.keys(merged).sort(), ...encryptJson(merged, secret) };
              if (idx >= 0) list[idx] = variant;
              else list.push(variant);
            }
            variantsOut[key] = list;
          }
        }
        const passwords = {};
        for (const [key, list0] of Object.entries(variantsOut)) {
          const list = list0
            .filter((v) => Date.now() - (v.at || v.ts || 0) < VARIANT_KEEP_MS || list0.length === 1)
            .sort((a, b) => (b.at || b.ts || 0) - (a.at || a.ts || 0))
            .slice(0, VARIANT_MAX);
          variantsOut[key] = list;
          if (list.length) passwords[key] = list[0];
        }
        return { passwords, passwordVariants: variantsOut };
      })(),
      // 新しい PC へのパスワードの受け渡し(依頼と、許可された分)
      joinRequests: (() => {
        const out = {};
        for (const [id, r] of Object.entries(remoteDoc?.joinRequests || {})) {
          if (Date.now() - (r?.at || 0) > JOIN_TTL_MS || config.joinDenied?.[id] || config.joinConsumed?.[id]) continue;
          out[id] = r;
        }
        const mine = config.joinRequest;
        if (mine && !config.joinConsumed?.[mine.id]) {
          out[mine.id] = { host: os.hostname(), pub: mine.pub, at: mine.at, code: mine.code, missing: mine.missing, proofs: mine.proofs || {} };
        }
        return out;
      })(),
      // POP3 のアカウントのサーバーが IMAP に対応しているかの確認結果(ドメインごと。中身はサーバー名とポートだけ)
      syncImapProbes: (() => {
        const out = { ...(remoteDoc?.syncImapProbes || {}) };
        for (const a of config.accounts) {
          const p = a.syncImapProbe;
          const domain = String(a.email || a.user || '').toLowerCase().split('@')[1];
          if (!isPop3(a) || !p || !domain) continue;
          if (out[domain] && (out[domain].at || 0) >= p.at) continue;
          out[domain] = { ok: p.ok, host: a.syncImap?.host || '', port: a.syncImap?.port || 0, secure: a.syncImap?.secure !== false, mailbox: a.syncImap?.mailbox || '', at: p.at, by: os.hostname(), error: p.error || '' };
        }
        return out;
      })(),
      // 古い版で動いている PC の覚え書き(待っている PC の画面に「どの PC を更新すればよいか」を出すため)
      oldPeers: (() => {
        const out = {};
        for (const [host, o] of [...Object.entries(remoteDoc?.oldPeers || {}), ...Object.entries(config.oldPeers || {})]) {
          if (!o?.version || Date.now() - (o.at || 0) > OLD_PEER_KEEP_MS) continue;
          if (!out[host] || (out[host].at || 0) < (o.at || 0)) out[host] = { version: String(o.version), at: o.at || 0 };
        }
        return out;
      })(),
      // パスワードを渡せる PC の一覧(自動の受け渡しで、証明をその PC あてに暗号化するための公開鍵)
      devices: (() => {
        const out = {};
        for (const [id, d] of Object.entries(remoteDoc?.devices || {})) {
          if (Date.now() - (d?.at || 0) < VARIANT_KEEP_MS) out[id] = d;
        }
        const gives = Object.keys(secretItems(config)).filter(Boolean).sort();
        if (config.deviceId && config.deviceKey?.pub && gives.length) {
          const prev = out[config.deviceId];
          const same = prev && prev.pub === config.deviceKey.pub && JSON.stringify(prev.gives) === JSON.stringify(gives) && Date.now() - (prev.at || 0) < VARIANT_REFRESH_MS;
          if (!same) out[config.deviceId] = { host: os.hostname(), pub: config.deviceKey.pub, gives, at: Date.now() };
        }
        return out;
      })(),
      joinGrants: (() => {
        const out = {};
        for (const [id, g] of Object.entries(remoteDoc?.joinGrants || {})) {
          if (Date.now() - (g?.at || 0) > JOIN_TTL_MS || config.joinConsumed?.[id]) continue;
          out[id] = g;
        }
        // 自分が許可した分は、依頼がまだ残っている(相手がまだ受け取っていない)間だけ置き続ける
        for (const [id, g] of Object.entries(config.joinGrantsOut || {})) {
          if (!remoteDoc?.joinRequests?.[id] && remoteDoc) continue;
          if (!out[id]) out[id] = g;
        }
        return out;
      })(),
    };
    // 内容がサーバー上のものと同じなら保存し直さない(「受信」や画面復帰のたびに
    // 同じ内容を保存すると、Gmail のゴミ箱に同期データが日に何百通も溜まるため)
    const strip = (d) => {
      const { savedAt, savedBy, savedVersion, ...rest } = d || {};
      return rest;
    };
    if (remoteDoc && latestUid && canonicalJson(strip(doc)) === canonicalJson(strip(remoteDoc))) {
      const extra = oldUids.filter((u) => u !== latestUid);
      if (extra.length) {
        const trash = await findSpecialBox(client, '\\Trash');
        const lock = await client.getMailboxLock(client.syncMailbox || SYNC_MAILBOX);
        try {
          if (trash) await client.messageMove(extra.join(','), trash, { uid: true });
          else await client.messageDelete(extra.join(','), { uid: true });
        } finally {
          lock.release();
        }
      }
      return 'skipped';
    }
    // 書き込みが要る。数秒前の写しをもとに組み立てていた場合は、ほかの PC がそのあいだに保存した分を
    // 上書きしないよう、いまのサーバーの内容を読み直してから組み立て直す
    if (fromSnapshot) return pushToClient(client, account, { fresh: true });
    syncSnapshots.delete(account.id); // これから書き換えるので、写しは捨てる
    // 以前は差出人=宛先・本文が base64 の塊という形だったため Gmail に
    // 迷惑メール扱いされやすかった。説明文+添付(settings.json)の自然な形にする
    const addr = account.email || account.user;
    const raw = await new MailComposer({
      from: `"シンプル同期メール" <${addr}>`,
      to: addr,
      subject: SYNC_SUBJECT,
      text:
        'このメールは「シンプル同期メール」が複数のPCで設定(アドレス帳・署名・既読状態など)を\n' +
        '共有するために自動で保存しているものです。添付の settings.json に設定が入っています。\n' +
        '削除すると同期がやり直しになるため、そのままにしておいてください。\n' +
        '(専用フォルダ SimpleSyncMail に保存されます。通常は画面に表示されません)',
      attachments: [
        {
          filename: 'settings.json',
          contentType: 'application/json',
          content: Buffer.from(JSON.stringify(doc), 'utf8'),
        },
      ],
      headers: { 'X-Mailer': 'SimpleSyncMail', 'Auto-Submitted': 'auto-generated' },
    })
      .compile()
      .build();
    const appended = await client.append(client.syncMailbox || SYNC_MAILBOX, raw, ['\\Seen']);
    // Gmail が迷惑メールに分類しても、迷惑ラベルを外して隠しフォルダだけに残す
    if (appended?.uid && client.capabilities?.has('X-GM-EXT-1')) {
      const lock = await client.getMailboxLock(client.syncMailbox || SYNC_MAILBOX);
      try {
        await client.messageFlagsRemove(String(appended.uid), ['\\Spam'], { uid: true, useLabels: true });
      } catch {
      } finally {
        lock.release();
      }
    }
    // 古い設定メッセージは1通だけ残して片付ける。Gmail ではフォルダ=ラベルなので、
    // 削除フラグでは「ラベルが外れるだけ」で本体が迷惑メール等に残ってしまう。
    // ゴミ箱へ移動すれば本当に消える(30日後に自動削除)
    if (oldUids.length) {
      const trash = await findSpecialBox(client, '\\Trash');
      const lock = await client.getMailboxLock(client.syncMailbox || SYNC_MAILBOX);
      try {
        if (trash) await client.messageMove(oldUids.join(','), trash, { uid: true });
        else await client.messageDelete(oldUids.join(','), { uid: true });
      } finally {
        lock.release();
      }
    }
    await cleanupSyncSpam(client, account).catch(() => {});
    syncSnapshots.delete(account.id);
    return 'written';
  }
}

// 以前の版が残した同期データの残骸(迷惑メールに溜まった分)を1回だけ片付ける
const syncSpamCleaned = new Set();
async function cleanupSyncSpam(client, account) {
  if (syncSpamCleaned.has(account.id)) return;
  syncSpamCleaned.add(account.id);
  const junk = await findSpecialBox(client, '\\Junk');
  const trash = await findSpecialBox(client, '\\Trash');
  if (!junk || !trash) return;
  const lock = await client.getMailboxLock(junk);
  try {
    const found = new Set();
    for (const subj of [SYNC_SUBJECT_LEGACY, SYNC_SUBJECT]) {
      const uids = await client.search({ header: { subject: subj } }, { uid: true }).catch(() => []);
      for (const u of uids || []) found.add(u);
    }
    if (found.size) {
      await client.messageMove([...found].join(','), trash, { uid: true });
      console.log(`同期データの残骸を迷惑メールからゴミ箱へ移動: ${account.email || account.user} ${found.size}件`);
    }
  } finally {
    lock.release();
  }
}

// Gmail では、フォルダ(ラベル)から消したメールは「すべてのメール」に残る。以前の版(v1.14.11 まで)は古い同期データを
// フォルダから消すだけだったので、「すべてのメール」に何百通も残っていることがある。それをゴミ箱へ移す。
// 利用者のメールを誤って動かさないよう、対象は次を全部満たすものだけ:
//   件名が同期データの件名と完全に一致 / 差出人も宛先も自分自身 / いま同期用フォルダに入っていない
// ゴミ箱へ移すだけ(Gmail では 30 日後に自動で消える。それまでは戻せる)。アカウントごと・PC ごとに 1 回だけ行う
const syncAllMailCleaned = new Set();
async function cleanupSyncAllMail(client, account) {
  if (syncAllMailCleaned.has(account.id)) return 0;
  syncAllMailCleaned.add(account.id);
  if (loadConfig().accounts.find((a) => a.id === account.id)?.legacySyncCleanup) return 0;
  const all = await findSpecialBox(client, '\\All');
  const trash = await findSpecialBox(client, '\\Trash');
  let moved = 0;
  if (all && trash) {
    const self = String(account.email || account.user || '').toLowerCase();
    const syncBox = client.syncMailbox || SYNC_MAILBOX;
    const gmail = Boolean(client.capabilities?.has?.('X-GM-EXT-1'));
    const lock = await client.getMailboxLock(all);
    try {
      const found = new Set();
      // (今の件名のものは、同期用フォルダに入っているかを見分けられる Gmail でだけ対象にする)
      for (const subj of gmail ? [SYNC_SUBJECT_LEGACY, SYNC_SUBJECT] : [SYNC_SUBJECT_LEGACY]) {
        const uids = await client.search({ header: { subject: subj } }, { uid: true }).catch(() => []);
        for (const u of uids || []) found.add(u);
      }
      const uids = [...found];
      const targets = [];
      for (let i = 0; i < uids.length; i += 200) {
        const query = { uid: true, envelope: true, ...(gmail ? { labels: true } : {}) };
        for await (const msg of client.fetch(uids.slice(i, i + 200).join(','), query, { uid: true })) {
          const env = msg.envelope || {};
          const subject = String(env.subject || '').trim();
          if (subject !== SYNC_SUBJECT_LEGACY && subject !== SYNC_SUBJECT) continue; // 件名が完全に一致するものだけ
          const from = String(env.from?.[0]?.address || '').toLowerCase();
          const to = String(env.to?.[0]?.address || '').toLowerCase();
          if (!self || from !== self || to !== self || (env.to || []).length !== 1) continue; // 自分から自分あてだけ
          if (msg.labels && [...msg.labels].some((l) => l === syncBox)) continue; // いま使っている同期データには触らない
          targets.push(msg.uid);
        }
      }
      for (let i = 0; i < targets.length; i += 100) {
        const chunk = targets.slice(i, i + 100);
        await client.messageMove(chunk.join(','), trash, { uid: true });
        moved += chunk.length;
      }
    } finally {
      lock.release();
    }
  }
  const config = loadConfig();
  const cur = config.accounts.find((a) => a.id === account.id);
  if (cur) {
    cur.legacySyncCleanup = { at: Date.now(), moved };
    saveConfig(config);
  }
  if (moved) {
    console.log(`古い同期データを「すべてのメール」からゴミ箱へ移動: ${account.email || account.user} ${moved}件`);
    syncStatus.legacyCleanups = [...(syncStatus.legacyCleanups || []), { account: account.email || account.user, moved, at: Date.now() }];
  }
  return moved;
}

// 同期機能より前に作られたデータにタイムスタンプを付けてサーバーへ載せる
function bootstrapSyncStamps() {
  const config = loadConfig();
  const stamps = getSyncStamps(config);
  let dirty = false;
  if (config.accounts.length && !stamps.accounts) {
    stamps.accounts = Date.now();
    dirty = true;
  }
  if (loadContacts().length && !stamps.contacts) {
    stamps.contacts = Date.now();
    dirty = true;
  }
  if (config.ai?.patterns?.length && !stamps.ai) {
    stamps.ai = Date.now();
    dirty = true;
  }
  if (config.accounts.some((a) => a.signature) && !stamps.signatures) {
    stamps.signatures = Date.now();
    dirty = true;
  }
  if (config.accounts.some((a) => a.pass) && !stamps.passwords) {
    stamps.passwords = Date.now();
    dirty = true;
  }
  if (dirty) {
    config.syncStamps = stamps;
    saveConfig(config);
    scheduleSyncPush();
    console.log('設定同期: 既存の設定をサーバーへ保存します');
  }
}

// 同期の状況(設定画面で表示。既読が他のPCに届かない等の切り分け用)
function readUpdateStatus() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'mailapp-update.json'), 'utf8'));
  } catch {
    return null; // 監視役(scripts/start.js)経由で起動していない
  }
}

// 画面の「今すぐ更新」: 監視役(scripts/start.js)に更新と立ち上げ直しを頼む
app.post('/api/update/now', (req, res) => {
  const supervised = fs.existsSync(path.join(__dirname, 'mailapp-supervisor.pid'));
  if (!supervised) {
    return res.status(400).json({
      error: '起動スクリプト(MailApp)経由で動いていないため、ここからは更新できません。MailApp を起動し直してください',
    });
  }
  try {
    fs.writeFileSync(path.join(__dirname, 'mailapp-update-request'), String(Date.now()));
    res.json({ ok: true, version: APP_VERSION });
  } catch (err) {
    res.status(500).json({ error: `更新の依頼を書き込めませんでした: ${err.message}` });
  }
});

app.get('/api/sync/status', (req, res) => {
  res.json({
    ...syncStatus,
    hostname: os.hostname(),
    version: APP_VERSION,
    update: readUpdateStatus(),
    // 通常の更新(git)ができなくても、インストーラーを自動で取ってきて入れ直せる PC か
    installerUpdate: require('./lib/installer-update').supported(__dirname),
    // 窓を開いた・開かなかった判断の記録(二重に開く不具合を後から確かめるため)
    windowLog: require('./lib/find-window').readWindowLog(12),
    // 時間のかかった処理の記録(直近)
    slow: slowLog.slice(-12),
    // 暗号の鍵の計算: 頼まれた回数と、実際に計算した回数(覚えていたものを使えば計算しない)
    keyDerivations: { ...scryptStats },
    // 同期の置き場に使っているアカウントと、POP3 のアカウントが同期に使えるかどうか
    syncVia: getSyncAccounts().map((a) => a.email || a.user),
    pop3Sync: loadConfig()
      .accounts.filter((a) => isPop3(a) && a.pass)
      .map((a) => ({
        email: a.email || a.user,
        ok: Boolean(a.syncImap),
        host: a.syncImap?.host || '',
        port: a.syncImap?.port || 0,
        checkedAt: a.syncImapProbe?.at || 0,
        error: a.syncImapProbe?.error || '',
      })),
  });
});

// 手動同期(受信→送信)
// (画面に戻ったとき・「受信」を押したときに呼ばれる。同時に何度も来ても、同期は 1 回だけ動かして結果を分け合う)
let syncNowRunning = null;
function syncNowOnce() {
  if (!syncNowRunning) {
    syncNowRunning = (async () => {
      const t0 = Date.now();
      let r;
      let tPush = t0;
      try {
        r = await syncPull();
        tPush = Date.now();
        await syncPush();
        return r;
      } finally {
        // 時間がかかったときは内訳を残す(どこで時間がかかったかを「同期の状況」で確かめられるように)
        const total = Date.now() - t0;
        if (total >= SLOW_REQUEST_MS) {
          const sec = (ms) => `${(ms / 1000).toFixed(1)}`;
          const p = syncStatus.lastPullTimings || {};
          const slowest = (list) => [...(list || [])].sort((a, b) => b.ms - a.ms)[0];
          const sr = slowest(p.reads);
          const pushes = syncStatus.lastPushTimings || [];
          const sp = slowest(pushes);
          // (画面では「POST /api/sync/now」の行の下に出したいので、その記録(応答を返したあと)より後に残す)
          setTimeout(() => noteSlow(
            'sync',
            `読み込み ${sec(p.readMs || 0)} 秒${sr ? `(最も遅い ${sr.who} ${sec(sr.ms)} 秒${sr.count !== undefined ? `・同期用フォルダ ${sr.count} 通${sr.downloaded ? '・中身を取り直し' : ''}` : ''})` : ''} / 反映 ${sec(p.applyMs || 0)} 秒 / ` +
              `送信 ${sec(Date.now() - tPush)} 秒(書き込み ${pushes.filter((x) => x.written).length} 件${sp ? `、最も遅い ${sp.who} ${sec(sp.ms)} 秒` : ''})`,
            total
          ), 300);
        }
      }
    })().finally(() => {
      syncNowRunning = null;
    });
  }
  return syncNowRunning;
}
app.post('/api/sync/now', async (req, res) => {
  try {
    const r = await syncNowOnce();
    res.json({
      ok: true,
      pulled: Boolean(r?.changed),
      via: r?.via || [], // どのアカウントのサーバー経由で同期したか(診断用)
      errors: r?.errors || [],
      status: { ...syncStatus, hostname: os.hostname(), version: APP_VERSION, update: readUpdateStatus() },
    });
  } catch (err) {
    res.status(502).json({ error: `設定同期に失敗しました: ${err.message}` });
  }
});

// ---- API: 設定・アカウント ----

const APP_VERSION = require('./package.json').version;
const BOOT_ID = crypto.randomUUID().slice(0, 8);

// ---- 組織(病院など)のメールのかんたん設定 ----
// メールアドレスの頭の部分(@ より前)とパスワードだけで設定できるよう、ドメインごとのサーバー設定を持てる。
// 設定は org-presets.json(アプリのフォルダ直下)に置く。このファイルは職員用のブランチ(staff)にだけあり、
// メインには無い(= メインでは「かんたん設定」のボタンは出ない)
const ORG_PRESETS = (() => {
  const valid = (list) =>
    (Array.isArray(list) ? list : []).filter((o) => o && o.domain && o.imap && o.imap.host && o.smtp && o.smtp.host);
  if (process.env.ORG_PRESETS_JSON) {
    try {
      return valid(JSON.parse(process.env.ORG_PRESETS_JSON));
    } catch {}
  }
  try {
    return valid(JSON.parse(fs.readFileSync(path.join(__dirname, 'org-presets.json'), 'utf8')));
  } catch {}
  return [];
})();
// どちらの版か(職員用のブランチには org-presets.json がある)
const IS_STAFF_EDITION = fs.existsSync(path.join(__dirname, 'org-presets.json'));
// 職員向けの説明書(これも職員用のブランチにだけある)
const STAFF_MANUAL = path.join(__dirname, 'docs', 'staff-manual.pdf');
app.get('/staff-manual.pdf', (req, res) => {
  res.sendFile(STAFF_MANUAL, (err) => {
    if (err && !res.headersSent) res.status(404).send('説明書が見つかりません');
  });
});

app.get('/api/config', (req, res) => {
  const config = loadConfig();
  res.json({
    orgPresets: ORG_PRESETS, // 「頭の部分とパスワードだけ」で設定できるドメイン
    edition: IS_STAFF_EDITION ? 'staff' : 'main', // 右下の版の表示に出す
    // 版の番号に添える呼び名(org-presets.json の先頭の editionLabel。例: 「安藤病院職員用」)
    editionLabel: IS_STAFF_EDITION ? String(ORG_PRESETS[0]?.editionLabel || '職員用') : '',
    orgManual: ORG_PRESETS.length > 0 && fs.existsSync(STAFF_MANUAL), // 職員向けの説明書があるか
    configured: config.accounts.length > 0,
    accounts: config.accounts.map(accountSummary),
    version: APP_VERSION, // 動作中のバージョン(更新の反映確認用)
    update: readUpdateStatus(), // 新しい版があるか(右下の版数に「最新版 / クリックで更新」を最初から出すため)
    // 本体が起動するたびに変わる印。別ウィンドウ(メール表示・作成)は開いたときの印を持っておき、
    // Chrome が前回の窓を開き直したもの(残りもの)かどうかを見分ける
    bootId: BOOT_ID,
    openWith: config.openWith || {}, // 添付ファイルを開くアプリ(このPCだけの設定)
    localClient: isLoopbackRequest(req), // 画面と本体が同じPC(アプリで開くが使える)
  });
});

// ---- 添付ファイルを指定のアプリで開く(このPCだけの設定。他のPCへは同期しない) ----
// 画面(ブラウザ)と本体が同じPCで動いているときだけ使える。iPad など別の端末からは
// 従来どおりダウンロードになる
function isLoopbackRequest(req) {
  const ip = String(req.ip || req.socket?.remoteAddress || '');
  return /^(::1|127\.\d+\.\d+\.\d+|::ffff:127\.\d+\.\d+\.\d+)$/.test(ip);
}

const OPEN_WITH_EXTS = ['pdf'];

// 接続の自動診断: 保存前の入力内容(またはパスワード空欄なら保存済みの値)で、
// 名前解決・接続・ログイン・SMTP を順に調べ、原因と対処を返す
const { diagnoseAccount } = require('./lib/diagnose');
app.post('/api/accounts/diagnose', async (req, res) => {
  const b = req.body || {};
  const config = loadConfig();
  const existing = b.id ? config.accounts.find((a) => a.id === b.id) : null;
  const user = String(b.user || b.email || existing?.user || '').trim();
  const pass = String(b.pass || '') || existing?.pass || '';
  if (!user || !b.imap?.host) return res.status(400).json({ error: 'メールアドレスと受信サーバーを入力してください' });
  const useOauth = !String(b.pass || '') && isOauth(existing);
  const label = oauthLabelOf(existing || { oauthProvider: b.oauthProvider, imap: b.imap });
  if (!pass) {
    return res.status(400).json({
      error: existing?.auth === 'oauth' || b.auth === 'oauth' ? `まだ ${label} でログインしていません。「${label} でログイン」を押してください` : 'パスワードを入力してください',
    });
  }
  let accessToken = '';
  let oauthCheck = null;
  if (useOauth) {
    try {
      accessToken = await getAccessToken(existing);
      oauthCheck = { name: `${label} のアクセストークン取得(${existing.oauthEmail || user})`, ok: true, detail: '' };
    } catch (e) {
      return res.json({
        checks: [{ name: `${label} のアクセストークン取得`, ok: false, detail: e.message }],
        verdict: { title: `${label} のログインが使えません`, severity: 'error', kind: 'account', steps: [e.message, `この画面の「${label} でログイン」を押して、${user} でログインし直してください`] },
      });
    }
  }
  const acc = {
    user,
    pass,
    auth: useOauth ? 'oauth' : 'password',
    oauthProvider: useOauth ? oauthProviderOf(existing) : '',
    accessToken,
    type: b.type === 'pop3' ? 'pop3' : 'imap',
    imap: {
      host: String(b.imap.host).trim(),
      port: Number(b.imap.port) || (b.type === 'pop3' ? 995 : 993),
      secure: b.imap.secure !== undefined ? Boolean(b.imap.secure) : ![143, 110].includes(Number(b.imap.port)),
    },
    smtp: b.smtp?.host
      ? {
          host: String(b.smtp.host).trim(),
          port: Number(b.smtp.port) || 465,
          secure: b.smtp.secure !== undefined ? Boolean(b.smtp.secure) : Number(b.smtp.port) === 465,
        }
      : null,
  };
  try {
    const result = await diagnoseAccount(acc);
    if (oauthCheck) result.checks.unshift(oauthCheck);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: `診断に失敗しました: ${err.message}` });
  }
});

// ---- Google / Microsoft でログイン(OAuth) の入口 ----
// :provider は google か microsoft。仕組みは同じで、許可画面の場所・スコープ・シークレットの有無だけが違う
const OAUTH_PROVIDER_PATH = '/api/oauth/:provider(google|microsoft)';

app.get(OAUTH_PROVIDER_PATH, (req, res) => {
  const provider = req.params.provider;
  const { clientId, builtIn } = oauthClient(null, provider);
  res.json({
    provider,
    configured: Boolean(clientId),
    clientId,
    builtIn: Boolean(builtIn),
    redirectUri: oauthRedirectUri(provider),
    authUrl: provider === 'microsoft' ? MS_AUTH_URL : GOOGLE_AUTH_URL,
  });
});

app.post(OAUTH_PROVIDER_PATH, (req, res) => {
  const provider = req.params.provider;
  const clientId = String(req.body?.clientId || '').trim();
  const clientSecret = String(req.body?.clientSecret || '').trim();
  const config = loadConfig();
  if (provider === 'microsoft') {
    // 空欄で保存したら本体に組み込みの ID に戻す
    if (clientId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientId)) {
      return res.status(400).json({ error: 'Microsoft のクライアント ID(アプリケーション ID)は 8-4-4-4-12 桁の形です(例: 1234abcd-…)' });
    }
    if (!clientId && !MS_BUILTIN_CLIENT_ID) return res.status(400).json({ error: 'クライアント ID を入力してください' });
    config.oauth = { ...(config.oauth || {}), microsoft: { clientId, updatedAt: Date.now() } };
  } else {
    if (!clientId) return res.status(400).json({ error: 'クライアント ID を入力してください' });
    config.oauth = { ...(config.oauth || {}), google: { clientId, clientSecret, updatedAt: Date.now() } };
  }
  saveConfig(config);
  oauthTokens.clear();
  markSync('oauth');
  const now = oauthClient(config, provider);
  res.json({ ok: true, configured: Boolean(now.clientId), clientId: now.clientId, builtIn: Boolean(now.builtIn) });
});

// ログイン開始: ブラウザを許可画面へ送る(このPCのブラウザからだけ)
app.get(`${OAUTH_PROVIDER_PATH}/start`, (req, res) => {
  const provider = req.params.provider;
  const label = OAUTH_LABEL[provider];
  if (!isLoopbackRequest(req)) return res.status(403).send('このPCのブラウザから開いてください');
  const config = loadConfig();
  const account = config.accounts.find((a) => a.id === String(req.query.account || ''));
  if (!account) return res.status(404).send('アカウントが見つかりません');
  const { clientId } = oauthClient(config, provider);
  if (!clientId) {
    return res
      .status(400)
      .send(
        provider === 'microsoft'
          ? 'Microsoft のクライアント ID が設定されていません。設定画面の「Microsoft のアプリ登録」に入力してください'
          : 'Google のクライアント ID が設定されていません。設定画面の「Google Cloud のクライアント設定」に入力してください'
      );
  }
  for (const [k, v] of oauthPending) if (Date.now() - v.createdAt > 15 * 60 * 1000) oauthPending.delete(k);
  const state = crypto.randomBytes(16).toString('base64url');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  oauthPending.set(state, { accountId: account.id, verifier, createdAt: Date.now(), provider });
  const common = {
    client_id: clientId,
    redirect_uri: oauthRedirectUri(provider),
    response_type: 'code',
    login_hint: account.email || account.user, // 正しいアカウントを選んだ状態で開く
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  };
  const url = new URL(provider === 'microsoft' ? MS_AUTH_URL : GOOGLE_AUTH_URL);
  url.search = new URLSearchParams(
    provider === 'microsoft'
      ? { ...common, scope: MS_SCOPES, response_mode: 'query' }
      : { ...common, scope: OAUTH_SCOPES, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' }
  ).toString();
  console.log(`${label} ログイン: ${account.email || account.user} の許可画面を開きます`);
  res.redirect(url.toString());
});

function oauthResultPage(ok, title, detail) {
  const color = ok ? '#1a7f37' : '#b42318';
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>シンプル同期メール</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:60px auto;padding:0 20px;line-height:1.7}h1{font-size:20px;color:${color}}p{white-space:pre-wrap}button{font-size:14px;padding:6px 14px}</style></head>
<body><h1>${ok ? '✅' : '⚠️'} ${title}</h1><p>${detail}</p>
<p>${ok ? 'この窓は閉じてください(自動で閉じます)。' : 'この窓を閉じて、アプリの設定画面からやり直してください。'}</p>
<button onclick="window.close()">閉じる</button>
${ok ? '<script>setTimeout(function(){window.close()},1500)</script>' : ''}</body></html>`;
}

app.get(`${OAUTH_PROVIDER_PATH}/callback`, async (req, res) => {
  const provider = req.params.provider;
  const label = OAUTH_LABEL[provider];
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const pending = oauthPending.get(String(req.query.state || ''));
  oauthPending.delete(String(req.query.state || ''));
  if (req.query.error) {
    const desc = String(req.query.error_description || '').split(/\r?\n/)[0].slice(0, 300);
    const cancelled = /access_denied|consent_required/.test(String(req.query.error));
    return res
      .status(400)
      .send(
        oauthResultPage(
          false,
          `${label} でログインできませんでした`,
          esc(`${label} からの応答: ${req.query.error}${desc ? `\n${desc}` : ''}${cancelled ? '\n許可の画面で「キャンセル」や「いいえ」を押した場合は、もう一度ログインして「はい(許可)」を押してください。' : ''}`)
        )
      );
  }
  if (!pending || !req.query.code || pending.provider !== provider) {
    return res.status(400).send(oauthResultPage(false, 'ログインの手続きが見つかりません', `時間切れか、別の窓で始めた手続きです。設定画面から「${label} でログイン」をやり直してください`));
  }
  const config = loadConfig();
  const account = config.accounts.find((a) => a.id === pending.accountId);
  if (!account) return res.status(404).send(oauthResultPage(false, 'アカウントが見つかりません', ''));
  const { clientId, clientSecret } = oauthClient(config, provider);
  let json;
  try {
    json = await oauthTokenRequest(
      provider === 'microsoft'
        ? {
            client_id: clientId,
            scope: MS_SCOPES,
            code: String(req.query.code),
            code_verifier: pending.verifier,
            grant_type: 'authorization_code',
            redirect_uri: oauthRedirectUri(provider),
          }
        : {
            client_id: clientId,
            client_secret: clientSecret,
            code: String(req.query.code),
            code_verifier: pending.verifier,
            grant_type: 'authorization_code',
            redirect_uri: oauthRedirectUri(provider),
          },
      provider
    );
  } catch (e) {
    return res.status(400).send(oauthResultPage(false, `${label} からトークンを受け取れませんでした`, esc(e.message)));
  }
  const email = emailFromIdToken(json.id_token);
  const want = String(account.email || account.user || '').toLowerCase();
  if (email && want && email !== want) {
    console.log(`${label} ログイン: 別のアカウント(${email})でログインされたため拒否しました(必要: ${want})`);
    return res.status(400).send(
      oauthResultPage(
        false,
        `別の ${label} アカウントでログインされました`,
        esc(`ログインしたのは「${email}」ですが、このアカウントは「${want}」です。\nもう一度「${label} でログイン」を押し、${label} の画面で ${want} を選んでください(違うアカウントが出たら「別のアカウントを使用」を選びます)。`)
      )
    );
  }
  if (!json.refresh_token) {
    return res.status(400).send(
      oauthResultPage(
        false,
        `${label} から更新トークンが届きませんでした`,
        provider === 'microsoft'
          ? '許可画面で「はい」を押したか確認し、もう一度お試しください。それでも出ない場合は account.live.com/consent/Manage でこのアプリのアクセスを削除してからやり直してください'
          : '許可画面で「許可」を押したか確認し、もう一度お試しください。それでも出ない場合は myaccount.google.com/permissions でこのアプリのアクセスを削除してからやり直してください'
      )
    );
  }
  if (account.pass && account.pass !== json.refresh_token) rememberPrevSecret(account);
  account.auth = 'oauth';
  account.oauthProvider = provider;
  account.pass = json.refresh_token;
  account.passTs = Date.now();
  delete account.oauthRt;
  account.oauthEmail = email || want;
  oauthTokens.set(account.id, {
    accessToken: json.access_token,
    expiresAt: Date.now() + (Number(json.expires_in) || 3600) * 1000,
    refreshToken: json.refresh_token,
    idToken: json.id_token || '',
  });
  saveConfig(config);
  pop3AuthFailedAt.delete(account.id);
  noteAccountOk(account);
  markSync('passwords');
  markSync('accounts');
  console.log(`${label} ログイン: ${account.email || account.user} を OAuth に切り替えました`);
  if (!process.env.SYNC_DISABLED) setTimeout(() => syncPull().catch(() => {}), 300);
  res.send(oauthResultPage(true, `${label} でログインできました`, esc(`${account.email || account.user} をこの方式で使います。他の PC にも同期で届きます。`)));
});

// ---- アプリの更新用トークン(GitHub の読み取り専用。全PC共通) ----
app.get('/api/update-token', (req, res) => {
  const config = loadConfig();
  res.json({ configured: Boolean(config.updateToken), at: config.updateTokenTs || 0 });
});
app.post('/api/update-token', async (req, res) => {
  const token = String(req.body?.token || '').trim();
  const config = loadConfig();
  if (!token) {
    delete config.updateToken;
    config.updateTokenTs = Date.now();
    saveConfig(config);
    return res.json({ ok: true, configured: false });
  }
  // 実際にアプリの置き場所を読めるか確かめる
  try {
    const r = await fetch(`${process.env.GITHUB_API_URL || 'https://api.github.com'}/repos/hidetako/mail_app`, {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'simple-sync-mail', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(15 * 1000),
    });
    if (!r.ok) {
      return res.status(400).json({ error: `このトークンではアプリの置き場所を読めません(GitHub の応答 ${r.status})。対象のリポジトリ(mail_app)と「Contents: 読み取り」の権限を確認してください` });
    }
  } catch (e) {
    return res.status(400).json({ error: `GitHub に接続できませんでした(${e.message})` });
  }
  config.updateToken = token;
  config.updateTokenTs = Date.now();
  saveConfig(config);
  markSync('passwords'); // 全 PC に(暗号化して)届ける
  res.json({ ok: true, configured: true });
});

// ---- パスワードの受け渡し: 許可・拒否(このPCの画面からだけ) ----
app.post('/api/join/:id/approve', async (req, res) => {
  if (!isLoopbackRequest(req)) return res.status(403).json({ error: 'このPCの画面から操作してください' });
  const r = joinSeen.get(String(req.params.id));
  if (!r) return res.status(404).json({ error: '依頼が見つかりません(すでに受け取り済みか、期限切れです)' });
  if (joinCode(r.pub) !== r.code) return res.status(400).json({ error: '依頼の確認コードが合いません。拒否してください' });
  const config = loadConfig();
  const items = secretItems(config);
  config.joinGrantsOut = { ...(config.joinGrantsOut || {}), [r.id]: { by: os.hostname(), at: Date.now(), ...sealJoinGrant(items, r.pub) } };
  config.joinHandled = { ...(config.joinHandled || {}), [r.id]: Date.now() };
  saveConfig(config);
  joinSeen.delete(r.id);
  console.log(`パスワードの受け渡しを許可しました: ${r.host}(確認コード ${r.code})`);
  await syncPush().catch(() => {});
  res.json({ ok: true, host: r.host });
});

app.post('/api/join/:id/deny', async (req, res) => {
  if (!isLoopbackRequest(req)) return res.status(403).json({ error: 'このPCの画面から操作してください' });
  const id = String(req.params.id);
  const r = joinSeen.get(id);
  const config = loadConfig();
  config.joinHandled = { ...(config.joinHandled || {}), [id]: Date.now() };
  config.joinDenied = { ...(config.joinDenied || {}), [id]: Date.now() };
  saveConfig(config);
  joinSeen.delete(id);
  console.log(`パスワードの受け渡しを拒否しました: ${r?.host || id}`);
  await syncPush().catch(() => {});
  res.json({ ok: true });
});

// 認証方式を戻す(パスワード方式へ)。パスワードは未設定になるので入れ直してもらう
app.post('/api/accounts/:id/auth-method', (req, res) => {
  const config = loadConfig();
  const account = config.accounts.find((a) => a.id === req.params.id);
  if (!account) return res.status(404).json({ error: 'アカウントが見つかりません' });
  const auth = req.body?.auth === 'oauth' ? 'oauth' : 'password';
  if ((account.auth === 'oauth') === (auth === 'oauth')) return res.json({ ok: true, account: accountSummary(account) });
  rememberPrevSecret(account);
  account.auth = auth;
  account.pass = ''; // 方式が変わるので秘密も入れ直し(OAuth はログイン、パスワードは入力)
  account.passTs = Date.now();
  oauthTokens.delete(account.id);
  saveConfig(config);
  markSync('accounts');
  res.json({ ok: true, account: accountSummary(account) });
});

// (apps: この PC に入っている、その種類のファイルを開けるアプリの一覧。chooser: Windows の「プログラムから開く」を使えるか)
app.get('/api/open-with', async (req, res) => {
  const local = isLoopbackRequest(req);
  const openApps = require('./lib/open-apps');
  const apps = {};
  if (local) for (const ext of OPEN_WITH_EXTS) apps[ext] = await openApps.listOpenApps(ext).catch(() => []);
  res.json({ openWith: loadConfig().openWith || {}, localClient: local, apps, chooser: local && openApps.chooserAvailable() });
});

app.post('/api/open-with', (req, res) => {
  const body = req.body || {};
  const config = loadConfig();
  const out = { ...(config.openWith || {}) };
  for (const ext of OPEN_WITH_EXTS) {
    if (!(ext in body)) continue;
    const v = String(body[ext] || '').trim();
    if (!v) {
      delete out[ext]; // 空欄 = ブラウザでダウンロード(従来どおり)
    } else if (v === 'default') {
      out[ext] = 'default'; // OS の既定のアプリ
    } else {
      if (!fs.existsSync(v)) {
        return res.status(400).json({ error: `アプリが見つかりません: ${v}` });
      }
      out[ext] = v;
    }
  }
  config.openWith = out;
  saveConfig(config);
  res.json({ ok: true, openWith: out });
});

function safeFileName(name) {
  const base = String(name || 'attachment')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .trim();
  return base || 'attachment';
}

// ファイルを OS の既定のアプリ、または指定したアプリで開く
// (app が 'chooser' なら、Windows の「プログラムから開く」= アプリを選ぶ画面を出す)
function openFileWithApp(file, app) {
  const { spawn } = require('child_process');
  let child;
  if (app === 'chooser') {
    // (ファイルの場所は引用符で囲まずにそのまま渡す。囲むと「見つかりません」になる)
    child = spawn('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', file], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true });
  } else if (app && app !== 'default') {
    child = spawn(app, [file], { detached: true, stdio: 'ignore' });
  } else if (process.platform === 'win32') {
    child = spawn('cmd', ['/c', 'start', '', file], { detached: true, stdio: 'ignore', windowsHide: true });
  } else if (process.platform === 'darwin') {
    child = spawn('open', [file], { detached: true, stdio: 'ignore' });
  } else {
    child = spawn('xdg-open', [file], { detached: true, stdio: 'ignore' });
  }
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

app.post('/api/attachments/open', async (req, res, next) => {
  // app: 今回だけ使うアプリ('default' = 既定のアプリ / 'chooser' = Windows の選ぶ画面 / 一覧にあるアプリの場所)。
  //      省くと、設定してある「いつものアプリ」で開く
  const { account: accountId, mailbox = 'INBOX', uid, idx, app: pick } = req.body || {};
  try {
    if (!isLoopbackRequest(req)) {
      return res.status(403).json({ error: '別の端末からはアプリで開けません。ダウンロードしてください', localOnly: true });
    }
    const account = getAccount(accountId);
    const parsed = await parseFullMessage(account, String(uid), mailbox);
    const att = (parsed.attachments || [])[Number(idx)];
    if (!att) return res.status(404).json({ error: '添付ファイルが見つかりません' });
    const name = safeFileName(att.filename || generatedName(att.contentType, Number(idx) + 1));
    const ext = (name.split('.').pop() || '').toLowerCase();
    const configured = (loadConfig().openWith || {})[ext];
    let app = configured;
    if (pick) {
      // 今回だけ別のアプリで開く。動かせるのは、既定のアプリ・選ぶ画面・この PC の一覧にあるアプリ・設定済みのアプリだけ
      // (画面から任意のプログラムを起動できないようにする)
      const openApps = require('./lib/open-apps');
      if (!OPEN_WITH_EXTS.includes(ext)) return res.status(400).json({ error: 'この種類のファイルは、アプリを選んで開けません' });
      if (pick === 'chooser') {
        if (!openApps.chooserAvailable()) return res.status(400).json({ error: 'アプリを選ぶ画面は Windows でだけ使えます' });
      } else if (pick !== 'default' && pick !== configured) {
        const known = await openApps.listOpenApps(ext).catch(() => []);
        if (!known.some((a) => a.path === pick)) return res.status(400).json({ error: 'この PC の一覧に無いアプリは使えません' });
      }
      app = pick;
    }
    if (!app) return res.status(400).json({ error: 'このファイルの種類に開くアプリが設定されていません' });
    const dir = path.join(DATA_DIR, 'opened');
    fs.mkdirSync(dir, { recursive: true });
    // 古い一時ファイルは片付ける(7日)
    for (const f of fs.readdirSync(dir)) {
      try {
        const st = fs.statSync(path.join(dir, f));
        if (Date.now() - st.mtimeMs > 7 * 24 * 60 * 60 * 1000) fs.rmSync(path.join(dir, f), { force: true });
      } catch {}
    }
    const file = path.join(dir, `${Date.now()}-${name}`);
    fs.writeFileSync(file, att.content);
    await openFileWithApp(file, app);
    res.json({ ok: true, file });
  } catch (err) {
    if (err.code === 'ENOENT') {
      return res.status(400).json({ error: `アプリを起動できませんでした(見つかりません): ${err.path || ''}` });
    }
    next(err);
  }
});

// アカウントの追加・更新
app.post('/api/accounts', async (req, res) => {
  const { id, name, email, user, pass, imap, smtp, signature, type, avatarColor, avatarText } =
    req.body || {};
  if (!user || !imap?.host || !smtp?.host) {
    return res
      .status(400)
      .json({ error: 'メールアドレス・受信/送信サーバーは必須です' });
  }
  const recvType = type === 'pop3' ? 'pop3' : 'imap';
  const config = loadConfig();
  const existing = id ? config.accounts.find((a) => a.id === id) : null;
  // 認証方式: パスワードを新しく入れたらパスワード方式。入れなければ既存(OAuth 含む)を維持。
  // 新規で auth='oauth' を指定されたら、ログイン待ち(pass 空)のアカウントとして作る
  const keepOauth = !pass && isOauth(existing);
  const wantOauth = keepOauth || (!pass && req.body?.auth === 'oauth' && recvType !== 'pop3');
  const account = {
    id: existing?.id || crypto.randomUUID(),
    name: name || email || user,
    email: email || user,
    user,
    type: recvType,
    auth: wantOauth ? 'oauth' : 'password',
    // どちらでログインするか(Google / Microsoft)。指定が無ければ受信サーバーから決める
    oauthProvider: wantOauth
      ? (OAUTH_PROVIDERS.includes(req.body?.oauthProvider) ? req.body.oauthProvider : keepOauth ? existing.oauthProvider : undefined)
      : undefined,
    oauthEmail: keepOauth ? existing.oauthEmail || '' : '',
    pass: pass || (keepOauth ? existing.pass : '') || (!wantOauth ? existing?.pass || '' : ''),
    signature: signature !== undefined ? String(signature) : existing?.signature || '',
    avatarColor:
      avatarColor !== undefined ? String(avatarColor) : existing?.avatarColor || '',
    avatarText:
      avatarText !== undefined
        ? String(avatarText).slice(0, 3)
        : existing?.avatarText || '',
    imap: {
      host: imap.host,
      port: Number(imap.port) || (recvType === 'pop3' ? 995 : 993),
      secure:
        imap.secure !== undefined
          ? Boolean(imap.secure)
          : ![143, 110].includes(Number(imap.port)),
    },
    smtp: {
      host: smtp.host,
      port: Number(smtp.port) || 465,
      secure: smtp.secure !== undefined ? Boolean(smtp.secure) : Number(smtp.port) === 465,
    },
  };
  if (account.pass) {
    try {
      if (isPop3(account)) {
        await withPop3(account, async () => {});
      } else {
        const client = await createImapClient(account);
        await client.connect();
        await client.logout().catch(() => {});
      }
    } catch (err) {
      const hint = isAuthError(err)
        ? '\nこのアプリは保存済みのパスワードを書き換えません。' +
          'サーバー側(プロバイダの管理画面・ウェブメール)で同じパスワードでログインできるか確認してください。' +
          '失敗が続いたあとは一時的にロックされることがあるので、その場合はしばらく待ってから再度お試しください'
        : '';
      return res
        .status(400)
        .json({ error: `受信サーバーに接続できませんでした: ${describeConnError(err, account)}${hint}` });
    }
  }
  pop3AuthFailedAt.delete(account.id); // 接続できたので休止を解除
  if (account.pass) noteAccountOk(account); // 保存時の接続テストが通った
  const sigChanged = existing
    ? signature !== undefined && String(signature) !== (existing.signature || '')
    : Boolean(signature);
  // 上書き(Object.assign)の前に判定する。後で比べると常に同じになり、
  // 設定画面で入れ直したパスワードが他のPCへ送られなかった
  const passChanged = Boolean(pass) && pass !== (existing?.pass || '');
  account.prevSecrets = existing?.prevSecrets || [];
  if (passChanged && existing?.pass) {
    rememberPrevSecret(existing); // 変える前の鍵の束にも新しい鍵を書き込めるように
    account.prevSecrets = existing.prevSecrets;
  }
  if (passChanged) account.passTs = Date.now(); // このパスワードの更新時刻(1つずつ新旧を比べる)
  else if (existing?.passTs) account.passTs = existing.passTs;
  if (existing) {
    Object.assign(existing, account);
  } else {
    config.accounts.push(account);
  }
  // 追加・再追加したアカウントは削除済みリストから外す
  config.accountTombstones = (config.accountTombstones || []).filter(
    (e) => e !== accountSyncKey(account)
  );
  saveConfig(config);
  if (sigChanged) markSync('signatures');
  if (passChanged) markSync('passwords');
  markSync('accounts');
  // 使えるアカウントができたので、共有設定(アドレス帳など)をすぐ取り込む
  if (account.pass && !process.env.SYNC_DISABLED) {
    setTimeout(() => syncPull().catch(() => {}), 300);
  }
  res.json({ ok: true, account: accountSummary(account) });
});

// パスワードのみ設定(インポート直後用)
app.post('/api/accounts/:id/password', async (req, res) => {
  const { pass } = req.body || {};
  if (!pass) return res.status(400).json({ error: 'パスワードを入力してください' });
  const config = loadConfig();
  const account = config.accounts.find((a) => a.id === req.params.id);
  if (!account) return res.status(404).json({ error: 'アカウントが見つかりません' });
  try {
    if (isPop3(account)) {
      await withPop3({ ...account, pass }, async () => {});
    } else {
      const client = await createImapClient({ ...account, pass, auth: 'password' });
      await client.connect();
      await client.logout().catch(() => {});
    }
  } catch (err) {
    return res
      .status(400)
      .json({ error: `接続できませんでした: ${describeConnError(err, account)}` });
  }
  if (account.pass !== pass) rememberPrevSecret(account);
  account.pass = pass;
  account.passTs = Date.now();
  saveConfig(config);
  noteAccountOk(account);
  markSync('passwords');
  // 初ログイン直後に共有設定(アドレス帳など)をすぐ取り込む(5分の定期同期を待たない)
  if (!process.env.SYNC_DISABLED) {
    setTimeout(() => syncPull().catch(() => {}), 300);
  }
  res.json({ ok: true });
});

// アカウントの表示順を変更(渡された id の並び順どおりに保存し、他のPCへも同期)
app.post('/api/accounts/order', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
  if (!ids.length) {
    return res.status(400).json({ error: '並び順(ids)を指定してください' });
  }
  const config = loadConfig();
  const pos = new Map(ids.map((id, i) => [id, i]));
  // 指定に無いアカウントは末尾で現状の並びを保つ(sort は安定ソート)
  config.accounts.sort(
    (a, b) => (pos.has(a.id) ? pos.get(a.id) : 1e9) - (pos.has(b.id) ? pos.get(b.id) : 1e9)
  );
  saveConfig(config);
  markSync('accounts');
  res.json({ ok: true, accounts: config.accounts.map(accountSummary) });
});

app.delete('/api/accounts/:id', (req, res) => {
  const config = loadConfig();
  const removed = config.accounts.find((a) => a.id === req.params.id);
  if (!removed) {
    return res.status(404).json({ error: 'アカウントが見つかりません' });
  }
  config.accounts = config.accounts.filter((a) => a.id !== req.params.id);
  // 同期で復活しないように削除済みリストへ(このPCのみ。他PCでは各自削除)
  config.accountTombstones = [
    ...new Set([...(config.accountTombstones || []), accountSyncKey(removed)]),
  ];
  saveConfig(config);
  // このアカウントの本文の控えも消す
  try {
    fs.rmSync(path.join(BODY_CACHE_DIR, String(removed.id).replace(/[^\w-]/g, '_')), { recursive: true, force: true });
  } catch {}
  res.json({ ok: true });
});

// ---- API: Thunderbird インポート ----

// このPCのプロファイルを検出してプレビューを返す
app.get('/api/import/thunderbird/profiles', async (req, res) => {
  const results = [];
  for (const profile of findProfileDirs()) {
    let accounts = [];
    try {
      const text = fs.readFileSync(path.join(profile.dir, 'prefs.js'), 'utf8');
      accounts = parsePrefs(text).accounts;
    } catch {}
    let contactCount = 0;
    for (const file of abookFilesIn(profile.dir)) {
      try {
        contactCount += (await parseAbookSqlite(fs.readFileSync(file))).length;
      } catch {}
    }
    results.push({
      dir: profile.dir,
      name: profile.name,
      accounts: accounts.map((a) => a.email || a.user),
      contactCount,
    });
  }
  res.json(results);
});

// 検出したプロファイルからインポート
app.post('/api/import/thunderbird', async (req, res, next) => {
  try {
    const { dir } = req.body || {};
    const valid = findProfileDirs().some((p) => p.dir === dir);
    if (!valid) return res.status(400).json({ error: 'プロファイルが見つかりません' });

    const text = fs.readFileSync(path.join(dir, 'prefs.js'), 'utf8');
    const { accounts, skipped } = parsePrefs(text);
    const accountsAdded = importAccounts(accounts);

    let parsedContacts = [];
    for (const file of abookFilesIn(dir)) {
      try {
        parsedContacts.push(...(await parseAbookSqlite(fs.readFileSync(file))));
      } catch {}
    }
    const contactsAdded = importContacts(parsedContacts);

    res.json({ ok: true, accountsAdded, contactsAdded, skippedPop3: skipped });
  } catch (err) {
    next(err);
  }
});

// アップロードされたファイルからインポート
// body: { prefs?: string, books?: [{ name, type: 'sqlite'|'ldif'|'csv', data, encoding? }] }
// sqlite の data は base64。csv/ldif も encoding: 'base64' なら base64
// (文字コード判定のため、テキストはバイナリのまま送るのが望ましい)
app.post('/api/import/files', async (req, res, next) => {
  try {
    const { prefs, books } = req.body || {};
    let accountsAdded = 0;
    let skipped = 0;
    if (prefs) {
      const parsed = parsePrefs(prefs);
      accountsAdded = importAccounts(parsed.accounts);
      skipped = parsed.skipped;
    }
    const parsedContacts = [];
    const warnings = [];
    for (const book of books || []) {
      const bookText = () =>
        book.encoding === 'base64'
          ? decodeTextBuffer(Buffer.from(book.data, 'base64'))
          : String(book.data);
      try {
        let found = [];
        if (book.type === 'sqlite') {
          found = await parseAbookSqlite(Buffer.from(book.data, 'base64'));
        } else if (book.type === 'ldif') {
          found = parseLdif(bookText());
        } else if (book.type === 'vcf' || /^\s*BEGIN:VCARD/i.test(bookText().slice(0, 200))) {
          found = parseVCards(bookText()); // Google コンタクト・iPhone などの vCard
        } else if (book.type === 'csv') {
          found = parseCsv(bookText());
        }
        if (!found.length) {
          warnings.push(`「${book.name}」から連絡先を読み取れませんでした`);
        }
        parsedContacts.push(...found);
      } catch (err) {
        console.error(`アドレス帳の解析に失敗 (${book.name}): ${err.message}`);
        warnings.push(`「${book.name}」の解析に失敗しました: ${err.message}`);
      }
    }
    const stats = {};
    const contactsAdded = importContacts(parsedContacts, stats);
    res.json({ ok: true, accountsAdded, contactsAdded, contactsUpdated: stats.updated || 0, contactsFound: parsedContacts.length, skippedPop3: skipped, warnings });
  } catch (err) {
    next(err);
  }
});

// ---- API: アドレス帳 ----

app.get('/api/contacts', (req, res) => {
  res.json(loadContacts());
});

// アドレス帳のCSV書き出し(バックアップ用。Excelでそのまま開ける)
app.get('/api/contacts/export.csv', (req, res) => {
  const rows = [['名前', 'メールアドレス', 'グループ', 'メモ']];
  for (const c of loadContacts()) {
    rows.push([c.name || '', c.email || '', (c.tags || []).join('; '), c.memo || '']);
  }
  const esc = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const csv = '\uFEFF' + rows.map((r) => r.map(esc).join(',')).join('\r\n');
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set(
    'Content-Disposition',
    contentDisposition(`アドレス帳-${new Date().toISOString().slice(0, 10)}.csv`)
  );
  res.send(csv);
});

function normalizePhoto(photo) {
  const p = String(photo || '');
  // dataURL形式の小さな画像のみ許可(~300KB)
  if (!p.startsWith('data:image/') || p.length > 300000) return '';
  return p;
}

app.post('/api/contacts', (req, res) => {
  const { name, email, tags, memo, photo } = req.body || {};
  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: '有効なメールアドレスを入力してください' });
  }
  const contacts = loadContacts();
  const dup = findDuplicateEmail(contacts, email, null);
  if (dup) {
    return res.status(400).json({
      error: `このメールアドレスは「${dup.name}」として既に登録されています`,
      code: 'DUPLICATE_EMAIL',
      duplicateId: dup.id, // 画面側で「上書き保存」に使う
    });
  }
  const contact = {
    id: crypto.randomUUID(),
    name: (name || '').trim() || email.trim(),
    email: email.trim(),
    tags: normalizeTags(tags),
    memo: String(memo || '').trim(),
    photo: normalizePhoto(photo),
    updatedAt: Date.now(),
  };
  contacts.push(contact);
  saveContacts(sortContacts(contacts));
  markSync('contacts');
  res.json(contact);
});

// 連絡先の編集
app.put('/api/contacts/:id', (req, res) => {
  const { name, email, tags, memo, photo } = req.body || {};
  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: '有効なメールアドレスを入力してください' });
  }
  const contacts = loadContacts();
  const contact = contacts.find((c) => c.id === req.params.id);
  if (!contact) return res.status(404).json({ error: '連絡先が見つかりません' });
  const dup = findDuplicateEmail(contacts, email, contact.id);
  if (dup) {
    return res
      .status(400)
      .json({ error: `このメールアドレスは「${dup.name}」として既に登録されています` });
  }
  contact.name = (name || '').trim() || email.trim();
  contact.email = email.trim();
  contact.tags = normalizeTags(tags);
  contact.memo = String(memo || '').trim();
  if (photo !== undefined) contact.photo = normalizePhoto(photo);
  contact.updatedAt = Date.now();
  saveContacts(sortContacts(contacts));
  markSync('contacts');
  res.json(contact);
});

// 一括操作(削除・タグ付け・タグ外し)
app.post('/api/contacts/bulk', (req, res) => {
  const { action, ids, tag } = req.body || {};
  if (!Array.isArray(ids) || !ids.length) {
    return res.status(400).json({ error: '対象の連絡先を選択してください' });
  }
  let contacts = loadContacts();
  const idSet = new Set(ids);
  if (action === 'delete') {
    contacts = contacts.filter((c) => !idSet.has(c.id));
    addContactTombstones(ids); // 同期で復活しないように削除を記録
  } else if (action === 'tag-add' || action === 'tag-remove') {
    const t = String(tag || '').trim();
    if (!t) return res.status(400).json({ error: 'タグ名を入力してください' });
    for (const c of contacts) {
      if (!idSet.has(c.id)) continue;
      c.tags = action === 'tag-add'
        ? normalizeTags([...(c.tags || []), t])
        : (c.tags || []).filter((x) => x !== t);
      c.updatedAt = Date.now();
    }
  } else {
    return res.status(400).json({ error: '不明な操作です' });
  }
  saveContacts(sortContacts(contacts));
  markSync('contacts');
  res.json({ ok: true, count: ids.length });
});

app.delete('/api/contacts/:id', (req, res) => {
  const contacts = loadContacts();
  const filtered = contacts.filter((c) => c.id !== req.params.id);
  if (filtered.length === contacts.length) {
    return res.status(404).json({ error: '連絡先が見つかりません' });
  }
  addContactTombstones([req.params.id]); // 同期で復活しないように削除を記録
  saveContacts(filtered);
  markSync('contacts');
  res.json({ ok: true });
});

// ---- API: メール ----

const SPECIAL_ORDER = ['INBOX', '\\Drafts', '\\Sent', '\\Archive', '\\Junk', '\\Trash', '\\All'];

app.get('/api/mailboxes', async (req, res, next) => {
  try {
    // POP3 はサーバーにフォルダが無いため、ローカル管理のフォルダを返す
    const account = getAccount(req.query.account);
    if (isPop3(account)) {
      return res.json(POP3_FOLDERS);
    }
    const boxes = await withImap(req.query.account, async (client) => {
      const list = await client.list();
      return list
        .filter((b) => !b.flags?.has('\\Noselect'))
        .filter((b) => b.path !== SYNC_MAILBOX && b.name !== SYNC_MAILBOX) // 設定同期用フォルダは隠す
        .map((b) => ({
          path: b.path,
          name: b.name,
          delimiter: b.delimiter,
          specialUse: b.specialUse || null,
        }))
        .sort((a, b) => {
          const rank = (x) => {
            if (x.path === 'INBOX') return 0;
            const i = SPECIAL_ORDER.indexOf(x.specialUse);
            return i === -1 ? SPECIAL_ORDER.length : i;
          };
          return rank(a) - rank(b) || a.path.localeCompare(b.path);
        });
    });
    res.json(boxes);
  } catch (err) {
    next(err);
  }
});

// IMAP検索(件名・差出人・本文のOR + 未読)。サーバー互換性のため個別に検索して結合
// 一覧の絞り込み(未読・重要★・要返信↩)。クエリの unseen/flagged/needsReply=1 から作る。
// どれも無ければ null(絞り込みなし)
function parseListFilter(query) {
  const f = {
    unseen: query.unseen === '1',
    flagged: query.flagged === '1',
    needsReply: query.needsReply === '1',
  };
  return f.unseen || f.flagged || f.needsReply ? f : null;
}

async function searchImapUids(client, q, listFilter) {
  const base = {};
  if (listFilter?.unseen) base.seen = false;
  if (listFilter?.flagged) base.flagged = true;
  if (listFilter?.needsReply) base.keyword = 'NeedsReply';
  const terms = searchTerms(q);
  if (!terms.length) return client.search({ ...base }, { uid: true });
  // 語ごとに件名・差出人・本文のどれかで見つかったものを集め、全部の語に当たったものだけ残す
  // (「佐久医療センター　救急搬送」のように空白を挟んだ検索でも見つかるように)
  let result = null;
  for (const term of terms) {
    const found = new Set();
    for (const key of ['subject', 'from', 'body']) {
      try {
        const uids = await client.search({ ...base, [key]: term }, { uid: true });
        for (const u of uids || []) found.add(u);
      } catch {}
    }
    result = result === null ? found : new Set([...result].filter((u) => found.has(u)));
    if (!result.size) break;
  }
  return [...(result || [])];
}

// 添付ファイル名で検索(bodyStructureからファイル名を集めて照合)
function collectAttachmentNames(node, out = []) {
  if (!node) return out;
  const name = node.dispositionParameters?.filename || node.parameters?.name;
  if (name) out.push(String(name));
  for (const child of node.childNodes || []) collectAttachmentNames(child, out);
  return out;
}

async function searchAttachmentUids(client, q) {
  const total = client.mailbox.exists;
  if (!total) return [];
  const start = Math.max(1, total - 200 + 1);
  const lower = q.toLowerCase();
  const uids = [];
  try {
    for await (const msg of client.fetch(`${start}:${total}`, {
      uid: true,
      bodyStructure: true,
    })) {
      const names = collectAttachmentNames(msg.bodyStructure);
      if (names.some((n) => n.toLowerCase().includes(lower))) uids.push(msg.uid);
    }
  } catch {}
  return uids;
}

// 添付ファイルを含むかどうか(構造を走査)
function hasAttachmentNode(node) {
  if (!node) return false;
  if (node.disposition === 'attachment') return true;
  if (node.dispositionParameters?.filename || node.parameters?.name) return true;
  return (node.childNodes || []).some(hasAttachmentNode);
}

const LIST_FETCH_FIELDS = { uid: true, envelope: true, flags: true, bodyStructure: true };

// 一覧の並べ替えのうち、本体側で行うもの(フォルダ全体から並べるため)。いまはサイズ(情報量)だけ
function parseListSort(query) {
  if (query?.sort !== 'size') return null;
  return { key: 'size', dir: query.dir === 'asc' ? 'asc' : 'desc' };
}
const bySize = (sort) => (a, b) => (sort.dir === 'asc' ? 1 : -1) * ((a.size || 0) - (b.size || 0)) || new Date(b.date) - new Date(a.date);

// IMAP: フォルダ全体のサイズを(UID とサイズだけ)取って並べ、上から limit 件の UID を返す
async function uidsBySize(client, sort, offset, limit) {
  const all = [];
  for await (const m of client.fetch('1:*', { uid: true, size: true })) all.push({ uid: m.uid, size: m.size || 0 });
  all.sort((a, b) => (sort.dir === 'asc' ? 1 : -1) * (a.size - b.size) || b.uid - a.uid);
  return all.slice(offset, offset + limit).map((x) => x.uid);
}

// POP3: 取り込んだメールファイルの大きさ
function pop3SizeOf(accountId, id) {
  try {
    return fs.statSync(path.join(pop3Paths(accountId).dir, `${id}.eml`)).size;
  } catch {
    return 0;
  }
}

// ---- 一覧の見出しキャッシュ ----
// 件名・差出人・日付・添付の有無は、同じメール(UID)なら変わらない。
// 一度取得したらこのPCに保存しておき、2回目以降は「フラグ(既読・★)だけ」を
// 取り直す。重い BODYSTRUCTURE の取得が新着分だけになるので表示が速くなる

const LIST_CACHE_MAX = 3000; // 1フォルダあたりの保持件数
const listCacheMem = new Map();

function listCachePath(accountId, mailbox) {
  return path.join(DATA_DIR, 'cache', accountId, md5(mailbox) + '.json');
}

function loadListCache(accountId, mailbox, uidValidity) {
  const key = `${accountId}:${mailbox}`;
  let cache = listCacheMem.get(key);
  if (!cache) {
    try {
      cache = JSON.parse(fs.readFileSync(listCachePath(accountId, mailbox), 'utf8'));
    } catch {
      cache = { uidValidity: null, msgs: {} };
    }
    listCacheMem.set(key, cache);
  }
  // メールボックスが作り直されるとUIDの意味が変わるので、その時は捨てる
  const uv = uidValidity === undefined ? cache.uidValidity : String(uidValidity);
  if (cache.uidValidity !== uv) cache = { uidValidity: uv, msgs: {} };
  listCacheMem.set(key, cache);
  return cache;
}

function saveListCache(accountId, mailbox, cache) {
  const uids = Object.keys(cache.msgs);
  if (uids.length > LIST_CACHE_MAX) {
    const keep = uids.map(Number).sort((a, b) => b - a).slice(0, LIST_CACHE_MAX);
    cache.msgs = Object.fromEntries(keep.map((u) => [u, cache.msgs[u]]));
  }
  try {
    const file = listCachePath(accountId, mailbox);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cache));
  } catch {}
}

// 一覧用の項目を取得する(見出しはキャッシュ、フラグは毎回サーバーから)
async function fetchListMessages(client, accountId, mailbox, range, byUid = false) {
  const cache = loadListCache(accountId, mailbox, client.mailbox?.uidValidity);
  const rows = [];
  for await (const msg of client.fetch(range, { uid: true, flags: true, size: true }, byUid ? { uid: true } : undefined)) {
    rows.push({ uid: msg.uid, flags: msg.flags, size: msg.size || 0 });
  }
  const missing = rows.filter((r) => !cache.msgs[r.uid]).map((r) => r.uid);
  if (missing.length) {
    for await (const msg of client.fetch(missing.join(','), LIST_FETCH_FIELDS, { uid: true })) {
      cache.msgs[msg.uid] = {
        subject: msg.envelope.subject || '(件名なし)',
        from: addressToText(msg.envelope.from),
        to: addressToText(msg.envelope.to),
        date: msg.envelope.date,
        hasAttachment: hasAttachmentNode(msg.bodyStructure),
      };
    }
    saveListCache(accountId, mailbox, cache);
  }
  return rows
    .filter((r) => cache.msgs[r.uid])
    .map((r) => ({
      uid: r.uid,
      ...cache.msgs[r.uid],
      size: r.size,
      seen: r.flags.has('\\Seen'),
      flagged: r.flags.has('\\Flagged'),
      needsReply: r.flags.has('NeedsReply') || r.flags.has('$NeedsReply'),
    }));
}

// POP3 のフォルダはローカル管理: 受信トレイのほか、送信済み・迷惑メール・ゴミ箱を持つ
const POP3_FOLDERS = [
  { path: 'INBOX', name: '受信トレイ', delimiter: '/', specialUse: null },
  { path: 'Sent', name: '送信済み', delimiter: '/', specialUse: '\\Sent' },
  { path: 'Junk', name: '迷惑メール', delimiter: '/', specialUse: '\\Junk' },
  { path: 'Trash', name: 'ゴミ箱', delimiter: '/', specialUse: '\\Trash' },
];

const POP3_FETCH_BATCH = Number(process.env.POP3_FETCH_BATCH) || 1000;

function pop3Folder(entry) {
  return entry.folder || 'INBOX';
}

// POP3のローカル取り込み分を検索・フィルタ
// ---- 検索の文字合わせ ----
// 全角/半角・大文字/小文字・空白の有無の違いで取りこぼさないよう、
// 比べる前に両方を同じ形(NFKC・小文字・空白なし)にそろえる。
// 検索語は空白で区切って「すべて含む」で探す(他のメーラーと同じ感覚で見つかるように)
function normalizeForSearch(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, '');
}

function searchTerms(q) {
  return String(q || '')
    .normalize('NFKC')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function matchesAllTerms(text, terms) {
  const hay = normalizeForSearch(text);
  return terms.every((t) => hay.includes(t));
}

function htmlToPlainText(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"');
}

// POP3 の本文検索用テキスト(本文を復号したもの+添付ファイル名)。
// 以前は .eml をそのまま走査していたため、base64 等で符号化された日本語本文は
// 一切ヒットしなかった。復号したテキストをアカウントごとに保存して使い回す
const POP3_SEARCH_TEXT_MAX = 64 * 1024;
const pop3TextCaches = new Map(); // accountId → { map: Map(id → text), dirty }

function pop3SearchTextFromParsed(parsed) {
  const names = (parsed.attachments || []).map((a) => a.filename || '').join(' ');
  const body = parsed.text || htmlToPlainText(parsed.html);
  return `${names}\n${body}`.slice(0, POP3_SEARCH_TEXT_MAX);
}

function pop3TextCache(accountId) {
  let c = pop3TextCaches.get(accountId);
  if (c) return c;
  c = { map: new Map(), dirty: false };
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(pop3Paths(accountId).dir, 'search-text.json'), 'utf8')
    );
    for (const [k, v] of Object.entries(raw)) c.map.set(k, v);
  } catch {}
  pop3TextCaches.set(accountId, c);
  return c;
}

function pop3TextCacheFlush(accountId) {
  const c = pop3TextCaches.get(accountId);
  if (!c?.dirty) return;
  c.dirty = false;
  try {
    const { dir } = pop3Paths(accountId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'search-text.json'),
      JSON.stringify(Object.fromEntries(c.map))
    );
  } catch {}
}

function pop3TextCacheSet(accountId, id, text) {
  const c = pop3TextCache(accountId);
  c.map.set(id, text);
  c.dirty = true;
}

async function pop3SearchText(account, id) {
  const c = pop3TextCache(account.id);
  if (c.map.has(id)) return c.map.get(id);
  let text = '';
  try {
    const parsed = await simpleParser(
      fs.readFileSync(path.join(pop3Paths(account.id).dir, id + '.eml'))
    );
    text = pop3SearchTextFromParsed(parsed);
  } catch {}
  pop3TextCacheSet(account.id, id, text);
  return text;
}

async function filterPop3Entries(account, index, q, listFilter, folder = 'INBOX') {
  let entries = Object.entries(index)
    .map(([id, m]) => ({ uid: id, ...m }))
    .filter((m) => pop3Folder(m) === folder);
  if (listFilter?.unseen) entries = entries.filter((m) => !m.seen);
  if (listFilter?.flagged) entries = entries.filter((m) => Boolean(m.flagged));
  if (listFilter?.needsReply) entries = entries.filter((m) => Boolean(m.needsReply));
  const terms = searchTerms(q);
  if (terms.length) {
    const out = [];
    for (const m of entries) {
      // 件名・差出人・宛先で見つかればそれで決まり。無ければ本文(復号済み)と添付名
      if (matchesAllTerms(`${m.subject || ''}\n${m.from || ''}\n${m.to || ''}`, terms)) {
        out.push(m);
        continue;
      }
      const text = await pop3SearchText(account, m.uid);
      if (matchesAllTerms(`${m.subject || ''}\n${m.from || ''}\n${m.to || ''}\n${text}`, terms)) {
        out.push(m);
      }
    }
    pop3TextCacheFlush(account.id);
    entries = out;
  }
  return entries.sort((a, b) => new Date(b.date) - new Date(a.date));
}

// メール一覧(新しい順・ページング・検索/未読フィルタ対応)
app.get('/api/messages', async (req, res, next) => {
  const mailbox = req.query.mailbox || 'INBOX';
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = 50;
  const q = String(req.query.q || '').trim();
  const listFilter = parseListFilter(req.query);
  const listSort = parseListSort(req.query);
  try {
    const account = getAccount(req.query.account);
    if (isPop3(account)) {
      let index;
      let refreshing = false;
      if (mailbox === 'INBOX') {
        try {
          ({ index, refreshing } = await pop3RefreshOrCache(account, { force: req.query.refresh === '1' }));
        } catch (err) {
          // サーバーに到達できなければ取り込み済みのメールで対応(2段構え)
          index = loadPop3Index(account.id);
          if (!Object.keys(index).length) throw err;
          console.log(`POP3受信に失敗(キャッシュで表示): ${err.message}`);
        }
      } else {
        index = loadPop3Index(account.id); // 送信済み・ゴミ箱はローカルのみ
      }
      let entries = await filterPop3Entries(account, index, q, listFilter, mailbox);
      if (listSort) {
        entries = entries.map((m) => ({ ...m, size: pop3SizeOf(account.id, m.uid) })).sort(bySize(listSort));
      }
      const total = entries.length;
      const messages = entries.slice((page - 1) * pageSize, page * pageSize).map((m) => ({
        uid: m.uid,
        subject: m.subject,
        from: m.from,
        to: m.to,
        date: m.date,
        size: m.size ?? pop3SizeOf(account.id, m.uid),
        seen: m.seen,
        flagged: Boolean(m.flagged),
        needsReply: Boolean(m.needsReply),
        hasAttachment: Boolean(m.hasAttachment),
      }));
      return res.json({ total, page, pageSize, messages, refreshing });
    }
    const listKey = [account.id, mailbox, page, q, JSON.stringify(listFilter || ''), JSON.stringify(listSort || '')].join('|');
    const tReq = Date.now();
    const timing = {};
    const { value: result, refreshing } = await cachedImapList(listKey, () => withImap(req.query.account, async (client) => {
      timing.conn = Date.now() - tReq;
      const tLock = Date.now();
      const lock = await client.getMailboxLock(mailbox);
      timing.lock = Date.now() - tLock;
      const tFetch = Date.now();
      const load = async () => {
        // 検索・未読フィルタ時はUID検索してから取得(添付ファイル名も対象)
        if (q || listFilter) {
          let found = await searchImapUids(client, q, listFilter);
          if (q) {
            const attUids = await searchAttachmentUids(client, q);
            found = [...new Set([...found, ...attUids])];
          }
          const uids = found.slice(-300);
          const messages = uids.length
            ? await fetchListMessages(client, account.id, mailbox, uids.join(','), true)
            : [];
          messages.sort(listSort ? bySize(listSort) : (a, b) => new Date(b.date) - new Date(a.date));
          return {
            total: messages.length,
            page,
            pageSize,
            messages: messages.slice((page - 1) * pageSize, page * pageSize),
          };
        }
        const total = client.mailbox.exists;
        if (total === 0) return { total: 0, page, pageSize, messages: [] };
        if (listSort) {
          // サイズ順: フォルダ全体から大きい(小さい)順にページ分を取る
          const uids = await uidsBySize(client, listSort, (page - 1) * pageSize, pageSize);
          const messages = uids.length ? await fetchListMessages(client, account.id, mailbox, uids.join(','), true) : [];
          messages.sort(bySize(listSort));
          return { total, page, pageSize, messages };
        }
        // シーケンス番号は 1 が最古なので、末尾からページ分を切り出す
        const end = total - (page - 1) * pageSize;
        const start = Math.max(1, end - pageSize + 1);
        if (end < 1) return { total, page, pageSize, messages: [] };
        const messages = await fetchListMessages(client, account.id, mailbox, `${start}:${end}`);
        messages.sort((a, b) => new Date(b.date) - new Date(a.date));
        return { total, page, pageSize, messages, plain: true };
      };
      try {
        const { plain, ...result } = mailbox === 'INBOX' ? await listWithoutSpam(client, account, load) : await load();
        if (plain && page === 1) scheduleBodyPrefetch(account, mailbox, result.messages.map((m) => m.uid)); // 新しいメールの本文を先読み
        return result;
      } finally {
        timing.fetch = Date.now() - tFetch;
        lock.release();
      }
    }), { force: req.query.refresh === '1' });
    if (timing.conn !== undefined) {
      const sec = (ms) => (ms / 1000).toFixed(1);
      res.locals.slowDetail = `接続 ${sec(timing.conn)} 秒 / フォルダを開く ${sec(timing.lock || 0)} 秒 / 一覧の取得 ${sec(timing.fetch || 0)} 秒`;
    }
    res.json({ ...result, refreshing });
  } catch (err) {
    next(err);
  }
});

// メール本文の取得(開くと既読になり、他の PC にも反映される)
app.get('/api/messages/:uid', async (req, res, next) => {
  const mailbox = req.query.mailbox || 'INBOX';
  try {
    const account = getAccount(req.query.account);
    if (isPop3(account)) {
      const id = String(req.params.uid);
      const emlPath = path.join(pop3Paths(account.id).dir, id + '.eml');
      if (!loadPop3Index(account.id)[id] || !fs.existsSync(emlPath)) {
        return res.status(404).json({ error: 'メールが見つかりません' });
      }
      const parsed = await simpleParser(fs.readFileSync(emlPath));
      const marked = await withPop3Index(account.id, (index) => {
        if (index[id] && !index[id].seen) {
          index[id].seen = true; // 開いたら既読(直列化して更新)
          index[id].flagTs = Date.now();
          return true;
        }
        return false;
      });
      if (marked) markSync('pop3'); // 既読を他のPCへも引き継ぐ
      return res.json({
        uid: id,
        subject: parsed.subject || '(件名なし)',
        from: parsed.from?.text || '',
        to: parsed.to?.text || '',
        cc: parsed.cc?.text || '',
        date: parsed.date,
        text: parsed.text || '',
        html: parsed.html || null,
        ...threadInfoOf(parsed.messageId, parsed.references, parsed.inReplyTo),
        ...riskHeadersOf(parsed.replyTo?.text, (parsed.headerLines || []).map((h) => h.line).join('\r\n')),
        attachments: (parsed.attachments || []).map((a) => ({
          filename: a.filename,
          size: a.size,
          contentType: a.contentType || '',
        })),
      });
    }
    const uid = Number(req.params.uid);
    unreadChanged(account.id); // 開けば未読の数が変わる
    // 控えがあれば、メールサーバーを待たずにすぐ返す。既読の印は裏で付ける(他の PC にも反映される)
    const cached = readBodyCache(account.id, mailbox, uid);
    if (cached) {
      res.json(cached);
      markSeenInBackground(account, mailbox, uid);
      return;
    }
    imapOpenWaiting.set(account.id, (imapOpenWaiting.get(account.id) || 0) + 1); // (先読みより、いま開こうとしているメールを先に)
    let message;
    try {
      message = await withImap(req.query.account, async (client) => {
        const lock = await client.getMailboxLockQuick(mailbox);
        let release = true;
        try {
          const m = await fetchImapBody(client, uid);
          if (!m) {
            const err = new Error('メールが見つかりません');
            err.status = 404;
            throw err;
          }
          // 既読の印は、応答を待たずに本文を返す(フォルダを押さえたまま付け終える)
          release = false;
          imapListMarkSeen(account.id, mailbox, uid);
          client
            .messageFlagsAdd(String(uid), ['\\Seen'], { uid: true })
            .catch(() => {})
            .finally(() => {
              lock.release();
              unreadChanged(account.id);
            });
          return m;
        } finally {
          if (release) lock.release();
        }
      });
    } finally {
      imapOpenWaiting.set(account.id, Math.max(0, (imapOpenWaiting.get(account.id) || 1) - 1));
    }
    // 本文が取り出せなかったメール(サーバーがパート指定に応じない場合など)は、
    // 従来どおりメール全体を取得して読めるようにする
    if (message.partFailed) {
      try {
        const parsed = await parseFullMessage(account, req.params.uid, mailbox);
        message.text = parsed.text || '';
        message.html = parsed.html || null;
        if (!message.attachments.length) {
          message.attachments = (parsed.attachments || []).map((a) => ({
            filename: a.filename || '添付ファイル',
            size: a.size,
            contentType: a.contentType || '',
          }));
        }
      } catch (err) {
        console.log(`本文の取得に失敗(全体取得も不可): ${err.message}`);
      }
    }
    const failed = message.partFailed;
    delete message.partFailed; // 内部判定用(画面には返さない)
    if (!failed || message.text || message.html) writeBodyCache(account.id, mailbox, uid, message);
    res.json(message);
  } catch (err) {
    next(err);
  }
});

// IMAP のメール 1 通の本文を取る(既読の印は付けない)。添付の実体は落とさず、構造と本文のパートだけを取得する
async function fetchImapBody(client, uid) {
  const meta = await fetchStructure(client, uid);
  if (!meta) return null;
  const st = scanStructure(meta.bodyStructure);
  const text = await downloadPartText(client, uid, st.text);
  const html = await downloadPartText(client, uid, st.html);
  // 全体取得(重い)に切り替えるのは「取得に失敗した」ときだけ。
  // 本文がもともと空のメール(スキャナ・FAXからのPDF添付など)まで
  // 全体を落とすと、添付の分だけ毎回待たされてしまう
  const partFailed = text === null || html === null || (!st.text && !st.html && !st.attachments.length);
  return {
    uid,
    subject: meta.envelope?.subject || '(件名なし)',
    from: addressToText(meta.envelope?.from),
    to: addressToText(meta.envelope?.to),
    cc: addressToText(meta.envelope?.cc),
    bcc: addressToText(meta.envelope?.bcc), // (下書きを開いたときに、BCC の宛先も作成画面へ戻す)
    date: meta.envelope?.date,
    text: text || '',
    html: html || null,
    ...threadInfoFromHeaders(meta.envelope?.messageId, meta.headers ? meta.headers.toString('utf8') : ''),
    ...riskHeadersOf(addressToText(meta.envelope?.replyTo), meta.headers ? meta.headers.toString('utf8') : ''),
    partFailed,
    attachments: st.attachments.map((a) => ({
      filename: a.filename,
      size: a.size,
      contentType: a.contentType,
    })),
  };
}

// 控えから表示したメールに、裏で既読の印を付ける。付け終えるまでは未読の数を数え直さない(pendingSeen)
const imapOpenWaiting = new Map(); // accountId → メールを開こうとして、メールサーバーの応答を待っている数
const pendingSeen = new Map(); // accountId → 既読の印を付けている最中の処理
function markSeenInBackground(account, mailbox, uid) {
  imapListMarkSeen(account.id, mailbox, uid);
  const prev = pendingSeen.get(account.id) || Promise.resolve();
  const p = prev
    .then(() =>
      withImapAccount(account, async (client) => {
        const lock = await client.getMailboxLockQuick(mailbox);
        try {
          await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
        } finally {
          lock.release();
        }
      })
    )
    .catch((err) => console.log(`既読の印を付けられませんでした(${account.email || account.user}): ${err.message}`))
    .finally(() => {
      unreadChanged(account.id);
      if (pendingSeen.get(account.id) === p) pendingSeen.delete(account.id);
    });
  pendingSeen.set(account.id, p);
}

// 一覧に出た新しいメールの本文を、開かれる前に裏で取っておく(先読み)。
// 利用者がメールを開こうとしているあいだは手を止める(同じ回線を使うので、先読みが邪魔をしないように)
const IMAP_PREFETCH = process.env.IMAP_PREFETCH !== undefined ? Number(process.env.IMAP_PREFETCH) : 8;
const prefetchRunning = new Set();
function scheduleBodyPrefetch(account, mailbox, uids) {
  if (!(IMAP_PREFETCH > 0) || prefetchRunning.has(account.id) || isPop3(account)) return;
  const need = (uid) => {
    const file = bodyCachePath(account.id, mailbox, uid);
    return Boolean(file) && !fs.existsSync(file);
  };
  const todo = uids.filter(need).slice(0, IMAP_PREFETCH);
  if (!todo.length) return;
  prefetchRunning.add(account.id);
  (async () => {
    await new Promise((r) => setTimeout(r, 400));
    for (const uid of todo) {
      if (imapOpenWaiting.get(account.id) > 0) break;
      if (!need(uid)) continue;
      // (先読みは裏の用事用の接続(同期と同じ)で行う。一覧・フォルダ・本文を出す接続を、大きな本文の
      //  取り込みで塞がないように。以前は同じ接続で行い、先読みのあいだ次の一覧やフォルダの表示が待たされていた)
      await withImapAccount(account, async (client) => {
        const lock = await client.getMailboxLockQuick(mailbox);
        try {
          const m = await fetchImapBody(client, uid);
          if (m && !m.partFailed) {
            delete m.partFailed;
            writeBodyCache(account.id, mailbox, uid, m);
          }
        } finally {
          lock.release();
        }
      }, 'sync').catch(() => {});
      await new Promise((r) => setTimeout(r, 150));
    }
  })()
    .catch(() => {})
    .finally(() => prefetchRunning.delete(account.id));
}

// ---- 本文だけを取り出して開く ----
// メール全体をダウンロードすると、添付ファイルの分まで毎回受信することになり
// 開くのに時間がかかる。構造(BODYSTRUCTURE)を見て本文のパートだけを取得し、
// 添付は一覧の情報(名前・大きさ)だけを返す。実体は保存を押したときに取りに行く

// ファイル名が付いていない添付(転送メールの .eml・署名の画像など)にも
// 名前を用意する。名前が無いだけで一覧から消えると保存できなくなるため
const EXT_BY_TYPE = { 'message/rfc822': 'eml', 'text/plain': 'txt', 'text/html': 'html' };

function generatedName(type, index) {
  const sub = String(type).split('/')[1] || 'bin';
  const ext = EXT_BY_TYPE[type] || sub.replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin';
  return type === 'message/rfc822' ? `転送メール${index}.eml` : `添付ファイル${index}.${ext}`;
}

function scanStructure(node, out = { text: null, html: null, attachments: [] }) {
  if (!node) return out;
  const type = String(node.type || '').toLowerCase();
  // message/rfc822(添付されたメール)は中に入らず、丸ごと1つの添付として扱う
  if (type.startsWith('multipart/')) {
    for (const child of node.childNodes || []) scanStructure(child, out);
    return out;
  }
  const part = node.part || '1';
  const rawName = node.dispositionParameters?.filename || node.parameters?.name || '';
  let filename = '';
  try {
    filename = rawName ? libmime.decodeWords(String(rawName)) : '';
  } catch {
    filename = String(rawName);
  }
  // 本文として使うのは、添付指定の無い最初の text/plain と text/html だけ。
  // それ以外(名前の無い画像・添付されたメールなど)はすべて添付として並べる
  const isBody =
    node.disposition !== 'attachment' &&
    !filename &&
    ((type === 'text/plain' && !out.text) || (type === 'text/html' && !out.html));
  if (isBody) {
    const info = { part, charset: node.parameters?.charset, size: node.size || 0 };
    if (type === 'text/plain') out.text = info;
    else out.html = info;
    return out;
  }
  // BODYSTRUCTURE の大きさは符号化後の値なので、base64 なら実サイズに直す
  const size = node.encoding === 'base64' ? Math.floor((node.size || 0) * 0.75) : node.size || 0;
  out.attachments.push({
    part,
    filename: filename || generatedName(type, out.attachments.length + 1),
    size,
    contentType: type,
  });
  return out;
}

// ダウンロード時のファイル名の指定。日本語名がそのまま保存されるように
// UTF-8 版(filename*)を付けつつ、古いブラウザ向けの ASCII 版も用意する。
// disposition を attachment にしないと、ブラウザが「download」という名前の
// 拡張子なしファイルとして保存してしまうことがある
function contentDisposition(filename, type = 'attachment') {
  const name = String(filename || '添付ファイル');
  const ext = (name.match(/\.[A-Za-z0-9]{1,8}$/) || [''])[0];
  // 日本語だけの名前だと ASCII 版が「.pdf」のようになり、ブラウザが
  // 名前無しと判断してしまうので、拡張子を保った代替名にする
  const base =
    name.slice(0, name.length - ext.length).replace(/[^\x20-\x7e]/g, '').replace(/["\\]/g, '').trim() ||
    'attachment';
  return `${type}; filename="${base}${ext}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function attachmentType(att) {
  const type = att.contentType || '';
  const pdfByName = /\.pdf$/i.test(att.filename || '');
  if ((!type || type === 'application/octet-stream') && pdfByName) return 'application/pdf';
  return type || 'application/octet-stream';
}

async function downloadPart(client, uid, part) {
  // サーバーによっては指定のパートを返さないことがある。その場合は null を返し、
  // 呼び出し側が「メール全体から取り出す」方法に切り替えられるようにする
  // (本当に空のパートは空バッファで返し、失敗と区別する)
  let dl = null;
  try {
    dl = await client.download(String(uid), part, { uid: true });
  } catch (err) {
    console.log(`パート取得に失敗 (uid=${uid} part=${part}): ${err.message}`);
  }
  if (!dl?.content) return null;
  const chunks = [];
  for await (const chunk of dl.content) chunks.push(chunk);
  return { buffer: Buffer.concat(chunks), meta: dl.meta || {} };
}

// 本文パートを文字列で取り出す。パートが無い/空なら ''、取得に失敗したら null
// (呼び出し側はこの区別で「メール全体の取得」に切り替えるかを決める)
async function downloadPartText(client, uid, info) {
  if (!info) return '';
  // 大きさ0のパート(本文なしのスキャナ・FAXメールなど)は取得自体を省く。
  // サーバーによっては空パートの応答が「失敗」と見分けられないため
  if (!info.size) return '';
  const dl = await downloadPart(client, uid, info.part);
  if (dl === null) return null;
  const { buffer, meta } = dl;
  if (!buffer.length) return '';
  const charset = String(meta.charset || info.charset || 'utf-8').toLowerCase();
  try {
    return iconv.decode(buffer, charset);
  } catch {
    return buffer.toString('utf8');
  }
}

async function fetchStructure(client, uid) {
  for await (const m of client.fetch(
    String(uid),
    // (headers: 危険なメールの見分けに使う、受信サーバーによる差出人の確認の結果。同じ問い合わせで一緒に取る)
    { uid: true, envelope: true, bodyStructure: true, headers: ['authentication-results', 'received-spf', 'references', 'in-reply-to'] },
    { uid: true }
  )) {
    return m;
  }
  return null;
}

// 危険なメールの見分け(public/mail-risk.js)に渡す材料: 返信先と、受信サーバーが付けた差出人の確認の結果。
// どちらも、いちばん上(= 最後に受け取ったサーバーが付けたもの)だけを使う。下にあるものは送る側が書き足せる
// 返信を同じ会話としてつなぐための情報(このメールの番号と、それまでのやり取りの番号)
const MSG_ID_RE = /<[^<>\s]{1,900}>/g;
const msgIdsOf = (v) => (Array.isArray(v) ? v.join(' ') : String(v || '')).match(MSG_ID_RE) || [];
function threadInfoOf(messageId, references, inReplyTo) {
  const id = msgIdsOf(messageId)[0] || '';
  const refs = msgIdsOf(references);
  return { messageId: id, references: (refs.length ? refs : msgIdsOf(inReplyTo).slice(0, 1)).slice(-30).join(' ') };
}
function threadInfoFromHeaders(messageId, rawHeaders) {
  const text = String(rawHeaders || '').replace(/\r?\n[ \t]+/g, ' ');
  const get = (name) => (text.match(new RegExp(`^${name}:(.*)$`, 'im')) || [])[1] || '';
  return threadInfoOf(messageId, get('references'), get('in-reply-to'));
}
// 返信元の指定(replyOf)から、送るメールに付ける In-Reply-To / References を作る。
// 前の版で控えたメールには番号が入っていないので、そのときだけメールサーバーに聞く。分からなくても送信は止めない
async function replyHeadersOf(replyOf) {
  if (!replyOf || typeof replyOf !== 'object') return {};
  let info = threadInfoOf(replyOf.messageId, replyOf.references);
  if (!info.messageId && replyOf.account && replyOf.uid) {
    try {
      const account = getAccount(replyOf.account);
      const mailbox = String(replyOf.mailbox || 'INBOX');
      let timer;
      const lookup = isPop3(account)
        ? parseFullMessage(account, replyOf.uid, mailbox).then((m) => threadInfoOf(m.messageId, m.references, m.inReplyTo))
        : withImap(account.id, async (client) => {
            const lock = await client.getMailboxLock(mailbox);
            try {
              const meta = await fetchStructure(client, Number(replyOf.uid));
              return threadInfoFromHeaders(meta?.envelope?.messageId, meta?.headers?.toString('utf8'));
            } finally {
              lock.release();
            }
          });
      info = (await Promise.race([lookup, new Promise((r) => (timer = setTimeout(r, 6000)))]).finally(() => clearTimeout(timer))) || info;
    } catch (err) {
      console.log(`返信元の番号を取れませんでした(会話のつながりなしで送ります): ${err.message}`);
    }
  }
  if (!info.messageId) return {};
  return { inReplyTo: info.messageId, references: [...new Set([...msgIdsOf(info.references), info.messageId])].join(' ') };
}

function riskHeadersOf(replyTo, rawHeaders) {
  const out = {};
  if (replyTo) out.replyTo = String(replyTo).slice(0, 500);
  const text = String(rawHeaders || '').replace(/\r?\n[ \t]+/g, ' ');
  const first = (name) => {
    const m = text.match(new RegExp(`^${name}:[ \\t]*(.*)$`, 'im'));
    return m ? m[1].trim().slice(0, 2000) : '';
  };
  const auth = first('authentication-results');
  const spf = first('received-spf');
  if (auth) out.authResults = auth;
  if (spf) out.receivedSpf = spf;
  return out;
}

async function parseFullMessage(account, uidParam, mailbox) {
  if (isPop3(account)) {
    const emlPath = path.join(pop3Paths(account.id).dir, String(uidParam) + '.eml');
    if (!fs.existsSync(emlPath)) {
      const err = new Error('メールが見つかりません');
      err.status = 404;
      throw err;
    }
    return simpleParser(fs.readFileSync(emlPath));
  }
  const uid = Number(uidParam);
  // 添付を含むメール全体の取得は重いので、画面表示とは別の接続で行う
  return withImap(
    account.id,
    async (client) => {
      const lock = await client.getMailboxLock(mailbox);
      try {
        const raw = await client.download(String(uid), undefined, { uid: true });
        if (!raw?.content) {
          const err = new Error('メールが見つかりません');
          err.status = 404;
          throw err;
        }
        return simpleParser(raw.content);
      } finally {
        lock.release();
      }
    },
    'download'
  );
}

// メールの生データ(ソース)を取得
async function fetchRawMessage(account, uidParam, mailbox) {
  if (isPop3(account)) {
    const emlPath = path.join(pop3Paths(account.id).dir, String(uidParam) + '.eml');
    if (!fs.existsSync(emlPath)) {
      const err = new Error('メールが見つかりません');
      err.status = 404;
      throw err;
    }
    return fs.readFileSync(emlPath);
  }
  return withImap(account.id, async (client) => {
    const lock = await client.getMailboxLock(mailbox);
    try {
      const raw = await client.download(String(Number(uidParam)), undefined, { uid: true });
      if (!raw?.content) {
        const err = new Error('メールが見つかりません');
        err.status = 404;
        throw err;
      }
      const chunks = [];
      for await (const c of raw.content) chunks.push(c);
      return Buffer.concat(chunks);
    } finally {
      lock.release();
    }
  });
}

// 生ヘッダーの表示(Thunderbird の「ソースを表示」のヘッダー部分)
app.get('/api/messages/:uid/headers', async (req, res, next) => {
  const mailbox = req.query.mailbox || 'INBOX';
  try {
    const account = getAccount(req.query.account);
    let headerBuf;
    if (isPop3(account)) {
      headerBuf = await fetchRawMessage(account, req.params.uid, mailbox);
    } else {
      // IMAP はヘッダーだけ取得(本文をダウンロードしない)
      headerBuf = await withImap(account.id, async (client) => {
        const lock = await client.getMailboxLock(mailbox);
        try {
          const msg = await client.fetchOne(
            String(Number(req.params.uid)),
            { headers: true },
            { uid: true }
          );
          if (!msg?.headers) {
            const err = new Error('メールが見つかりません');
            err.status = 404;
            throw err;
          }
          return msg.headers;
        } finally {
          lock.release();
        }
      });
    }
    // ヘッダー部 = 最初の空行まで
    const text = headerBuf.toString('utf8');
    const end = text.search(/\r?\n\r?\n/);
    res.json({ headers: (end === -1 ? text : text.slice(0, end)).trimEnd() });
  } catch (err) {
    next(err);
  }
});

// メール全体を .eml としてダウンロード
app.get('/api/messages/:uid/source', async (req, res, next) => {
  const mailbox = req.query.mailbox || 'INBOX';
  try {
    const account = getAccount(req.query.account);
    const raw = await fetchRawMessage(account, req.params.uid, mailbox);
    const name = `message-${req.params.uid}.eml`;
    res.set('Content-Type', 'message/rfc822');
    res.set('Content-Disposition', contentDisposition(name));
    res.send(raw);
  } catch (err) {
    next(err);
  }
});

// 添付ファイルの取得(ダウンロード/プレビュー用)
app.get('/api/messages/:uid/attachment/:idx', async (req, res, next) => {
  const mailbox = req.query.mailbox || 'INBOX';
  const idx = Number(req.params.idx);
  try {
    const account = getAccount(req.query.account);
    // IMAP は必要な添付のパートだけを取りに行く(メール全体は落とさない)
    if (!isPop3(account)) {
      const uid = Number(req.params.uid);
      // サーバーが全部受け取ってから送るのではなく、届いたそばからブラウザへ
      // 流す。待ち時間中も進み具合が分かり、体感も速くなる
      const sent = await withImap(req.query.account, async (client) => {
        const lock = await client.getMailboxLock(mailbox);
        try {
          const meta = await fetchStructure(client, uid);
          if (!meta) return { ok: false };
          const target = scanStructure(meta.bodyStructure).attachments[idx];
          if (!target) return { ok: false, notFound: true };
          // 添付されたメール(.eml)はパート指定だとヘッダーが欠けるサーバーが
          // あるため、メール全体から取り出す方(下の従来処理)に任せる
          if (target.contentType === 'message/rfc822') return { ok: false };
          const dl = await client
            .download(String(uid), target.part, { uid: true })
            .catch(() => null);
          if (!dl?.content) return { ok: false }; // 取れなければ従来処理へ
          const iter = dl.content[Symbol.asyncIterator]();
          const first = await iter.next();
          if (first.done) return { ok: false }; // 空なら従来処理へ
          res.set('Content-Type', attachmentType(target));
          res.set('Content-Disposition', contentDisposition(target.filename));
          for (let chunk = first; !chunk.done; chunk = await iter.next()) {
            if (res.writableEnded) break; // 画面側が中断した
            if (!res.write(chunk.value)) await once(res, 'drain');
          }
          res.end();
          return { ok: true };
        } finally {
          lock.release();
        }
      }, 'download');
      if (sent.ok) return;
      if (sent.notFound) {
        return res.status(404).json({ error: '添付ファイルが見つかりません' });
      }
      // パート指定で取れなかったときは、従来どおりメール全体から取り出す
      const parsed = await parseFullMessage(account, req.params.uid, mailbox);
      const att = (parsed.attachments || [])[idx];
      if (!att) return res.status(404).json({ error: '添付ファイルが見つかりません' });
      res.set('Content-Type', attachmentType(att));
      res.set('Content-Disposition', contentDisposition(att.filename));
      return res.send(att.content);
    }
    const parsed = await parseFullMessage(account, req.params.uid, mailbox);
    const att = (parsed.attachments || [])[idx];
    if (!att) return res.status(404).json({ error: '添付ファイルが見つかりません' });
    res.set('Content-Type', attachmentType(att));
    res.set('Content-Disposition', contentDisposition(att.filename));
    res.send(att.content);
  } catch (err) {
    next(err);
  }
});

// 添付ファイルの一括ダウンロード(ZIP)
app.get('/api/messages/:uid/attachments.zip', async (req, res, next) => {
  const mailbox = req.query.mailbox || 'INBOX';
  try {
    const account = getAccount(req.query.account);
    const parsed = await parseFullMessage(account, req.params.uid, mailbox);
    const atts = parsed.attachments || [];
    if (!atts.length) return res.status(404).json({ error: '添付ファイルがありません' });
    const zip = buildZip(
      atts.map((a, i) => ({ name: a.filename || `attachment-${i + 1}`, data: a.content }))
    );
    const zipName = `${(parsed.subject || 'attachments').slice(0, 40)}.zip`;
    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', contentDisposition(zipName));
    res.send(zip);
  } catch (err) {
    next(err);
  }
});

// 既読/重要(★)/要返信(↩)フラグの切り替え
const FLAG_NAMES = { seen: '\\Seen', flagged: '\\Flagged', needsReply: 'NeedsReply' };

app.post('/api/messages/:uid/flags', async (req, res, next) => {
  const mailbox = req.query.mailbox || 'INBOX';
  const body = req.body || {};
  try {
    const account = getAccount(req.query.account);
    if (isPop3(account)) {
      const found = await withPop3Index(account.id, (index) => {
        const entry = index[String(req.params.uid)];
        if (!entry) return false;
        for (const key of Object.keys(FLAG_NAMES)) {
          if (body[key] !== undefined) entry[key] = Boolean(body[key]);
        }
        entry.flagTs = Date.now();
        return true;
      });
      if (!found) return res.status(404).json({ error: 'メールが見つかりません' });
      markSync('pop3'); // 既読・★・↩を他のPCへも引き継ぐ
      return res.json({ ok: true });
    }
    const uid = String(Number(req.params.uid));
    await withImap(req.query.account, async (client) => {
      const lock = await client.getMailboxLock(mailbox);
      try {
        for (const [key, flag] of Object.entries(FLAG_NAMES)) {
          if (body[key] === undefined) continue;
          if (body[key]) {
            await client.messageFlagsAdd(uid, [flag], { uid: true });
          } else {
            await client.messageFlagsRemove(uid, [flag], { uid: true });
          }
        }
      } finally {
        lock.release();
      }
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// 複数メールのフラグを一括変更(1回の IMAP コマンドで処理)
app.post('/api/messages/bulk-flags', async (req, res, next) => {
  const { account: accountId, mailbox = 'INBOX', uids, ...flags } = req.body || {};
  if (!Array.isArray(uids) || !uids.length) {
    return res.status(400).json({ error: '対象のメールを指定してください' });
  }
  try {
    const account = getAccount(accountId);
    if (isPop3(account)) {
      await withPop3Index(account.id, (index) => {
        for (const id of uids) {
          const entry = index[String(id)];
          if (!entry) continue;
          for (const key of Object.keys(FLAG_NAMES)) {
            if (flags[key] !== undefined) entry[key] = Boolean(flags[key]);
          }
          entry.flagTs = Date.now();
        }
      });
      markSync('pop3');
      return res.json({ ok: true, count: uids.length });
    }
    const uidSet = uids.map((u) => String(Number(u))).join(',');
    await withImap(accountId, async (client) => {
      const lock = await client.getMailboxLock(mailbox);
      try {
        for (const [key, flag] of Object.entries(FLAG_NAMES)) {
          if (flags[key] === undefined) continue;
          if (flags[key]) await client.messageFlagsAdd(uidSet, [flag], { uid: true });
          else await client.messageFlagsRemove(uidSet, [flag], { uid: true });
        }
      } finally {
        lock.release();
      }
    });
    res.json({ ok: true, count: uids.length });
  } catch (err) {
    next(err);
  }
});

// 複数メールの一括削除(1回の IMAP コマンドで処理)
app.post('/api/messages/bulk-delete', async (req, res, next) => {
  const { account: accountId, mailbox = 'INBOX', uids } = req.body || {};
  if (!Array.isArray(uids) || !uids.length) {
    return res.status(400).json({ error: '対象のメールを指定してください' });
  }
  try {
    const account = getAccount(accountId);
    if (isPop3(account)) {
      const snapshot = loadPop3Index(account.id);
      const entries = uids
        .map((id) => [String(id), snapshot[String(id)]])
        .filter(([, e]) => e);
      const toTrash = entries.filter(([, e]) => pop3Folder(e) !== 'Trash');
      const toPurge = entries.filter(([, e]) => pop3Folder(e) === 'Trash');
      // サーバー側の削除は1つの POP3 セッションでまとめて行う
      if (toTrash.length) {
        await withPop3(account, async (client) => {
          const list = await client.uidl();
          for (const [, entry] of toTrash) {
            const found = list.find((e) => e.uid === entry.uidl);
            if (found) await client.dele(found.num);
          }
        }).catch((err) => console.log(`POP3サーバー側の削除に失敗: ${err.message}`));
      }
      await withPop3Index(account.id, (index) => {
        for (const [id] of toTrash) {
          if (index[id]) index[id].folder = 'Trash'; // ローカルのゴミ箱へ
        }
        for (const [id] of toPurge) {
          delete index[id];
          fs.rmSync(path.join(pop3Paths(account.id).dir, id + '.eml'), { force: true });
        }
      });
      return res.json({
        ok: true,
        count: entries.length,
        mode: toPurge.length && !toTrash.length ? 'purge' : 'trash',
      });
    }
    const uidSet = uids.map((u) => String(Number(u))).join(',');
    const mode = await withImap(accountId, (client) =>
      trashOrDelete(client, mailbox, uidSet)
    );
    res.json({ ok: true, count: uids.length, mode });
  } catch (err) {
    next(err);
  }
});

// フォルダ内の全メールをまとめて既読にする
app.post('/api/mailboxes/mark-read', async (req, res, next) => {
  const mailbox = req.query.mailbox || 'INBOX';
  try {
    const account = getAccount(req.query.account);
    if (isPop3(account)) {
      const n = await withPop3Index(account.id, (index) => {
        let marked = 0;
        for (const entry of Object.values(index)) {
          if (!entry.seen && pop3Folder(entry) === mailbox) {
            entry.seen = true;
            entry.flagTs = Date.now();
            marked++;
          }
        }
        return marked;
      });
      if (n > 0) markSync('pop3');
      return res.json({ ok: true, marked: n });
    }
    const marked = await withImap(req.query.account, async (client) => {
      const lock = await client.getMailboxLock(mailbox);
      try {
        const unseen = await client.search({ seen: false });
        if (!unseen?.length) return 0;
        await client.messageFlagsAdd(unseen, ['\\Seen']);
        return unseen.length;
      } finally {
        lock.release();
      }
    });
    res.json({ ok: true, marked });
  } catch (err) {
    next(err);
  }
});

// 統合受信トレイ: 全アカウントの受信トレイをまとめて新しい順に表示。
// total は「そのアカウントに実際にある件数」を返し、limit まで取得する
// (スクロールで続きを読むとき、limit を増やして呼び直す)
const IMAP_LIST_WAIT_MS = Number(process.env.IMAP_LIST_WAIT_MS) || 45 * 1000;

async function listInboxMessages(account, limit = 50, q = '', listFilter = null, listSort = null, force = false) {
  if (isPop3(account)) {
    let index;
    let refreshing = false;
    try {
      ({ index, refreshing } = await pop3RefreshOrCache(account, { force }));
    } catch {
      index = loadPop3Index(account.id);
    }
    let entries = await filterPop3Entries(account, index, q, listFilter);
    if (listSort) entries = entries.map((m) => ({ ...m, size: pop3SizeOf(account.id, m.uid) })).sort(bySize(listSort));
    return {
      refreshing,
      total: entries.length,
      messages: entries.slice(0, limit).map((m) => ({
        uid: m.uid,
        subject: m.subject,
        from: m.from,
        to: m.to,
        date: m.date,
        size: m.size ?? pop3SizeOf(account.id, m.uid),
        seen: Boolean(m.seen),
        flagged: Boolean(m.flagged),
        needsReply: Boolean(m.needsReply),
        hasAttachment: Boolean(m.hasAttachment),
      })),
    };
  }
  // 1つのアカウントが固まっても統合受信トレイ全体を止めない(時間切れは失敗扱いにして他を返す)
  let timer;
  return Promise.race([
    listInboxMessagesImap(account, limit, q, listFilter, listSort, force),
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${IMAP_LIST_WAIT_MS / 1000}秒以内に応答がありません`)),
        IMAP_LIST_WAIT_MS
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

async function listInboxMessagesImap(account, limit, q, listFilter, listSort = null, force = false) {
  const key = [account.id, 'INBOX', 'unified', limit, q, JSON.stringify(listFilter || ''), JSON.stringify(listSort || '')].join('|');
  const { value, refreshing } = await cachedImapList(key, () => listInboxMessagesImapNow(account, limit, q, listFilter, listSort), { force });
  return { ...value, refreshing };
}
async function listInboxMessagesImapNow(account, limit, q, listFilter, listSort = null) {
  return withImapAccount(account, async (client) => {
    const lock = await client.getMailboxLock('INBOX');
    const load = async () => {
      if (q || listFilter) {
        const found = await searchImapUids(client, q, listFilter);
        const uids = found.slice(-limit);
        const messages = uids.length
          ? await fetchListMessages(client, account.id, 'INBOX', uids.join(','), true)
          : [];
        return { total: found.length, messages };
      }
      const total = client.mailbox.exists;
      if (!total) return { total: 0, messages: [] };
      if (listSort) {
        const uids = await uidsBySize(client, listSort, 0, limit);
        const messages = uids.length ? await fetchListMessages(client, account.id, 'INBOX', uids.join(','), true) : [];
        return { total, messages };
      }
      const start = Math.max(1, total - limit + 1);
      const messages = await fetchListMessages(client, account.id, 'INBOX', `${start}:${total}`);
      return { total, messages, plain: true };
    };
    try {
      const { plain, ...result } = await listWithoutSpam(client, account, load);
      // 新しいメールの本文を先読み(すべての受信トレイ)
      if (plain) scheduleBodyPrefetch(account, 'INBOX', [...result.messages].sort((a, b) => new Date(b.date) - new Date(a.date)).map((m) => m.uid));
      return result;
    } finally {
      lock.release();
    }
  });
}

app.get('/api/unified', async (req, res, next) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = 50;
  const q = String(req.query.q || '').trim();
  const listFilter = parseListFilter(req.query);
  const listSort = parseListSort(req.query);
  try {
    const config = loadConfig();
    const targets = config.accounts.filter((a) => a.pass);
    // ページが進むほど各アカウントを深く取得する(最新50件で頭打ちにしない)
    const depth = page * pageSize;
    const results = await Promise.all(
      targets.map(async (a) => {
        try {
          const r = await listInboxMessages(a, depth, q, listFilter, listSort, req.query.refresh === '1');
          return {
            total: r.total,
            messages: r.messages.map((m) => ({
              ...m,
              account: {
                id: a.id,
                name: a.name || a.email || a.user,
                type: a.type || 'imap',
                avatarColor: a.avatarColor || '',
                avatarText: a.avatarText || '',
              },
            })),
          };
        } catch (err) {
          console.log(`統合受信トレイ: ${a.email || a.user} の取得に失敗 (${err.message})`);
          return { total: 0, messages: [] };
        }
      })
    );
    const all = results
      .flatMap((r) => r.messages)
      .sort(listSort ? bySize(listSort) : (a, b) => new Date(b.date) - new Date(a.date));
    const grandTotal = results.reduce((s, r) => s + r.total, 0);
    res.json({
      total: grandTotal,
      page,
      pageSize,
      messages: all.slice((page - 1) * pageSize, page * pageSize),
      refreshing: results.some((r) => r.refreshing),
    });
  } catch (err) {
    next(err);
  }
});

// ゴミ箱フォルダのパスを探す(接続ごとにキャッシュ)
async function findTrashPath(client) {
  if (client.__trashPath !== undefined) return client.__trashPath;
  let trash = null;
  try {
    const boxes = await client.list();
    trash =
      boxes.find((b) => b.specialUse === '\\Trash')?.path ||
      boxes.find((b) => /^(trash|deleted|ゴミ箱)$/i.test(b.name))?.path ||
      null;
  } catch {}
  client.__trashPath = trash;
  return trash;
}

// 開いているフォルダのメールを別のフォルダへ移す。移せなければ、メールは元の場所に残して失敗を知らせる。
// (部品の messageMove は、MOVE に対応しないサーバーでは「写してから消す」で代わりをするが、写すのに失敗しても
//  消すところまで進んでしまう。移動先が使えないときにメールが失われないよう、写せたことを確かめてから消す)
async function moveMessages(client, uidSet, target) {
  if (client.capabilities?.has('MOVE')) {
    if (await client.messageMove(uidSet, target, { uid: true })) return;
  } else if (await client.messageCopy(uidSet, target, { uid: true })) {
    await client.messageDelete(uidSet, { uid: true });
    return;
  }
  const err = new Error(`「${target}」へ移せませんでした(メールは元の場所に残っています)`);
  // (移動先のフォルダが消された・名前が変わったのかもしれないので、次は探し直す)
  client.__junkPath = null;
  client.__trashPath = undefined;
  if (client.usable !== false) err.status = 502; // サーバーが断った(接続切れのときは、つなぎ直してもう一度試させる)
  throw err;
}

// ---- 迷惑メールの設定 ----
// 差出人・ドメイン・件名の言葉を登録しておき、受信トレイに届いた当てはまるメールを迷惑メールフォルダへ移す。
//  - 消すことはしない。IMAP はメールサーバーの迷惑メールフォルダ、POP3 はこの PC の中の迷惑メールフォルダへ移すだけ
//  - 受信トレイの一覧を出すとき・未読を数えるときに、取ってきた見出し(差出人・件名)だけで判断する
//    (そのための問い合わせは増やさない。設定が 1 件も無ければ何もしない)
//  - 設定は config.json とは別のファイルに置く。同期の取り込みは途中で待ちが入り、最後に config.json をまとめて
//    書くので、そのあいだに登録した分が消えないようにするため

const spamRules = require('./lib/spam-rules');
const SPAM_PATH = path.join(DATA_DIR, 'spam-rules.json');
const loadSpamRules = () => spamRules.clean(readJsonSafe(SPAM_PATH, {}));
const saveSpamRules = (rules) => writeFileSafe(SPAM_PATH, JSON.stringify(rules, null, 1));

const ownAddresses = () =>
  new Set(loadConfig().accounts.flatMap((a) => [a.email, a.user]).map((x) => String(x || '').toLowerCase()).filter((x) => x.includes('@')));

// 自動で移すときの判断。設定が無い・切ってあるときは null(= 何もしない)
function spamMatcher() {
  const rules = loadSpamRules();
  if (!rules.auto.on || !spamRules.hasBlock(rules)) return null;
  const ctx = { own: ownAddresses(), contacts: new Set(loadContacts().map((c) => String(c.email || '').toLowerCase())) };
  return (m) => !isSyncSubject(m.subject) && Boolean(spamRules.match(m, rules, ctx));
}

// 迷惑メールフォルダの場所。無いサーバーには作る
async function junkPathOf(client) {
  if (client.__junkPath) return client.__junkPath;
  const find = async () => {
    const boxes = await client.list();
    return (
      boxes.find((b) => b.specialUse === '\\Junk')?.path ||
      boxes.find((b) => /^(junk|spam|bulk ?mail|junk e-?mail|迷惑メール)$/i.test(b.name))?.path ||
      null
    );
  };
  let junk = await find();
  if (!junk) {
    await client.mailboxCreate('Junk');
    junk = await find();
  }
  if (!junk) throw new Error('迷惑メールフォルダを用意できませんでした');
  client.__junkPath = junk;
  return junk;
}

const spamMoved = new Map(); // `${accountId}|${uid}` → 移した(移している)時刻。2 本の接続から同じメールを二重に移さないため
const spamProblems = new Map(); // accountId → { at, message }。移せなかったアカウント(しばらく試さず、設定画面に出す)
const SPAM_RETRY_MS = 10 * 60 * 1000;

// 開いている受信トレイのメール(rows)のうち、設定に当てはまるものを迷惑メールフォルダへ移す。
// 戻り値: 受信トレイから除くべき UID(移せなかったときは空 = そのまま見せる)
async function sweepSpam(client, account, rows) {
  const gone = new Set();
  const isSpam = spamMatcher();
  if (!isSpam) return gone;
  const failed = spamProblems.get(account.id);
  if (failed && Date.now() - failed.at < SPAM_RETRY_MS) return gone;
  const now = Date.now();
  for (const [k, at] of spamMoved) if (now - at > 60 * 1000) spamMoved.delete(k);
  const key = (uid) => `${account.id}|${uid}`;
  const hits = rows.filter(isSpam).map((m) => m.uid);
  const mine = hits.filter((uid) => !spamMoved.has(key(uid)));
  hits.forEach((uid) => gone.add(uid));
  if (!mine.length) return gone;
  mine.forEach((uid) => spamMoved.set(key(uid), now));
  try {
    await moveMessages(client, mine.join(','), await junkPathOf(client));
    spamProblems.delete(account.id);
    imapListDrop(account.id);
    unreadChanged(account.id);
    console.log(`迷惑メールの設定: ${account.email || account.user} の ${mine.length} 件を迷惑メールフォルダへ移しました`);
  } catch (err) {
    mine.forEach((uid) => {
      spamMoved.delete(key(uid));
      gone.delete(uid);
    });
    spamProblems.set(account.id, { at: now, message: err.message });
    console.log(`迷惑メールの設定: ${account.email || account.user} のメールを移せませんでした(${err.message})`);
  }
  return gone;
}

// 受信トレイの一覧を取り、当てはまるメールを移したら、その分を詰めて取り直す
// (取り直さないと、次のページとのあいだで、移した数だけメールが抜ける)
async function listWithoutSpam(client, account, load) {
  for (let i = 0; ; i++) {
    const result = await load();
    const gone = await sweepSpam(client, account, result.messages);
    if (!gone.size) return result;
    if (i >= 2) {
      return { ...result, total: Math.max(0, result.total - gone.size), messages: result.messages.filter((m) => !gone.has(m.uid)) };
    }
  }
}

// POP3: 取り込み済みの受信トレイから、当てはまるメールをこの PC の迷惑メールフォルダへ移す
function sweepPop3Index(index) {
  const isSpam = spamMatcher();
  if (!isSpam) return 0;
  let n = 0;
  for (const m of Object.values(index)) {
    if (pop3Folder(m) !== 'INBOX' || !isSpam(m)) continue;
    m.folder = 'Junk';
    n++;
  }
  return n;
}
function sweepPop3Accounts() {
  if (!spamMatcher()) return;
  for (const a of loadConfig().accounts.filter(isPop3)) {
    withPop3Index(a.id, (index) => sweepPop3Index(index)).catch((err) => console.log(`迷惑メールの設定: ${err.message}`));
  }
}

function spamRulesChanged() {
  spamProblems.clear(); // (移せなかったアカウントも、設定を変えたらすぐ試し直す)
  imapListDrop();
  unreadChanged();
  sweepPop3Accounts();
}
// ほかの PC の設定を取り込む。変わったら true
function applyRemoteSpamRules(remote) {
  if (!remote) return false;
  const local = loadSpamRules();
  const merged = spamRules.merge(local, remote);
  if (canonicalJson(merged) === canonicalJson(local)) return false;
  saveSpamRules(merged);
  spamRulesChanged();
  return true;
}
// 同期データに載せる分(何も設定していなければ載せない)
function spamRulesForSync(remote) {
  const merged = spamRules.merge(loadSpamRules(), remote);
  return spamRules.isEmpty(merged) ? undefined : merged;
}

// [{ value, type, kind }] を確かめて、登録するキーにする(1 つでも使えなければ、何も変えずに断る)
function parseSpamChanges(changes) {
  const own = ownAddresses();
  return (Array.isArray(changes) ? changes : []).slice(0, 200).map((c) => {
    if (!['block', 'allow', 'off'].includes(c?.kind)) throw Object.assign(new Error('設定の種類が正しくありません'), { status: 400 });
    if (c.type === 'word' && c.kind === 'allow') throw Object.assign(new Error('件名の言葉は「迷惑メールにする」だけに使えます'), { status: 400 });
    return { key: spamRules.keyFrom(c.value, c.type, c.kind, { own }), kind: c.kind };
  });
}
function applySpamChanges(list, auto) {
  if (!list.length && typeof auto !== 'boolean') return;
  let rules = loadSpamRules();
  for (const c of list) rules = spamRules.set(rules, c.key, c.kind);
  if (typeof auto === 'boolean') rules = spamRules.setAuto(rules, auto);
  saveSpamRules(rules);
  spamRulesChanged();
  scheduleSyncPush();
}

function spamSettingsView() {
  const rules = loadSpamRules();
  const names = new Map(loadConfig().accounts.map((a) => [a.id, a.email || a.user]));
  return {
    auto: rules.auto.on,
    rules: spamRules.list(rules),
    problems: [...spamProblems].filter(([id]) => names.has(id)).map(([id, p]) => ({ account: names.get(id), message: p.message })),
  };
}
app.get('/api/spam', (req, res) => res.json(spamSettingsView()));
app.post('/api/spam', (req, res, next) => {
  try {
    applySpamChanges(parseSpamChanges(req.body?.changes), req.body?.auto);
    res.json(spamSettingsView());
  } catch (err) {
    next(err);
  }
});

// 選んだメールを迷惑メールフォルダへ移す(junk: true) / 受信トレイへ戻す(junk: false)。
// changes があれば、差出人の登録も一緒に行う
app.post('/api/messages/junk', async (req, res, next) => {
  const { account: accountId, mailbox = 'INBOX', uids, junk, changes } = req.body || {};
  if (!Array.isArray(uids) || !uids.length) return res.status(400).json({ error: '対象のメールを指定してください' });
  try {
    const list = parseSpamChanges(changes);
    // 戻すときは先に登録する(後だと、戻したメールがすぐまた移されることがある)。
    // 移すときは後(先だと、自動の振り分けと同時に同じメールを移そうとすることがある)
    if (!junk) applySpamChanges(list);
    const account = getAccount(accountId);
    if (isPop3(account)) {
      const count = await withPop3Index(account.id, (index) => {
        const entries = uids.map((id) => index[String(id)]).filter(Boolean);
        for (const e of entries) e.folder = junk ? 'Junk' : 'INBOX';
        return entries.length;
      });
      if (!count) return res.status(404).json({ error: 'メールが見つかりません' });
    } else {
      const uidSet = uids.map(Number).filter((n) => Number.isInteger(n) && n > 0).join(',');
      await withImap(accountId, async (client) => {
        const target = junk ? await junkPathOf(client) : 'INBOX';
        if (target === mailbox) return;
        const lock = await client.getMailboxLock(mailbox);
        try {
          await moveMessages(client, uidSet, target);
        } finally {
          lock.release();
        }
      });
    }
    if (junk) applySpamChanges(list);
    res.json({ ok: true, count: uids.length });
  } catch (err) {
    next(err);
  }
});

// メールの削除: まずゴミ箱へ移動。ゴミ箱の中(またはゴミ箱が無いサーバー)では完全削除
async function trashOrDelete(client, mailbox, uidSet) {
  const trash = await findTrashPath(client);
  const inTrash = trash && mailbox === trash;
  const lock = await client.getMailboxLock(mailbox);
  try {
    if (trash && !inTrash) {
      await moveMessages(client, uidSet, trash);
      return 'trash';
    }
    await client.messageDelete(uidSet, { uid: true });
    return 'purge';
  } finally {
    lock.release();
  }
}

app.delete('/api/messages/:uid', async (req, res, next) => {
  const mailbox = req.query.mailbox || 'INBOX';
  try {
    const account = getAccount(req.query.account);
    if (isPop3(account)) {
      const id = String(req.params.uid);
      const entry = loadPop3Index(account.id)[id];
      if (!entry) return res.status(404).json({ error: 'メールが見つかりません' });
      if (pop3Folder(entry) !== 'Trash') {
        // まずローカルのゴミ箱へ。サーバー側からは削除(再取り込みを防ぐ)
        await withPop3(account, async (client) => {
          const list = await client.uidl();
          const found = list.find((e) => e.uid === entry.uidl);
          if (found) await client.dele(found.num);
        }).catch((err) => console.log(`POP3サーバー側の削除に失敗: ${err.message}`));
        await withPop3Index(account.id, (index) => {
          if (index[id]) index[id].folder = 'Trash';
        });
        return res.json({ ok: true, mode: 'trash' });
      }
      // ゴミ箱内での削除は完全削除
      await withPop3Index(account.id, (index) => {
        delete index[id];
      });
      fs.rmSync(path.join(pop3Paths(account.id).dir, id + '.eml'), { force: true });
      return res.json({ ok: true, mode: 'purge' });
    }
    const uid = String(Number(req.params.uid));
    const mode = await withImap(req.query.account, (client) =>
      trashOrDelete(client, mailbox, uid)
    );
    res.json({ ok: true, mode });
  } catch (err) {
    next(err);
  }
});

// ---- 宛先の多いメール: メールサーバーが受け付ける人数ずつに分けて、全員に送る ----
// メールサーバーには「1 通あたりの宛先は ○ 人まで」という上限があることが多い(20 人前後のこともある)。
// 上限を超えた宛先はサーバーに断られるが、以前はそれを見ずに「送信しました」と出していたため、
// 後ろの人にだけ届かないことがあった。
//  - 同じ 1 通(同じ Message-ID・同じ本文)を、宛先を少しずつに分けて何回かに分けて渡す。受け取る側には 1 通ずつ届く
//  - 「多すぎる」と断られた宛先は、次の回に回す。受け付けられた人数を覚えて、次からはその人数で分ける
//  - それでも送れなかった宛先(存在しないアドレスなど)は、理由と一緒に返す(黙って捨てない)
const SMTP_MAX_RCPT = Math.max(1, Number(process.env.SMTP_MAX_RCPT) || 15); // 1 回に渡す宛先の数(多くのサーバーで通る控えめな数)
const smtpRcptLimit = new Map(); // SMTP サーバー → そのサーバーが 1 回で受け付けた人数

const smtpReplyOf = (e) => `${e?.responseCode || ''} ${String(e?.response || e?.message || '').replace(/^\d{3}[ -]/, '')}`.trim();
// 「宛先が多すぎる」という断り方か(452 は「容量不足」にも使われるので、その場合を除く)
function isTooManyRecipients(e) {
  const text = String(e?.response || e?.message || '');
  if (/too many (recipients|rcpt)|recipient limit|max(imum)?[ \w]*recipients|recipients? (count )?exceed/i.test(text)) return true;
  return Number(e?.responseCode) === 452 && !/storage|quota|full|space|mailbox/i.test(text);
}
// 送れなかった理由を、利用者向けの言葉にする(サーバーの応答も添える)
function smtpFailureReason(e) {
  const code = Number(e?.responseCode) || 0;
  const text = String(e?.response || e?.message || '');
  let jp = 'メールサーバーがこの宛先を受け付けませんでした';
  if (isTooManyRecipients(e)) jp = 'メールサーバーの宛先の数の上限に達しました';
  else if (/user unknown|no such user|unknown user|does not exist|recipient .*rejected|5\.1\.1|invalid (recipient|mailbox)|mailbox (not found|unavailable)/i.test(text)) jp = 'このアドレスは存在しないようです';
  else if (/quota|mailbox full|over ?quota|insufficient storage|5\.2\.2/i.test(text)) jp = '相手の受信箱がいっぱいです';
  else if (/relay|not permitted|access denied|5\.7\.1/i.test(text)) jp = 'メールサーバーが、この宛先への送信を許可していません';
  else if (/syntax|bad (address|recipient)|5\.1\.3|invalid address/i.test(text) || code === 501 || code === 553) jp = 'アドレスの形が正しくないようです';
  else if (code >= 400 && code < 500) jp = 'メールサーバーが一時的に受け付けませんでした(少し待つと送れることがあります)';
  if (!code && /connection|socket|timeout|closed|ECONN|ETIMEDOUT/i.test(`${e?.code || ''} ${text}`)) {
    return '送っている途中で接続が切れました(届いている可能性があります。相手に確かめてから送り直してください)';
  }
  const reply = smtpReplyOf(e).slice(0, 120);
  return reply ? `${jp}(サーバーの応答: ${reply})` : jp;
}

// 中身を渡すところで断られたとき、人数を減らせば通る見込みがあるか。
// ログインの失敗・差出人の拒否・迷惑メールの判定・大きすぎる などは、人数を減らしても同じなので、やり直さない
// (以前はこれらでも人数を半分にして何度もやり直し、ログインを繰り返して締め出される恐れがあった)
function mayBeTooManyAtData(e) {
  if (!e?.responseCode || e.command !== 'DATA') return false;
  if (isTooManyRecipients(e)) return true;
  return !/spam|virus|malware|phish|block|policy|content|too (large|big)|size|storage|quota|\b5\.(2|3|7)\.\d/i.test(String(e.response || e.message || ''));
}

// 返り値: { messageId, raw(送った中身。BCC の行は入っていない), accepted: [アドレス], failed: [{address, reason}] }
// 1 人にも送れなかったときは、理由を付けて投げる(何も送られていない)
async function sendToAllRecipients(transporter, mailOptions, host) {
  const compiled = new MailComposer(mailOptions).compile();
  const envelope = compiled.getEnvelope();
  const messageId = compiled.messageId();
  const raw = await compiled.build();
  let pending = [...new Set((envelope.to || []).map((a) => String(a).trim()).filter(Boolean))];
  if (!pending.length) throw new Error('宛先がありません');
  const total = pending.length;
  let size = Math.min(SMTP_MAX_RCPT, smtpRcptLimit.get(host) || SMTP_MAX_RCPT);
  const accepted = [];
  const failed = new Map(); // アドレス → 理由
  const tries = new Map(); // アドレス → 一時的な断りでやり直した回数
  let rounds = 0;
  let stalls = 0; // 1 人も受け付けられなかった回が続いた数
  let reduced = false; // 中身を渡すところで断られて、人数を減らした
  const giveUp = (list, e) => {
    for (const a of list) if (!failed.has(a)) failed.set(a, smtpFailureReason(e));
  };
  while (pending.length) {
    if (rounds++) await new Promise((r) => setTimeout(r, 200)); // (続けて渡すので、少しだけ間を空ける)
    const chunk = pending.slice(0, size);
    const rest = pending.slice(chunk.length);
    let ok = [];
    let errors = [];
    try {
      const info = await transporter.sendMail({ envelope: { from: envelope.from, to: chunk }, raw });
      ok = (info.accepted || []).map(String);
      errors = info.rejectedErrors || [];
      // (理由の付かない断りも拾う)
      for (const r of info.rejected || []) if (!errors.some((e) => e.recipient === r)) errors.push({ recipient: String(r), response: 'rejected' });
    } catch (err) {
      if (err.code === 'EENVELOPE' && (err.rejectedErrors || []).length) {
        errors = err.rejectedErrors; // この回の宛先がすべて断られた(中身は渡していない)
      } else if (chunk.length > 1 && mayBeTooManyAtData(err)) {
        // 宛先は通ったのに、中身を渡すところで断られた: 人数を半分にしてやり直す(何も送られていないので、重ねて届かない)
        size = Math.max(1, Math.floor(chunk.length / 2));
        reduced = true;
        if (++stalls > 6) {
          giveUp(pending, err);
          break;
        }
        continue;
      } else {
        // 応答の無い失敗(回線が切れた など): 届いたかどうか分からないので、やり直さない
        if (!accepted.length) throw err;
        giveUp(chunk, err);
        for (const a of rest) if (!failed.has(a)) failed.set(a, 'この宛先にはまだ送っていません(その前の宛先で送信が止まったため)');
        break;
      }
    }
    accepted.push(...ok);
    if (reduced && ok.length) {
      smtpRcptLimit.set(host, size); // 減らしたら通った: 次からは、この人数から始める(通らなかったときは覚えない)
      reduced = false;
    }
    const again = [];
    for (const e of errors) {
      const addr = String(e.recipient || '');
      if (!addr) continue;
      const code = Number(e.responseCode) || 0;
      const n = tries.get(addr) || 0;
      if (isTooManyRecipients(e)) again.push(addr); // 次の回に回す(人数の上限なので、この人のせいではない)
      else if (code >= 400 && code < 500 && n < 2) {
        tries.set(addr, n + 1);
        again.push(addr);
      } else failed.set(addr, smtpFailureReason(e));
    }
    if (ok.length && errors.some(isTooManyRecipients)) {
      // このサーバーが 1 回で受け付けた人数を覚える(次からは、その人数で分ける)
      size = Math.max(1, Math.min(size, ok.length));
      smtpRcptLimit.set(host, size);
      console.log(`送信: ${host} は 1 回に ${size} 人までしか受け付けないため、宛先を分けて送ります`);
    }
    stalls = ok.length ? 0 : stalls + 1;
    pending = [...rest, ...again]; // (断られた人は後ろへ。先に、まだ試していない人へ送る)
    if (stalls >= 3) {
      for (const e of errors) if (!failed.has(String(e.recipient))) failed.set(String(e.recipient), smtpFailureReason(e));
      for (const a of pending) if (!failed.has(a)) failed.set(a, 'メールサーバーが受け付けませんでした');
      break;
    }
  }
  for (const a of accepted) failed.delete(a);
  const failedList = [...failed].map(([address, reason]) => ({ address, reason }));
  if (!accepted.length) {
    const err = new Error(
      `どの宛先にも送れませんでした: ${failedList.slice(0, 5).map((f) => `${f.address} … ${f.reason}`).join(' / ')}${failedList.length > 5 ? ` ほか ${failedList.length - 5} 件` : ''}`
    );
    err.status = 502;
    throw err;
  }
  if (rounds > 1 || failedList.length) console.log(`送信: 宛先 ${total} 人を ${rounds} 回に分けて送りました(送れた ${accepted.length} / 送れなかった ${failedList.length})`);
  return { messageId, raw, accepted, failed: failedList, total };
}

// メール送信の共通処理(即時送信・予約送信の両方から使う)
// 返り値の failed: 送れなかった宛先 [{address, reason}](全員に送れたら空)
async function deliverMail(account, { to, cc, bcc, subject, text, bccSelf, attachments, inReplyTo, references }) {
  const transporter = nodemailer.createTransport({
    host: account.smtp.host,
    port: account.smtp.port,
    secure: account.smtp.secure,
    auth: await smtpAuthFor(account),
  });
  const from = account.name
    ? `"${account.name.replace(/"/g, '')}" <${account.email || account.user}>`
    : account.email || account.user;
  const bccList = [
    ...(bcc ? [bcc] : []),
    ...(bccSelf ? [account.email || account.user] : []), // 自分にBCC(控え)
  ];
  const mailOptions = {
    from,
    to,
    cc: cc || undefined,
    bcc: bccList.length ? bccList.join(', ') : undefined,
    subject: subject || '(件名なし)',
    text,
    // どのメールへの返信か(相手のメールソフトで、元のメールと同じ会話にまとまる)
    inReplyTo: inReplyTo || undefined,
    references: references || undefined,
    attachments: (attachments || []).map((a) => ({
      filename: a.filename || 'attachment',
      content: Buffer.from(a.data, 'base64'),
      contentType: a.contentType || undefined,
    })),
  };
  const info = await sendToAllRecipients(transporter, mailOptions, String(account.smtp.host || '').toLowerCase());

  // 送信済みフォルダへ保存(失敗しても送信自体は成功扱い。
  // POP3 はサーバーにフォルダが無いため、ローカルの「送信済み」に保存)
  try {
    // 控えは、送ったメールそのもの(BCC の行は入っていない)
    const raw = info.raw;
    if (isPop3(account)) {
      const { dir } = pop3Paths(account.id);
      fs.mkdirSync(dir, { recursive: true });
      const id = 'sent-' + crypto.randomUUID().replace(/-/g, '');
      fs.writeFileSync(path.join(dir, id + '.eml'), raw);
      await withPop3Index(account.id, (index) => {
        index[id] = {
          uidl: null,
          folder: 'Sent',
          seen: true,
          subject: subject || '(件名なし)',
          from: account.email || account.user,
          to,
          date: new Date().toISOString(),
          hasAttachment: (attachments || []).length > 0,
        };
      });
    } else if (MS_HOST_RE.test(String(account.smtp?.host || '').trim())) {
      // Microsoft(Outlook.com / Microsoft 365)は SMTP で送ると自分で「送信済みアイテム」に控えを置く。
      // ここでも入れると同じメールが 2 通並ぶので、何もしない
    } else {
      await withImap(account.id, async (client) => {
        const list = await client.list();
        const sent =
          list.find((b) => b.specialUse === '\\Sent') ||
          list.find((b) => /sent/i.test(b.path));
        if (sent) {
          await client.append(sent.path, raw, ['\\Seen']);
        }
      });
    }
  } catch {
    // Gmail は SMTP 送信時に自動で送信済みへ保存するため、ここでの失敗は無視してよい
  }
  return info;
}

// 転送元メールの添付ファイルを取り出して添付リストに変換
// (thread: サーバー上の下書きを送るとき、その下書きが「どのメールへの返信か」も一緒に返す)
async function resolveForwardAttachments(forwardFrom) {
  if (!forwardFrom?.account || !forwardFrom?.uid) return { attachments: [], thread: {} };
  const account = getAccount(forwardFrom.account);
  const parsed = await parseFullMessage(
    account,
    forwardFrom.uid,
    forwardFrom.mailbox || 'INBOX'
  );
  return {
    attachments: (parsed.attachments || []).map((a, i) => ({
      filename: a.filename || `attachment-${i + 1}`,
      contentType: a.contentType || 'application/octet-stream',
      data: a.content.toString('base64'),
    })),
    thread: parsed.inReplyTo
      ? { inReplyTo: msgIdsOf(parsed.inReplyTo)[0], references: msgIdsOf(parsed.references).join(' ') || msgIdsOf(parsed.inReplyTo)[0] }
      : {},
  };
}

// ---- 二重送信の防止 ----
// 同じメールが 2 回送られる経路を全部ふさぐ:
//  - 同じ作成画面からの送り直し(ボタンの二度押し・通信の切れ目での再送): 作成画面ごとの sendId で見分ける
//  - 別の窓・別の経路からの同じ内容: 宛先・件名・本文・添付の指紋が 2 分以内に一致したら止める
//  - 送信中(SMTP 応答待ち)にもう一度来た場合: 送信中として止める
// 記録は sent-log.json に残し(本文は残さない)、本体を立ち上げ直しても効く
const SENT_LOG_PATH = path.join(DATA_DIR, 'sent-log.json');
const SEND_DEDUPE_ID_MS = 10 * 60 * 1000; // 同じ sendId は 10 分間
const SEND_DEDUPE_FP_MS = 2 * 60 * 1000; // 同じ内容は 2 分間
const sendingNow = new Map(); // key -> 開始時刻(送信中)

function loadSentLog() {
  try {
    return JSON.parse(fs.readFileSync(SENT_LOG_PATH, 'utf8'));
  } catch {
    return [];
  }
}

function recordSent(entry) {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const log = loadSentLog().filter((e) => e.at > cutoff).slice(-500);
  log.push(entry);
  try {
    fs.writeFileSync(SENT_LOG_PATH, JSON.stringify(log));
  } catch {}
}

function sendFingerprint(accountId, { to, cc, bcc, subject, text, attachments }) {
  const att = (attachments || []).map((a) => `${a.filename || ''}:${(a.data || '').length}`).join(',');
  return crypto
    .createHash('sha256')
    .update([accountId, to || '', cc || '', bcc || '', subject || '', text || '', att].join('\u0000'))
    .digest('hex');
}

// 送ってよければ null、止めるべきなら {status, body} を返す
function checkDuplicateSend(sendId, fp) {
  const now = Date.now();
  for (const [key, at] of sendingNow) if (now - at > 10 * 60 * 1000) sendingNow.delete(key);
  if ((sendId && sendingNow.has(`id:${sendId}`)) || sendingNow.has(`fp:${fp}`)) {
    return { status: 409, body: { error: 'このメールはいま送信中です(二重送信を防ぎました)。しばらく待ってから送信済みを確認してください', duplicate: true } };
  }
  const log = loadSentLog();
  const byId = sendId && log.find((e) => e.sendId === sendId && now - e.at < SEND_DEDUPE_ID_MS);
  if (byId) return { status: 200, body: { ok: true, duplicate: true, sentAt: byId.at } }; // 同じ画面からの送り直し: 送ったことにする
  const byFp = log.find((e) => e.fp === fp && now - e.at < SEND_DEDUPE_FP_MS);
  if (byFp) {
    const sec = Math.round((now - byFp.at) / 1000);
    return {
      status: 409,
      body: { error: `同じ内容のメールを ${sec} 秒前に送信済みです(二重送信を防ぎました)。もう一度送りたい場合は 2 分以上あけてください`, duplicate: true },
    };
  }
  return null;
}

// メール送信(送信済みフォルダにも保存 → 他の PC からも見える)
app.post('/api/send', async (req, res, next) => {
  const { account: accountId, to, cc, bcc, subject, text, bccSelf, attachments, forwardFrom, fromServerDraft, replyOf, sendId } =
    req.body || {};
  // (宛先は To・CC・BCC のどれかにあればよい。BCC だけで送れば、受け取った人どうしにアドレスが見えない)
  if (!(to || cc || bcc) || !text) {
    return res.status(400).json({ error: '宛先と本文は必須です' });
  }
  const fp = sendFingerprint(accountId, { to, cc, bcc, subject, text, attachments });
  const keys = [`fp:${fp}`, ...(sendId ? [`id:${sendId}`] : [])];
  try {
    const account = getAccount(accountId);
    const dup = checkDuplicateSend(sendId, fp);
    if (dup) {
      console.log(
        `送信を止めました(重複): ${account.email || account.user} → ${String(to || cc || "(BCC のみ)").slice(0, 80)} ` +
          `件名=${subject ? JSON.stringify(String(subject).slice(0, 40)) : '(空)'} sendId=${String(sendId || '').slice(0, 8) || '-'} → ${dup.body.error || '送信済み扱い'}`
      );
      return res.status(dup.status).json(dup.body);
    }
    for (const k of keys) sendingNow.set(k, Date.now());
    const carried = await resolveForwardAttachments(forwardFrom); // 転送時は元の添付も含める
    const allAttachments = [...(attachments || []), ...carried.attachments];
    const thread = { ...(fromServerDraft ? carried.thread : {}), ...(await replyHeadersOf(replyOf)) };
    // 送信の記録(件名が空で届いた、二重に届いた、という報告の切り分け用。本文は残さない)
    console.log(
      `送信: ${account.email || account.user} → ${String(to || cc || "(BCC のみ)").slice(0, 80)} ` +
        `件名=${subject ? JSON.stringify(String(subject).slice(0, 40)) : '(空)'} 添付=${allAttachments.length} sendId=${String(sendId || '').slice(0, 8) || '-'}`
    );
    const info = await deliverMail(account, {
      to,
      cc,
      bcc,
      subject,
      text,
      bccSelf,
      attachments: allAttachments,
      ...thread,
    });
    recordSent({
      at: Date.now(),
      sendId: sendId || '',
      fp,
      account: account.email || account.user,
      to: String(to || cc || '(BCC のみ)').slice(0, 200),
      subject: String(subject || '').slice(0, 100),
      messageId: info?.messageId || '',
      ...(info.failed.length ? { failed: info.failed.map((f) => f.address).slice(0, 50) } : {}),
    });
    // failed: 送れなかった宛先(画面で知らせ、その人たちにだけ送り直せるようにする)
    res.json({ ok: true, sent: info.accepted.length, total: info.total, failed: info.failed });
  } catch (err) {
    next(err);
  } finally {
    for (const k of keys) sendingNow.delete(k);
  }
});

// 最近の送信記録(二重送信の切り分け用。本文は含まない)
app.get('/api/sent-log', (req, res) => {
  res.json(loadSentLog().slice(-50).reverse());
});

// ---- 下書き ----

const DRAFTS_PATH = path.join(DATA_DIR, 'drafts.json');

function loadDrafts() {
  const list = readJsonSafe(DRAFTS_PATH, []);
  return Array.isArray(list) ? list : [];
}

function saveDrafts(drafts) {
  writeFileSafe(DRAFTS_PATH, JSON.stringify(drafts));
}

app.get('/api/drafts', (req, res) => {
  res.json(loadDrafts());
});

// このアプリの中の下書きを 1 件保存する(同じ id があれば置き換える)
// serverDraft: メールサーバーの「下書き」フォルダにある下書きを開いて編集した続きのとき、元の下書きの場所
// forwardFrom / replyOf: 転送・返信の書きかけのとき、どのメールの転送・返信か(転送は、送るときに元の添付を付ける)
// fileNames: 付けていたファイルの名前(中身は残さない)
const DRAFT_LINK_KEYS = ['account', 'accountKey', 'mailbox', 'uid', 'messageId', 'references'];
const draftLinkOf = (v) => (v && typeof v === 'object' ? Object.fromEntries(DRAFT_LINK_KEYS.filter((k) => v[k]).map((k) => [k, v[k]])) : null);
// アカウントの番号は PC ごとに違うので、ほかの PC へ渡すときはアドレスに置き換え、受け取ったらその PC の番号に戻す
function draftLinksForSync(draft, config) {
  const out = { ...draft };
  for (const k of ['forwardFrom', 'replyOf']) {
    if (!draft[k]) continue;
    const a = config.accounts.find((x) => x.id === draft[k].account);
    out[k] = { ...draft[k], account: undefined, accountKey: a ? accountSyncKey(a) : draft[k].accountKey };
  }
  return out;
}
function draftLinksFromSync(draft, config) {
  const out = { ...draft };
  for (const k of ['forwardFrom', 'replyOf']) {
    if (!draft[k]) continue;
    const a = config.accounts.find((x) => accountSyncKey(x) === draft[k].accountKey);
    out[k] = { ...draft[k], account: a?.id };
  }
  return out;
}
function saveLocalDraft({ id, account, to, cc, bcc, subject, text, bccSelf, serverDraft, forwardFrom, replyOf, fileNames }) {
  const drafts = loadDrafts();
  const link =
    serverDraft && serverDraft.account && serverDraft.mailbox && serverDraft.uid
      ? { account: String(serverDraft.account), mailbox: String(serverDraft.mailbox), uid: Number(serverDraft.uid) || String(serverDraft.uid) }
      : null;
  const draft = {
    id: id || crypto.randomUUID(),
    account: account || '',
    to: to || '',
    cc: cc || '',
    bcc: bcc || '',
    subject: subject || '',
    text: text || '',
    bccSelf: Boolean(bccSelf),
    ...(link ? { serverDraft: link } : {}),
    ...(forwardFrom && !link ? { forwardFrom: draftLinkOf(forwardFrom) } : {}),
    ...(replyOf ? { replyOf: draftLinkOf(replyOf) } : {}),
    ...(Array.isArray(fileNames) && fileNames.length ? { fileNames: fileNames.slice(0, 50).map((n) => String(n).slice(0, 200)) } : {}),
    savedAt: new Date().toISOString(),
  };
  const idx = drafts.findIndex((d) => d.id === draft.id);
  if (idx >= 0) drafts[idx] = draft;
  else drafts.push(draft);
  saveDrafts(drafts);
  // POP3 アカウントの下書きは他のPCとも共有する
  if (isPop3(loadConfig().accounts.find((a) => a.id === draft.account) || {})) {
    scheduleSyncPush();
  }
  return draft;
}

app.post('/api/drafts', (req, res) => {
  res.json(saveLocalDraft(req.body || {}));
});

// ---- メールサーバーの「下書き」フォルダにある下書き(Gmail などで作ったもの)を、編集した内容で書き換える ----
// 以前は、下書きフォルダの下書きを開いて編集し、送らずに閉じると、編集した内容はこのアプリの中の下書きにだけ残り、
// 下書きフォルダの下書きは古いままだった。そこからもう一度開いて送ると、古い本文で送られていた。
//  - 編集した内容の下書きを同じフォルダに入れてから、古い下書きを片付ける(順番を守る: 先に消さない)
//  - 元の下書きに付いていた添付と、返信の下書きの「どのメールへの返信か」はそのまま引き継ぐ
//  - 書き換えられなかったとき(回線が切れている・元の下書きがもう無い など)は、このアプリの中の下書きに残す(内容は失わない)
const serverDraftSaving = new Map(); // `${account}:${mailbox}:${uid}` → 書き換えている最中の処理

async function replaceServerDraft(account, mailbox, uid, { to, cc, bcc, subject, text }, sender = account) {
  const parsed = await parseFullMessage(account, uid, mailbox); // (元の下書きが無ければ、ここで止まる)
  const from = sender.name
    ? `"${sender.name.replace(/"/g, '')}" <${sender.email || sender.user}>`
    : sender.email || sender.user;
  const node = new MailComposer({
    from,
    to: to || undefined,
    cc: cc || undefined,
    bcc: bcc || undefined,
    subject: subject || '',
    text: text || '',
    attachments: (parsed.attachments || []).map((a, i) => ({
      filename: a.filename || `attachment-${i + 1}`,
      content: a.content,
      contentType: a.contentType || undefined,
    })),
    inReplyTo: parsed.inReplyTo || undefined,
    references: parsed.references || undefined,
  }).compile();
  node.keepBcc = true; // (下書きなので、BCC の宛先も残す)
  const draftMessageId = node.messageId();
  const raw = await node.build();
  return withImap(account.id, async (client) => {
    const appended = await client.append(mailbox, raw, ['\\Draft', '\\Seen']);
    // (新しい版はもう入っているので、古い版を片付けられなくても失敗とは扱わない。
    //  失敗と扱うと、同じ内容がこのアプリの中の下書きにも残って二重になる)
    await trashOrDelete(client, mailbox, String(Number(uid))).catch((err) => console.log(`古い下書きを片付けられませんでした: ${err.message}`));
    // この接続が下書きフォルダを開いたままだと、いま足した下書きを数に入れないサーバーがある(一覧に出てこない)。
    // いったん閉じて、次に開くときに数え直させる
    await client.mailboxClose().catch(() => {});
    if (appended?.uid) return appended.uid;
    // 入れたメールの番号を返さないサーバー: 新しいほうから探す(分からないと、続けて保存した分を書き換えられない)
    const lock = await client.getMailboxLock(mailbox);
    try {
      const n = client.mailbox.exists;
      let found = null;
      if (n) {
        for await (const m of client.fetch(`${Math.max(1, n - 9)}:${n}`, { uid: true, envelope: true })) {
          if (m.envelope?.messageId === draftMessageId) found = m.uid;
        }
      }
      return found;
    } catch {
      return null;
    } finally {
      lock.release();
      await client.mailboxClose().catch(() => {});
    }
  });
}

app.post('/api/server-draft', async (req, res, next) => {
  const { account: accountId, fromAccount, mailbox, uid, localDraftId, to, cc, bcc, subject, text, bccSelf } = req.body || {};
  let account;
  let sender; // 画面で選んでいる差出人(下書きのあるアカウントと違うことがある)
  try {
    account = getAccount(accountId);
    sender = (fromAccount && loadConfig().accounts.find((a) => a.id === fromAccount)) || account;
  } catch (err) {
    return next(err);
  }
  if (isPop3(account) || !mailbox || !uid) return res.status(400).json({ error: '書き換える下書きを指定してください' });
  const key = `${account.id}:${mailbox}:${uid}`;
  try {
    // 同じ下書きの保存が重なったとき: 内容が同じなら 1 回で済ませ、違えば(保存中に書き足した など)、
    // 先の保存が終わってから、その新しい版をさらに書き換える(後から来た内容を捨てない)
    const content = { to, cc, bcc, subject, text };
    const same = JSON.stringify([sender.id, content]);
    const running = serverDraftSaving.get(key);
    let entry = running;
    if (!running || running.same !== same) {
      entry = { same };
      entry.work = (async () => {
        const base = running ? await running.work.catch(() => uid) : uid;
        if (!base) throw new Error('書き換えた下書きの場所が分かりません');
        return replaceServerDraft(account, mailbox, base, content, sender);
      })();
      serverDraftSaving.set(key, entry);
      const done = () => serverDraftSaving.get(key) === entry && serverDraftSaving.delete(key);
      entry.work.then(done, done);
    }
    const newUid = await entry.work;
    // 途中で自動保存していた写し(このアプリの中の下書き)は、もう要らない
    if (localDraftId) saveDrafts(loadDrafts().filter((d) => d.id !== localDraftId));
    console.log(`下書きフォルダの下書きを書き換えました: ${account.email || account.user} ${mailbox}`);
    res.json({ ok: true, mailbox, uid: newUid });
  } catch (err) {
    console.log(`下書きフォルダの下書きを書き換えられませんでした(このアプリの中の下書きに残します): ${err.message}`);
    const draft = saveLocalDraft({ id: localDraftId, account: sender.id, to, cc, bcc, subject, text, bccSelf, serverDraft: { account: account.id, mailbox, uid } });
    res.json({ ok: false, savedLocal: true, draft, error: err.message });
  }
});

app.delete('/api/drafts/:id', (req, res) => {
  const drafts = loadDrafts();
  const removed = drafts.find((d) => d.id === req.params.id);
  saveDrafts(drafts.filter((d) => d.id !== req.params.id));
  // 同期で復活しないよう削除を記録し、他のPCへも伝える
  if (removed && isPop3(loadConfig().accounts.find((a) => a.id === removed.account) || {})) {
    addDraftTombstone(removed.id);
    scheduleSyncPush();
  }
  res.json({ ok: true });
});

// ---- メールの移動(フォルダ間・アーカイブ) ----

app.post('/api/messages/:uid/move', async (req, res, next) => {
  const mailbox = req.query.mailbox || 'INBOX';
  const target = String(req.body?.target || '');
  if (!target) return res.status(400).json({ error: '移動先を指定してください' });
  try {
    const account = getAccount(req.query.account);
    if (isPop3(account)) {
      return res.status(400).json({ error: 'POP3アカウントではフォルダ移動はできません' });
    }
    const uid = String(Number(req.params.uid));
    await withImap(req.query.account, async (client) => {
      const lock = await client.getMailboxLock(mailbox);
      try {
        await moveMessages(client, uid, target);
      } finally {
        lock.release();
      }
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ---- 予約送信(取りやめ。以前の予約の後始末だけ残す) ----

const OUTBOX_PATH = path.join(DATA_DIR, 'outbox.json');

function loadOutbox() {
  const list = readJsonSafe(OUTBOX_PATH, []);
  return Array.isArray(list) ? list : [];
}

function saveOutbox(items) {
  writeFileSafe(OUTBOX_PATH, JSON.stringify(items));
}

// 予約送信は取りやめた。予約したメールを送れるのは「その時刻に、その PC でアプリが動いていて、ネットワークにも
// つながっている」ときだけで、常に動いているサーバーが無い以上、送られなかったことに気づけない危険が大きいため。
// 新しい予約は受け付けない。取りやめる前に予約されていたメールは、勝手に送ったり消したりせず、一覧に残して
// 「今すぐ送る」か「取り消す」かを利用者に選んでもらう
app.post('/api/outbox', (req, res) => {
  res.status(410).json({ error: '予約送信の機能は取りやめました(PC が動いていない時刻には送れず、送れなかったことに気づけないため)。すぐ送る場合は、もう一度「送信」を押してください' });
});

app.get('/api/outbox', (req, res) => {
  const config = loadConfig();
  res.json(
    loadOutbox().map((it) => ({
      id: it.id,
      to: it.to,
      subject: it.subject,
      sendAt: it.sendAt,
      createdAt: it.createdAt || '',
      lastError: it.lastError,
      attachmentCount: (it.attachments || []).length,
      accountEmail:
        config.accounts.find((a) => a.id === it.accountId)?.email || '(不明なアカウント)',
    }))
  );
});

app.delete('/api/outbox/:id', (req, res) => {
  const items = loadOutbox();
  const filtered = items.filter((it) => it.id !== req.params.id);
  if (filtered.length === items.length) {
    return res.status(404).json({ error: '予約が見つかりません' });
  }
  saveOutbox(filtered);
  res.json({ ok: true });
});

// 取りやめる前に予約されていたメールを、いま送る(利用者が一覧で「今すぐ送る」を押したとき)
const outboxSending = new Set();
app.post('/api/outbox/:id/send-now', async (req, res, next) => {
  const id = String(req.params.id);
  if (outboxSending.has(id)) return res.status(409).json({ error: '送信中です' });
  const it = loadOutbox().find((x) => x.id === id);
  if (!it) return res.status(404).json({ error: '予約が見つかりません(すでに送ったか、取り消されています)' });
  outboxSending.add(id);
  try {
    const info = await deliverMail(getAccount(it.accountId), it);
    saveOutbox(loadOutbox().filter((x) => x.id !== id));
    console.log(`予約されていたメールを送信しました: ${it.to}`);
    res.json({ ok: true, sent: info.accepted.length, total: info.total, failed: info.failed });
  } catch (err) {
    const items = loadOutbox();
    const cur = items.find((x) => x.id === id);
    if (cur) {
      cur.lastError = err.message;
      saveOutbox(items);
    }
    next(err);
  } finally {
    outboxSending.delete(id);
  }
});

// ---- スマートビュー(全アカウント横断: 要返信・重要・未読・送信済み) ----

const SMART_KINDS = ['needsReply', 'flagged', 'unread', 'sent'];

const keywordSearchState = new Map(); // accountId → 'ok'(印の検索が正しく働く) | 'broken'(当てにならない)
async function smartMessagesFor(account, kind) {
  if (isPop3(account)) {
    const index = loadPop3Index(account.id);
    const folder = kind === 'sent' ? 'Sent' : 'INBOX';
    return (await filterPop3Entries(account, index, '', false, folder))
      .filter((m) => {
        if (kind === 'needsReply') return m.needsReply;
        if (kind === 'flagged') return m.flagged;
        if (kind === 'unread') return !m.seen;
        return true; // sent はフォルダ全件(新しい順に後で50件へ絞る)
      })
      .slice(0, 50)
      .map((m) => ({
        uid: m.uid,
        mailbox: folder,
        subject: m.subject,
        from: m.from,
        to: m.to,
        date: m.date,
        seen: Boolean(m.seen),
        flagged: Boolean(m.flagged),
        needsReply: Boolean(m.needsReply),
        hasAttachment: Boolean(m.hasAttachment),
      }));
  }
  return withImapAccount(account, async (client) => {
    // 対象フォルダ: sent は送信済みフォルダ、それ以外は受信トレイ
    let mailbox = 'INBOX';
    if (kind === 'sent') {
      const list = await client.list();
      const sent =
        list.find((b) => b.specialUse === '\\Sent') || list.find((b) => /sent/i.test(b.path));
      if (!sent) return [];
      mailbox = sent.path;
    }
    const lock = await client.getMailboxLock(mailbox);
    try {
      if (kind === 'sent') {
        const total = client.mailbox.exists;
        if (!total) return [];
        const start = Math.max(1, total - 50 + 1);
        const rows = await fetchListMessages(client, account.id, mailbox, `${start}:${total}`);
        return rows.map((m) => ({ ...m, mailbox }));
      }
      let uids = [];
      if (kind === 'needsReply') {
        // 印(NeedsReply)の検索に対応していないサーバーでは、最新 200 件の印を 1 通ずつ見る(重い)。
        // 以前は「要返信のメールが 1 通も無い」ときも対応していないと見なして毎回これを行い、
        // 「要返信」を開くたびに十数秒かかっていた。検索が正しく働くかは、最初の 1 回だけ両方の結果を見比べて覚える
        let searched = null;
        try {
          searched = (await client.search({ keyword: 'NeedsReply' }, { uid: true })) || [];
        } catch {
          searched = null; // 検索そのものに対応していない
        }
        const st = keywordSearchState.get(account.id);
        if (searched && st !== 'broken' && (searched.length || st === 'ok')) {
          uids = searched;
        } else {
          const scanned = [];
          const total = client.mailbox.exists;
          if (total) {
            const start = Math.max(1, total - 200 + 1);
            for await (const m of client.fetch(`${start}:${total}`, { uid: true, flags: true })) {
              if (m.flags.has('NeedsReply') || m.flags.has('$NeedsReply')) scanned.push(m.uid);
            }
          }
          // (検索で 0 件・見ても 0 件なら、検索は正しく働いている。見て初めて見つかったなら、検索は当てにならない)
          if (searched && !st) keywordSearchState.set(account.id, scanned.length ? 'broken' : 'ok');
          uids = scanned;
        }
      } else if (kind === 'flagged') {
        uids = (await client.search({ flagged: true }, { uid: true })) || [];
      } else if (kind === 'unread') {
        uids = (await client.search({ seen: false }, { uid: true })) || [];
      }
      uids = uids.slice(-100);
      if (!uids.length) return [];
      const rows = await fetchListMessages(client, account.id, mailbox, uids.join(','), true);
      const gone = await sweepSpam(client, account, rows);
      return rows.filter((m) => !gone.has(m.uid)).map((m) => ({ ...m, mailbox }));
    } finally {
      lock.release();
    }
  });
}

async function smartList(kind) {
  const config = loadConfig();
  const targets = config.accounts.filter((a) => a.pass);
  const results = await Promise.all(
    targets.map(async (a) => {
      try {
        const messages = await smartMessagesFor(a, kind);
        return messages.map((m) => ({
          ...m,
          account: {
            id: a.id,
            name: a.name || a.email || a.user,
            type: a.type || 'imap',
            avatarColor: a.avatarColor || '',
            avatarText: a.avatarText || '',
          },
        }));
      } catch {
        return [];
      }
    })
  );
  return results.flat().sort((a, b) => new Date(b.date) - new Date(a.date));
}

app.get('/api/smart/:kind', async (req, res, next) => {
  const kind = req.params.kind;
  if (!SMART_KINDS.includes(kind)) {
    return res.status(404).json({ error: '不明なビューです' });
  }
  try {
    const all = await smartList(kind);
    res.json({ total: all.length, page: 1, pageSize: all.length || 1, messages: all });
  } catch (err) {
    next(err);
  }
});

// 旧エンドポイント互換(要返信ビュー)
app.get('/api/needs-reply', async (req, res, next) => {
  try {
    const all = await smartList('needsReply');
    res.json({ total: all.length, page: 1, pageSize: all.length || 1, messages: all });
  } catch (err) {
    next(err);
  }
});

// ---- 全アカウント横断の検索 ----
// すべてのアカウントの受信トレイと送信済みを一度に検索する。
// アカウントごとに並列で問い合わせ、失敗したアカウントは飛ばして続ける

async function searchAccountAll(account, q, listFilter) {
  const summary = accountSummary(account);
  if (isPop3(account)) {
    // POP3 は取り込み済みのメールから探す(全フォルダ)
    const index = loadPop3Index(account.id);
    const out = [];
    for (const folder of ['INBOX', 'Sent', 'Junk', 'Trash']) {
      for (const m of await filterPop3Entries(account, index, q, listFilter, folder)) {
        out.push({
          uid: m.uid,
          subject: m.subject,
          from: m.from,
          to: m.to,
          date: m.date,
          seen: Boolean(m.seen),
          flagged: Boolean(m.flagged),
          needsReply: Boolean(m.needsReply),
          hasAttachment: Boolean(m.hasAttachment),
          mailbox: folder,
          account: summary,
        });
      }
    }
    return out;
  }
  return withImapAccount(account, async (client) => {
    const out = [];
    const boxes = ['INBOX'];
    const list = await client.list();
    const sent =
      list.find((b) => b.specialUse === '\\Sent') || list.find((b) => /sent/i.test(b.path));
    if (sent) boxes.push(sent.path);
    for (const box of boxes) {
      const lock = await client.getMailboxLock(box);
      try {
        let found = await searchImapUids(client, q, listFilter);
        if (q) {
          const attUids = await searchAttachmentUids(client, q);
          found = [...new Set([...found, ...attUids])];
        }
        const uids = found.slice(-100); // アカウント×フォルダごとに新しい100件まで
        if (uids.length) {
          const rows = await fetchListMessages(client, account.id, box, uids.join(','), true);
          out.push(...rows.map((m) => ({ ...m, mailbox: box, account: summary })));
        }
      } finally {
        lock.release();
      }
    }
    return out;
  });
}

app.get('/api/search-all', async (req, res, next) => {
  const q = String(req.query.q || '').trim();
  const listFilter = parseListFilter(req.query);
  try {
    if (!q && !listFilter) return res.json({ total: 0, page: 1, pageSize: 300, messages: [] });
    const config = loadConfig();
    const targets = config.accounts.filter((a) => a.pass);
    const results = await Promise.all(
      targets.map((a) =>
        searchAccountAll(a, q, listFilter).catch((err) => {
          console.log(`横断検索に失敗 (${a.email || a.user}): ${err.message}`);
          return [];
        })
      )
    );
    const messages = results
      .flat()
      .sort((a, b) => new Date(b.date) - new Date(a.date))
      .slice(0, 300);
    res.json({ total: messages.length, page: 1, pageSize: 300, messages });
  } catch (err) {
    next(err);
  }
});

// ---- 未読件数 ----

app.get('/api/unread-counts', async (req, res) => {
  const config = loadConfig();
  const out = {};
  const pending = [];
  await Promise.all(
    config.accounts
      .filter((a) => a.pass)
      .map(async (a) => {
        try {
          if (isPop3(a)) {
            out[a.id] = Object.values(loadPop3Index(a.id)).filter(
              (m) => !m.seen && pop3Folder(m) === 'INBOX'
            ).length;
          } else {
            if (pendingSeen.has(a.id)) await pendingSeen.get(a.id); // 既読の印を付け終えてから数える
            const hit = unreadCache.get(a.id);
            if (hit && Date.now() - hit.at < UNREAD_TTL_MS) {
              out[a.id] = hit.value;
              return;
            }
            // 数えるのに時間がかかる(メールサーバーの応答が遅い・スリープ明けで接続を張り直している)ときは、
            // UNREAD_WAIT_MS で切り上げて、前に数えた数(無ければ「不明」)を返す。数え終えたら覚えておき、
            // 画面は少しして聞き直す(pending)。以前は数え終わるまで 16〜23 秒待たせていた
            const settle = (counting) =>
              Promise.race([
                counting.then((n) => ({ n })),
                new Promise((resolve) => setTimeout(() => resolve(null), UNREAD_WAIT_MS)),
              ]).then((r) => {
                if (r) out[a.id] = r.n;
                else {
                  out[a.id] = unreadLast.has(a.id) ? unreadLast.get(a.id) : null;
                  pending.push(a.id);
                }
              });
            if (unreadInflight.has(a.id)) {
              await settle(unreadInflight.get(a.id));
              return;
            }
            // (数えるのは同期用の接続で行う。メールを開く・一覧を出す接続を、数えているあいだ塞がないように。
            //  同期用の接続は 1 分ごとの同期で少し使うだけなので、ほとんど空いている)
            const counting = withImapAccount(a, async (client) => {
              // 選択中のメールボックスへの STATUS は古い未読数が返ることがある
              // (使い回し接続+Gmail で顕著)。一覧の「未読のみ」と同じ SEARCH で
              // 数えて、バッジと一覧が必ず一致するようにする
              const lock = await client.getMailboxLock('INBOX');
              try {
                const unseen = await client.search({ seen: false }, { uid: true });
                if (!unseen?.length) return 0;
                // 別のPCで削除・既読にされたメールが、使い回し中の接続には
                // 「まだ未読で存在する」ように見えることがある(幽霊)。
                // 一覧と同じ FETCH で実在と今のフラグを確かめてから数える
                const real = [];
                for await (const m of client.fetch(
                  unseen.join(','),
                  { uid: true, flags: true },
                  { uid: true }
                )) {
                  if (!m.flags?.has('\\Seen')) real.push(m.uid);
                }
                // 迷惑メールの設定に当てはまる新着は、ここで移して数に入れない(「新着メール」の通知も出さない)。
                // 差出人と件名が要るので、新しい 200 通だけを見る(見出しは控えがあるので、実際に取るのは新着分だけ)
                if (!real.length || !spamMatcher()) return real.length;
                const recent = real.sort((x, y) => x - y).slice(-200);
                const rows = await fetchListMessages(client, a.id, 'INBOX', recent.join(','), true);
                return real.length - (await sweepSpam(client, a, rows)).size;
              } finally {
                lock.release();
              }
            }, 'sync');
            unreadInflight.set(a.id, counting);
            const startedAt = Date.now();
            counting
              .then((n) => {
                unreadLast.set(a.id, n);
                // (数えているあいだにこの PC で操作があれば、その数は覚えない)
                if (unreadDirtySince(a.id) < startedAt) unreadCache.set(a.id, { at: Date.now(), value: n });
              })
              .catch(() => {})
              .finally(() => {
                if (unreadInflight.get(a.id) === counting) unreadInflight.delete(a.id);
              });
            await settle(counting);
          }
        } catch {
          out[a.id] = null;
        }
      })
  );
  // detail=1: 数え終わっていないアカウント(pending)も返す。画面は少しして聞き直す
  if (req.query.detail === '1') return res.json({ counts: out, pending });
  res.json(out);
});

// エラーハンドラ
app.use((err, req, res, next) => {
  // IMAP のエラーは「Command failed」だけでは原因が分からないので、
  // サーバーの応答文(認証失敗など)と対処を添えて返す
  let message = err.message;
  if (err.authenticationFailed || err.responseText || err.serverResponseCode) {
    let account = null;
    try {
      account = req.query?.account ? getAccount(req.query.account) : null;
    } catch {}
    message = describeConnError(err, account);
  }
  console.error(message);
  res.status(err.status || 500).json({ error: message, code: err.code });
});

// 既定のブラウザでURLを開く(NO_BROWSER=1 で抑止)
const { openBrowser } = require('./lib/open-browser');

// 予期しないエラーの扱い: 非同期の取りこぼしは記録して動作を続け、
// 本当に続行できないエラーは記録してから終了する
// (起動用スクリプト(scripts/start.js)経由なら自動で立ち上げ直される)
process.on('unhandledRejection', (err) => {
  console.error('処理されなかったエラー(動作は継続します):', err?.stack || err);
});
process.on('uncaughtException', (err) => {
  console.error(`致命的なエラーのため終了します(ポート ${PORT}):`, err?.stack || err);
  process.exit(1);
});

const HOST = process.env.HOST || '127.0.0.1';

// certs/key.pem と certs/cert.pem があれば HTTPS で起動(mkcert等で作成)
function createServer() {
  const keyPath = path.join(__dirname, 'certs', 'key.pem');
  const certPath = path.join(__dirname, 'certs', 'cert.pem');
  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    console.log('HTTPS証明書を検出: https で起動します');
    return {
      server: require('https').createServer(
        { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
        app
      ),
      proto: 'https',
    };
  }
  return { server: require('http').createServer(app), proto: 'http' };
}

const { server, proto } = createServer();
server.listen(PORT, HOST, () => {
  const url = `${proto}://localhost:${PORT}`;
  console.log(`シンプル同期メール: ${url} で起動しました(このウィンドウを閉じると終了します)`);
  if (HOST !== '127.0.0.1') {
    const ips = Object.values(os.networkInterfaces())
      .flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal)
      .map((i) => i.address);
    for (const ip of ips) {
      console.log(`  iPad など他の端末からは: ${proto}://${ip}:${PORT} (このPCと同じWi-Fiに接続)`);
    }
    if (!process.env.LAN_PIN) {
      console.log('  ⚠️ LAN_PIN が未設定です。同じネットワークの誰でもアクセスできます');
    }
  }
  // 起動時に画面を開く。ただし、すでに画面が開いているなら開かない。
  // 更新や異常終了のあとの立ち上げ直しでは、開いていた画面がそのままつなぎ直すので、ここで開くと窓が増える
  // (新しい監視役は立ち上げ直しのとき NO_BROWSER を付けるが、動き続けている古い監視役は付けないので、
  //  本体の側でも確かめる。Windows は窓の一覧で、それ以外は「更新を取り込んだ直後か」で判断する)
  let openAtStart = true;
  if (!process.env.NO_BROWSER) {
    // 新しい監視役の下では、ここへ来るのは最初の起動だけ(立ち上げ直しには NO_BROWSER が付く)。
    // 前に開いた窓が残っていれば、それを前面に出して使う
    const byNewSupervisor = Boolean(process.env.MAILAPP_SUPERVISOR);
    const fw = require('./lib/find-window');
    const windows = fw.findAppWindows({ focus: byNewSupervisor });
    if (windows !== null) openAtStart = windows === 0;
    else if (!byNewSupervisor) openAtStart = !(Date.now() - (readUpdateStatus()?.appliedAt || 0) < 2 * 60 * 1000);
    if (!openAtStart) {
      console.log('画面はすでに開いているので、新しい窓は開きません');
      fw.windowLog('server-start', `開かない: ${windows === null ? '更新を取り込んだ直後の立ち上げ直し' : `すでに画面が ${windows} 個開いている`}`);
    }
    // (窓の数を数えた直後なので、開く側ではもう一度数えない。ほかの起動口が開いている最中かどうかは開く側で見る)
    if (openAtStart) openBrowser(url, { checked: windows === 0, who: 'server-start' });
    require('./lib/request-update').clearClickStamp(); // アイコンを押した控えを消す(次に押されたときは待たせない)
  } else if (process.env.MAILAPP_SUPERVISOR) {
    require('./lib/find-window').windowLog('server-start', '開かない: 立ち上げ直し、または画面を開かない起動(NO_BROWSER)');
  }


  // アプリとして入れた Chrome のショートカットを、裏で探して控えておく(アイコンを押したときに探して待たせないため)
  setTimeout(() => require('./lib/open-browser').warmPwaCache(), 15 * 1000).unref();
  setInterval(() => require('./lib/open-browser').warmPwaCache(), 12 * 60 * 60 * 1000).unref();
  // PDF を開けるアプリの一覧も、裏で調べておく(設定画面や添付の「アプリを選んで開く」で待たせないため)
  setTimeout(() => require('./lib/open-apps').listOpenApps('pdf').catch(() => {}), 25 * 1000).unref();

  // 設定の自動同期: 起動3秒後に取り込み、以後は定期的に確認
  if (!process.env.SYNC_DISABLED) {
    bootstrapSyncStamps();
    setTimeout(() => {
      syncPull().catch((e) =>
        console.log(
          `設定同期: サーバーに到達できないため、このPCに保存済みの設定で動作します (${e.message})`
        )
      );
    }, 3000);
    // 既読・★・↩(POP3分)は他のPCの操作を取り込まないと反映されないため、
    // 取り込みは1分間隔で行う(SYNC_INTERVAL_MS 指定時はそちらを優先)
    const pullInterval = Number(process.env.SYNC_INTERVAL_MS) || 60 * 1000;
    setInterval(() => syncPull().catch(() => {}), pullInterval);
  }
});

// すでに起動済みの場合(アイコンの二度押しなど)は、エラーで止まらずに
// 画面を開くだけにして静かに終わる
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    // (ここへ来るのは、起動口が二つ同時に走ったときなど。以前はここで確かめずに窓を開いていたため、
    //  先に起動した側が開いた窓と合わせて二つになっていた。いまは開く側で、開いている窓・開いている最中を確かめる)
    console.log(`すでに起動しています → http://localhost:${PORT} を開きます`);
    openBrowser(`http://localhost:${PORT}`, { who: 'port-in-use' });
    setTimeout(() => process.exit(0), 500); // ブラウザの起動を投げ切ってから終了
    return;
  }
  throw err;
});
