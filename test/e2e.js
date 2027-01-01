// E2E テスト
//
// ローカルにモック IMAP サーバー(hoodiecrow)とモック SMTP サーバーを立て、
// アプリ本体を起動し、Playwright(Chromium)で実際の UI を操作して検証する。
//
//   node test/e2e.js
//
// 検証内容:
//   1. Thunderbird プロファイルの自動検出 → アカウント+アドレス帳のインポート
//   2. パスワード入力 → IMAP 接続 → 受信トレイの表示
//   3. メッセージを開く → 本文表示 & 既読フラグがサーバーに同期される
//   4. 返信・新規作成 → SMTP 送信 & アドレス帳からの補完
//   5. アドレス帳タブ: 一覧・検索・追加・削除
//   6. 未読に戻す / メッセージ削除

const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const hoodiecrow = require('hoodiecrow-imap');
const { SMTPServer } = require('smtp-server');
const { ImapFlow } = require('imapflow');
const initSqlJs = require('sql.js');
const { chromium } = require('playwright-core');

const net = require('net');

const APP_PORT = 3999;
// アカウントの受信トレイを開く(フォルダの並びも広げる)。
// 画面でアカウント名を押すのと同じ処理だが、押すたびに「開く/畳む」が入れ替わらないよう、処理を直接呼ぶ
// (アカウント名を押したときの開閉そのものは、専用の場面で確かめる)
const openAccount = (pg, name) =>
  pg.evaluate(async (n) => {
    const acc = state.accounts.find((a) => `${a.name || ''} ${a.email || ''}`.includes(n));
    await selectAccount(acc.id);
  }, name);
const IMAP_PORT = 3143;
const SMTP_PORT = 3025;
const CLAUDE_PORT = 3888;
const POP3_PORT = 3110;
const POP_USER = 'popuser@example.com';
const POP_PASS = 'poppass';
const OAUTH_USER = 'oauthuser@example.com'; // 「Google でログイン」で使うアカウント(モックの XOAUTH2)
const OAUTH_TOKEN = 'tok-1';
const OAUTH_PORT = 3147;
// 本体の Google の入口をモックに向ける(すべての本体インスタンスに効く)
process.env.GOOGLE_OAUTH_AUTH_URL = `http://127.0.0.1:${OAUTH_PORT}/auth`;
process.env.GOOGLE_OAUTH_TOKEN_URL = `http://127.0.0.1:${OAUTH_PORT}/token`;
process.env.GOOGLE_OAUTH_TOKENINFO_URL = `http://127.0.0.1:${OAUTH_PORT}/tokeninfo`;
process.env.GOOGLE_OAUTH_CERTS_URL = `http://127.0.0.1:${OAUTH_PORT}/certs`;
process.env.GITHUB_API_URL = `http://127.0.0.1:${OAUTH_PORT}/gh`; // 更新用トークンの確認先(モック)
// 「Microsoft でログイン」(Hotmail / Outlook.com)の入口もモックに向ける。組み込みのクライアント ID も差し替える
process.env.MS_OAUTH_AUTH_URL = `http://127.0.0.1:${OAUTH_PORT}/ms/authorize`;
process.env.MS_OAUTH_TOKEN_URL = `http://127.0.0.1:${OAUTH_PORT}/ms/token`;
process.env.MS_OAUTH_CERTS_URL = `http://127.0.0.1:${OAUTH_PORT}/ms/keys`;
process.env.MS_OAUTH_CLIENT_ID = '11111111-2222-3333-4444-555555555555';
const MS_USER = 'msuser@hotmail-example.com';
const MS_TOKEN = 'ms-tok-1';
const MS_TID = '9188040d-6c67-4c5b-b112-36a304b66dad'; // Microsoft の個人アカウントのテナント
const msMock = { email: MS_USER, codes: new Map(), issued: new Set(), n: 0, lastAuth: null, lastTokenReq: null, refreshUsed: [], revoked: false, expiresIn: 1 };
msMock.key = require('crypto').generateKeyPairSync('rsa', { modulusLength: 2048 });
function signMsIdToken(email, aud = process.env.MS_OAUTH_CLIENT_ID) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const iat = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'RS256', kid: 'ms-key-1', typ: 'JWT' });
  const body = b64({ iss: `https://login.microsoftonline.com/${MS_TID}/v2.0`, tid: MS_TID, aud, preferred_username: email, email, iat, exp: iat + 3600 });
  const sig = require('crypto').sign('RSA-SHA256', Buffer.from(`${head}.${body}`), msMock.key.privateKey).toString('base64url');
  return `${head}.${body}.${sig}`;
}
const OAUTH3 = 'oauth3@example.net'; // §94 用の Google アカウント(アクセストークンも別)
const OAUTH3_TOKEN = 'tok-3';
const accessTokenFor = (email) => (email === OAUTH3 ? OAUTH3_TOKEN : OAUTH_TOKEN);
const oauthMock = { email: OAUTH_USER, revoked: false, expiresIn: 1, codes: new Map(), refreshCount: 0, lastAuth: null, issued: new Set(), n: 0, rtEmail: new Map(), tokeninfoFail: false };
// 本物の Google と同じく、署名つきの ID トークン(JWT)を出す。発行先(aud)と発行時刻は場面ごとに変えられる
oauthMock.key = require('crypto').generateKeyPairSync('rsa', { modulusLength: 2048 });
oauthMock.idTokenAud = 'test-client';
oauthMock.idTokenAgeMs = 0;
function signIdToken(email) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const iat = Math.floor((Date.now() - oauthMock.idTokenAgeMs) / 1000);
  const head = b64({ alg: 'RS256', kid: 'test-key-1', typ: 'JWT' });
  const body = b64({ iss: 'https://accounts.google.com', aud: oauthMock.idTokenAud, email, email_verified: true, iat, exp: iat + 3600 });
  const sig = require('crypto').sign('RSA-SHA256', Buffer.from(`${head}.${body}`), oauthMock.key.privateKey).toString('base64url');
  return `${head}.${body}.${sig}`;
}
function startOauthMock() {
  const crypto = require('crypto');
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (o, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(o));
    };
    if (u.pathname === '/auth') {
      // Google の許可画面の代わり: すぐに許可したことにしてアプリへ戻す
      oauthMock.lastAuth = Object.fromEntries(u.searchParams);
      const code = `code-${Date.now()}-${Math.random()}`;
      oauthMock.codes.set(code, { challenge: u.searchParams.get('code_challenge') });
      res.writeHead(302, { Location: `${u.searchParams.get('redirect_uri')}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(u.searchParams.get('state'))}` });
      res.end();
      return;
    }
    if (u.pathname === '/ms/authorize') {
      // Microsoft の許可画面の代わり: すぐに許可したことにしてアプリへ戻す(拒否も試せる)
      msMock.lastAuth = Object.fromEntries(u.searchParams);
      const back = new URL(u.searchParams.get('redirect_uri'));
      if (msMock.deny) {
        back.search = new URLSearchParams({ error: 'access_denied', error_description: 'AADSTS65004: User declined to consent.', state: u.searchParams.get('state') }).toString();
      } else {
        const code = `mscode-${Date.now()}-${Math.random()}`;
        msMock.codes.set(code, { challenge: u.searchParams.get('code_challenge'), redirect: u.searchParams.get('redirect_uri') });
        back.search = new URLSearchParams({ code, state: u.searchParams.get('state') }).toString();
      }
      res.writeHead(302, { Location: back.toString() });
      res.end();
      return;
    }
    if (u.pathname === '/ms/keys') {
      // Microsoft の公開鍵の置き場所の代わり(本物と同じく x5c などの余分な項目も付ける)
      return json({ keys: [{ ...msMock.key.publicKey.export({ format: 'jwk' }), kid: 'ms-key-1', use: 'sig', x5t: 'ms-key-1', issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0' }] });
    }
    if (u.pathname === '/ms/token' && req.method === 'POST') {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const p = new URLSearchParams(body);
        msMock.lastTokenReq = Object.fromEntries(p);
        // パブリック クライアント: シークレットは送らない。IMAP のスコープ付きで頼む
        if (p.get('client_id') !== process.env.MS_OAUTH_CLIENT_ID || p.has('client_secret')) return json({ error: 'invalid_client', error_description: 'AADSTS700016: Application not found.\r\nTrace ID: x' }, 400);
        if (!/IMAP\.AccessAsUser\.All/.test(p.get('scope') || '')) return json({ error: 'invalid_scope' }, 400);
        const issue = (email) => {
          const rt = `msrt-${++msMock.n}`; // 本物と同じく、使うたびに新しい更新トークンを返す
          msMock.issued.add(rt);
          return json({ token_type: 'Bearer', access_token: MS_TOKEN, refresh_token: rt, expires_in: msMock.expiresIn, id_token: signMsIdToken(email), scope: p.get('scope') });
        };
        if (p.get('grant_type') === 'authorization_code') {
          const c = msMock.codes.get(p.get('code'));
          if (!c || c.redirect !== p.get('redirect_uri')) return json({ error: 'invalid_grant' }, 400);
          const expect = crypto.createHash('sha256').update(p.get('code_verifier') || '').digest('base64url');
          if (expect !== c.challenge) return json({ error: 'invalid_grant', error_description: 'AADSTS501481: PKCE mismatch' }, 400);
          return issue(msMock.email);
        }
        if (p.get('grant_type') === 'refresh_token') {
          msMock.refreshUsed.push(p.get('refresh_token'));
          if (msMock.revoked || !msMock.issued.has(p.get('refresh_token'))) return json({ error: 'invalid_grant', error_description: 'AADSTS70000: The refresh token has expired.' }, 400);
          return issue(MS_USER);
        }
        json({ error: 'unsupported_grant_type' }, 400);
      });
      return;
    }
    if (u.pathname === '/gh/repos/hidetako/mail_app') {
      // GitHub の代わり: 読み取り用トークンが正しければ 200
      return req.headers.authorization === 'Bearer github_pat_good' ? json({ private: true }) : json({ message: 'Bad credentials' }, 401);
    }
    if (u.pathname === '/certs') {
      // Google の署名の公開鍵の置き場所の代わり
      return json({ keys: [{ ...oauthMock.key.publicKey.export({ format: 'jwk' }), kid: 'test-key-1', alg: 'RS256', use: 'sig' }] });
    }
    if (u.pathname === '/tokeninfo') {
      // Google のトークン照合の代わり: 発行先(aud)とアカウントを返す
      const t = u.searchParams.get('access_token');
      const email = t === OAUTH3_TOKEN ? OAUTH3 : t === OAUTH_TOKEN ? OAUTH_USER : '';
      if (!email || oauthMock.revoked || oauthMock.tokeninfoFail) return json({ error: 'invalid_token' }, 400);
      return json({ aud: 'test-client', azp: 'test-client', email, email_verified: 'true', expires_in: '3500' });
    }
    if (u.pathname === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const p = new URLSearchParams(body);
        if (p.get('client_id') !== 'test-client' || p.get('client_secret') !== 'test-secret') return json({ error: 'invalid_client' }, 401);
        if (p.get('grant_type') === 'authorization_code') {
          const c = oauthMock.codes.get(p.get('code'));
          if (!c) return json({ error: 'invalid_grant' }, 400);
          const expect = crypto.createHash('sha256').update(p.get('code_verifier') || '').digest('base64url');
          if (expect !== c.challenge) return json({ error: 'invalid_grant', error_description: 'PKCE mismatch' }, 400);
          const idToken = signIdToken(oauthMock.email);
          // 本物の Google と同じく、ログインのたびに別の更新トークンを発行する(PC ごとに違う)
          const rt = `rt-${++oauthMock.n}`;
          oauthMock.issued.add(rt);
          oauthMock.rtEmail.set(rt, oauthMock.email);
          return json({ access_token: accessTokenFor(oauthMock.email), refresh_token: rt, expires_in: oauthMock.expiresIn, id_token: idToken, token_type: 'Bearer' }); // 期限を短くして毎回の更新(refresh)を通す
        }
        if (p.get('grant_type') === 'refresh_token') {
          oauthMock.refreshCount++;
          if (oauthMock.revoked || !oauthMock.issued.has(p.get('refresh_token'))) return json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
          return json({ access_token: accessTokenFor(oauthMock.rtEmail.get(p.get('refresh_token'))), expires_in: oauthMock.expiresIn, token_type: 'Bearer', id_token: signIdToken(oauthMock.rtEmail.get(p.get('refresh_token'))) });
        }
        json({ error: 'unsupported_grant_type' }, 400);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(OAUTH_PORT, '127.0.0.1', () => resolve(server)));
}
const AI_DRAFT =
  'いつもお世話になっております。\n\nご連絡いただいた件、承知いたしました。詳細を確認のうえ、改めてご連絡いたします。\n\nよろしくお願いいたします。';
const claudeCtl = { draft: null, stop: null }; // AI の返事を差し替えて確かめる
const USER = 'testuser@example.com';
const PASS = 'testpass';
const ROOT = path.join(__dirname, '..');
const SHOT_DIR = process.env.SHOT_DIR || path.join(os.tmpdir(), 'mailapp-e2e');

let failures = 0;
let checks = 0;
function assert(cond, label) {
  checks++;
  if (cond) {
    console.log(`  ✅ ${label}`);
  } else {
    failures++;
    console.log(`  ❌ ${label}`);
  }
}

function chromiumExecutable() {
  const direct = '/opt/pw-browsers/chromium';
  if (fs.existsSync(direct)) return direct;
  return undefined; // playwright-core のデフォルト解決に任せる
}

// ---- 偽の Thunderbird プロファイルを作る ----

async function makeThunderbirdProfile(homeDir) {
  const profileDir = path.join(homeDir, '.thunderbird', 'abc123.default-release');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.thunderbird', 'profiles.ini'),
    [
      '[Profile0]',
      'Name=default-release',
      'IsRelative=1',
      'Path=abc123.default-release',
      'Default=1',
      '',
    ].join('\n')
  );
  fs.writeFileSync(
    path.join(profileDir, 'prefs.js'),
    [
      'user_pref("mail.accountmanager.accounts", "account1,account2");',
      '// IMAP アカウント',
      'user_pref("mail.account.account1.server", "server1");',
      'user_pref("mail.account.account1.identities", "id1");',
      'user_pref("mail.identity.id1.useremail", "testuser@example.com");',
      'user_pref("mail.identity.id1.fullName", "テスト 太郎");',
      'user_pref("mail.identity.id1.smtpServer", "smtp1");',
      'user_pref("mail.server.server1.type", "imap");',
      'user_pref("mail.server.server1.hostname", "127.0.0.1");',
      `user_pref("mail.server.server1.port", ${IMAP_PORT});`,
      'user_pref("mail.server.server1.socketType", 0);',
      'user_pref("mail.server.server1.userName", "testuser@example.com");',
      'user_pref("mail.smtpserver.smtp1.hostname", "127.0.0.1");',
      `user_pref("mail.smtpserver.smtp1.port", ${SMTP_PORT});`,
      'user_pref("mail.smtpserver.smtp1.try_ssl", 0);',
      'user_pref("mail.smtpserver.smtp1.username", "testuser@example.com");',
      '// POP3 アカウント(スキップされるべき)',
      'user_pref("mail.account.account2.server", "server2");',
      'user_pref("mail.server.server2.type", "pop3");',
      'user_pref("mail.server.server2.hostname", "pop.example.com");',
      '',
    ].join('\n')
  );

  // abook.sqlite (TB78 形式 + TB102 の vCard 形式を混在させる)
  const SQL = await initSqlJs({
    locateFile: (f) => path.join(ROOT, 'node_modules/sql.js/dist', f),
  });
  const db = new SQL.Database();
  db.run('CREATE TABLE properties (card TEXT, name TEXT, value TEXT)');
  const ins = 'INSERT INTO properties VALUES (?, ?, ?)';
  db.run(ins, ['c1', 'DisplayName', '佐藤 花子']);
  db.run(ins, ['c1', 'PrimaryEmail', 'hanako@example.jp']);
  db.run(ins, ['c2', 'FirstName', 'Bob']);
  db.run(ins, ['c2', 'LastName', 'Smith']);
  db.run(ins, ['c2', 'PrimaryEmail', 'bob@example.com']);
  db.run(ins, [
    'c3',
    '_vCard',
    'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:鈴木 一郎\r\nEMAIL;PREF=1:ichiro@example.jp\r\nEND:VCARD',
  ]);
  fs.writeFileSync(path.join(profileDir, 'abook.sqlite'), Buffer.from(db.export()));
  db.close();
  return profileDir;
}

// ---- モックサーバー ----

function startImap() {
  const server = hoodiecrow({
    plugins: ['ID', 'SASL-IR', 'ENABLE', 'IDLE', 'SPECIAL-USE', 'NAMESPACE', 'XOAUTH2'],
    storage: {
      INBOX: {
        messages: [
          {
            raw:
              'From: alice@example.com\r\nTo: testuser@example.com\r\n' +
              'Subject: Meeting notes\r\nDate: Mon, 13 Jul 2026 10:00:00 +0900\r\n\r\n' +
              'Here are the meeting notes.',
            flags: ['\\Seen'],
          },
          {
            // hoodiecrow はマルチバイトの生データを扱えないため、
            // 実メールでも一般的な base64 エンコード(ASCIIのみ)で格納する
            raw:
              'From: =?UTF-8?B?5L2Q6Jek?= <sato@example.jp>\r\nTo: testuser@example.com\r\n' +
              'Subject: =?UTF-8?B?44GU56K66KqN44GK6aGY44GE44GX44G+44GZ?=\r\n' +
              'Date: Tue, 14 Jul 2026 11:30:00 +0900\r\n' +
              'Content-Type: text/plain; charset=utf-8\r\n' +
              'Content-Transfer-Encoding: base64\r\n\r\n' +
              Buffer.from('お世話になります。添付の件、ご確認ください。', 'utf8').toString('base64'),
          },
          {
            raw:
              'From: newsletter@example.org\r\nTo: testuser@example.com\r\n' +
              'Subject: Weekly digest\r\nDate: Wed, 15 Jul 2026 09:00:00 +0900\r\n' +
              'Content-Type: text/html; charset=utf-8\r\n\r\n' +
              '<html><body><h1>Digest</h1><p>HTML mail body</p></body></html>',
          },
        ],
      },
      '': {
        separator: '/',
        folders: {
          Sent: { 'special-use': '\\Sent' },
          Trash: { 'special-use': '\\Trash' },
          Drafts: { 'special-use': '\\Drafts' },
        },
      },
    },
    users: {
      [USER]: { password: PASS },
      // 「Google でログイン」用: パスワードでは入れず、XOAUTH2(アクセストークン)でだけ入れる
      [OAUTH_USER]: { password: 'no-password-login-' + Math.random(), xoauth2: { accessToken: OAUTH_TOKEN } },
      // 「Microsoft でログイン」用(Hotmail と同じく、パスワードでは入れない)
      [MS_USER]: { password: 'no-password-login-' + Math.random(), xoauth2: { accessToken: MS_TOKEN } },
    },
  });
  return new Promise((resolve) =>
    server.listen(IMAP_PORT, '127.0.0.1', () => resolve(server))
  );
}

// 送信サーバーの模擬に持たせる制限(§109): limit = 1 回に受け付ける宛先の数(0 = 制限なし)、bad = 存在しないことにするアドレス
const smtpCtl = { limit: 0, bad: new Set() };
function startSmtp(received) {
  const server = new SMTPServer({
    secure: false,
    disabledCommands: ['STARTTLS'],
    allowInsecureAuth: true,
    authMethods: ['PLAIN', 'LOGIN', 'XOAUTH2'],
    onRcptTo(address, session, cb) {
      if (smtpCtl.bad.has(address.address)) {
        const e = new Error('5.1.1 User unknown');
        e.responseCode = 550;
        return cb(e);
      }
      if (smtpCtl.limit && session.envelope.rcptTo.length >= smtpCtl.limit) {
        const e = new Error('4.5.3 Too many recipients');
        e.responseCode = 452;
        return cb(e);
      }
      cb();
    },
    onAuth(auth, session, cb) {
      if (auth.method === 'XOAUTH2') {
        if (auth.username === OAUTH_USER && auth.accessToken === OAUTH_TOKEN) return cb(null, { user: auth.username });
        if (auth.username === MS_USER && auth.accessToken === MS_TOKEN) return cb(null, { user: auth.username });
        return cb(null, { data: { status: '401', schemes: 'bearer', scope: 'https://mail.google.com/' } });
      }
      if (
        (auth.username === USER && auth.password === PASS) ||
        (auth.username === POP_USER && (auth.password === POP_PASS || auth.password === pop3Auth.pass))
      ) {
        return cb(null, { user: auth.username });
      }
      cb(new Error('auth failed'));
    },
    onData(stream, session, cb) {
      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('end', () => {
        smtpCtl.data = (smtpCtl.data || 0) + 1;
        if (smtpCtl.reject) {
          const e = new Error(smtpCtl.reject.text);
          e.responseCode = smtpCtl.reject.code;
          return cb(e);
        }
        received.push({
          to: session.envelope.rcptTo.map((r) => r.address),
          raw: Buffer.concat(chunks).toString('utf8'),
        });
        cb();
      });
    },
  });
  return new Promise((resolve) =>
    server.listen(SMTP_PORT, '127.0.0.1', () => resolve(server))
  );
}

// 最小限の POP3 モックサーバー (GMOサーバー等のPOP3運用を模擬)
// サーバー側でパスワードが拒否される状況(変更・一時ロック)を再現するためのスイッチ
const pop3Auth = { reject: false, attempts: 0, retr: 0, top: 0 };

function startPop3(messages) {
  const server = net.createServer((socket) => {
    let user = '';
    const deleted = new Set();
    socket.write('+OK mock POP3 server ready\r\n');
    let buf = '';
    socket.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        handle(line);
      }
    });
    socket.on('error', () => {});
    function handle(line) {
      const [cmd, ...args] = line.split(' ');
      switch (cmd.toUpperCase()) {
        case 'USER':
          user = args[0];
          socket.write('+OK\r\n');
          break;
        case 'PASS': {
          pop3Auth.attempts++;
          const reply =
            !pop3Auth.reject && user === POP_USER && args[0] === (pop3Auth.pass || POP_PASS)
              ? '+OK\r\n'
              : '-ERR [AUTH] Authentication failed.\r\n';
          // 応答の遅いメールサーバーの再現(delayMs)
          if (pop3Auth.delayMs) setTimeout(() => socket.write(reply), pop3Auth.delayMs);
          else socket.write(reply);
          break;
        }
        case 'STAT':
          socket.write(`+OK ${messages.length - deleted.size} 1000\r\n`);
          break;
        case 'UIDL': {
          let out = '+OK\r\n';
          messages.forEach((m, idx) => {
            if (!deleted.has(idx + 1)) out += `${idx + 1} ${m.uid}\r\n`;
          });
          socket.write(out + '.\r\n');
          break;
        }
        case 'RETR': {
          const n = Number(args[0]);
          const m = messages[n - 1];
          if (!m || deleted.has(n)) return socket.write('-ERR no such message\r\n');
          pop3Auth.retr++;
          socket.write('+OK\r\n' + m.raw + '\r\n.\r\n');
          break;
        }
        case 'TOP': {
          const n = Number(args[0]);
          const m = messages[n - 1];
          if (!m || deleted.has(n)) return socket.write('-ERR no such message\r\n');
          pop3Auth.top++;
          const head = m.raw.split('\r\n\r\n')[0];
          socket.write('+OK\r\n' + head + '\r\n\r\n.\r\n');
          break;
        }
        case 'DELE':
          deleted.add(Number(args[0]));
          socket.write('+OK\r\n');
          break;
        case 'QUIT':
          [...deleted].sort((a, b) => b - a).forEach((n) => messages.splice(n - 1, 1));
          socket.write('+OK bye\r\n');
          socket.end();
          break;
        default:
          socket.write('-ERR unsupported\r\n');
      }
    }
  });
  return new Promise((resolve) => server.listen(POP3_PORT, '127.0.0.1', () => resolve(server)));
}

// Claude API (/v1/messages) のモック
function startClaudeMock(captured) {
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url.includes('/v1/messages')) {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      captured.push({ headers: req.headers, body });
      // 件名も頼まれたら、実物と同じく1行目に「件名:」を付けて返す
      const wantSubject = String(body.system || '').includes('件名: 〜');
      const subjectOnly = String(body.system || '').includes('件名だけを1行で');
      const text = subjectOnly
        ? '衛生委員会資料の件についてのお尋ね'
        : wantSubject
          ? `件名: AIが考えた件名\n\n${AI_DRAFT}`
          : claudeCtl.draft || AI_DRAFT;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          model: body.model,
          // (実物と同じく、考えた分の空のブロックが先に付く)
          content: [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'text', text }],
          stop_reason: claudeCtl.stop || 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 100, output_tokens: 50 },
        })
      );
    });
  });
  return new Promise((resolve) =>
    server.listen(CLAUDE_PORT, '127.0.0.1', () => resolve(server))
  );
}

let state81AccIdCache = null;
function state81AccId() {
  return state81AccIdCache;
}

function startApp(env) {
  const proc = spawn('node', [path.join(ROOT, 'server.js')], {
    // (本文の先読みと未読の数の覚えは、既定では切っておく。開いた直後に既読の印や数を確かめる場面が多く、
    //  裏の処理と競り合うと結果が揺れるため。これらの動きは専用の場面で、有効にして確かめる)
    env: { ...process.env, IMAP_PREFETCH: '0', IMAP_LIST_CACHE: '0', UNREAD_TTL_MS: '0', UNREAD_WAIT_MS: '60000', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (d) => process.stderr.write(`[app] ${d}`));
  return new Promise((resolve, reject) => {
    proc.stdout.on('data', (d) => {
      if (String(d).includes('起動しました')) resolve(proc);
    });
    proc.on('exit', (code) => reject(new Error(`app exited: ${code}`)));
    setTimeout(() => reject(new Error('app start timeout')), 10000);
  });
}

// IMAP に直接接続して状態を検証するヘルパー(=「別のPC」から見た状態)
async function imapCheck(fn) {
  const client = new ImapFlow({
    host: '127.0.0.1',
    port: IMAP_PORT,
    secure: false,
    auth: { user: USER, pass: PASS },
    logger: false,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => {});
  }
}

// ---- メイン ----

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mailapp-e2e-'));
  const homeDir = path.join(tmp, 'home');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(SHOT_DIR, { recursive: true });

  console.log('== 準備: モックサーバーと偽 Thunderbird プロファイル ==');
  await makeThunderbirdProfile(homeDir);
  const imapServer = await startImap();
  const smtpReceived = [];
  const smtpServer = await startSmtp(smtpReceived);
  const claudeRequests = [];
  const claudeMock = await startClaudeMock(claudeRequests);
  const pop3Messages = [
    {
      uid: 'gmo-uid-001',
      raw:
        'From: kanri@example-hosp.jp\r\nTo: popuser@example.com\r\n' +
        'Subject: Server maintenance notice\r\nDate: Wed, 15 Jul 2026 09:00:00 +0900\r\n\r\n' +
        'The server will be under maintenance this weekend.',
    },
    {
      uid: 'gmo-uid-002',
      raw:
        'From: torihiki@example.co.jp\r\nTo: popuser@example.com\r\n' +
        'Subject: Invoice for July\r\nDate: Thu, 16 Jul 2026 10:00:00 +0900\r\n\r\n' +
        'Please find the invoice attached.',
    },
  ];
  const pop3Server = await startPop3(pop3Messages);
  // 「PDF を開けるアプリ」の一覧(本来は Windows に聞く)の代わり: 渡されたファイルの場所を記録するだけの見本を 2 つ置く
  const fakeViewers = ['A', 'B'].map((k) => {
    const file = path.join(tmp, `viewer-${k}.sh`);
    fs.writeFileSync(file, `#!/bin/sh\necho "$1" >> "${path.join(tmp, `viewer-${k}.log`)}"\n`);
    fs.chmodSync(file, 0o755);
    return { name: `テスト閲覧ソフト${k}`, path: file, log: path.join(tmp, `viewer-${k}.log`) };
  });
  const appProc = await startApp({
    MAILAPP_FAKE_OPEN_APPS: JSON.stringify(fakeViewers.map(({ name, path: p }) => ({ name, path: p }))),
    PORT: String(APP_PORT),
    DATA_DIR: dataDir,
    HOME: homeDir,
    NO_BROWSER: '1',
    OUTBOX_INTERVAL_MS: '500',
    POP3_AUTH_BACKOFF_MS: '3000', // 認証失敗後の休止(本番15分)を短くして確かめる
    POP3_FRESH_MS: '2000', // 「少し前に新着を見に行ったばかり」と見なす時間(本番 60 秒)を短くして確かめる
    SLOW_REQUEST_MS: '700', // 「時間のかかった処理」として記録する長さ(本番 2 秒)
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${CLAUDE_PORT}`,
  });

  let appProcB = null;
  let appProcC = null;
  let appProcD = null;
  let appProcE = null;
  let appProcF = null;
  let appProcG = null;
  let appProcH = null;
  let appProcI = null;
  let appProcJ = null;
  let appProcK = null;
  const oauthServer = await startOauthMock();
  let imapServer2 = null;
  let imapServer3 = null;
  let appProcL = null;
  let appProcM = null;
  const browser = await chromium.launch({
    executablePath: chromiumExecutable(),
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  // 削除の「元に戻す」猶予はテストでは無効にする(各テストが即時削除を前提のため)。
  // 猶予つきの動きはセクション56で明示的に有効化して検証する
  await page.context().addInitScript(() => {
    window.undoDelayMs = 0;
    window.skipSubjectAi = true; // 件名が空の送信は従来の確認(自動でOK)にする。§73 で個別に有効化
  });
  page.on('dialog', (d) => d.accept()); // confirm() は常に OK
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const context = page.context();

  // 別ウィンドウ(作成・メッセージ表示)を開く操作を実行し、そのウィンドウを返す
  async function popupFor(action) {
    const [w] = await Promise.all([context.waitForEvent('page'), action()]);
    w.on('dialog', (d) => d.accept());
    w.on('pageerror', (e) => errors.push(e.message));
    return w;
  }
  // 作成ウィンドウを開いてダイアログ表示まで待つ
  async function composeWin(action) {
    const w = await popupFor(action);
    await w.waitForSelector('#compose-dialog[open]', { timeout: 15000 });
    return w;
  }
  // 送信・閉じるなどでウィンドウ自体が閉じるまで待つ
  async function closeWin(w, action) {
    await Promise.all([w.waitForEvent('close'), action()]);
  }

  try {
    console.log('== 1. 初回起動 → ようこそ画面 → かんたん設定の自動入力 ==');
    await page.goto(`http://localhost:${APP_PORT}/`);
    await page.waitForSelector('#welcome-dialog[open]', { timeout: 5000 });
    assert(true, '未設定時にようこそ画面が開く');
    // かんたん設定: メールアドレスからサーバー設定を自動入力
    await page.click('#welcome-easy');
    await page.waitForSelector('#settings-dialog[open]', { timeout: 5000 });
    await page.fill('#cfg-user', 'someone@gmail.com');
    await page.dispatchEvent('#cfg-user', 'change');
    const autoImap = await page.inputValue('#cfg-imap-host');
    const autoSmtp = await page.inputValue('#cfg-smtp-host');
    assert(
      autoImap === 'imap.gmail.com' && autoSmtp === 'smtp.gmail.com',
      `Gmailのサーバー設定が自動入力される (実際: ${autoImap} / ${autoSmtp})`
    );
    await page.fill('#cfg-user', 'someone@gmoserver.jp');
    await page.dispatchEvent('#cfg-user', 'change');
    const autoType = await page.$eval('#cfg-recv-type', (el) => el.value);
    const autoPop = await page.inputValue('#cfg-imap-host');
    assert(
      autoType === 'pop3' && autoPop === 'pop4.gmoserver.jp',
      `GMOサーバーはPOP3設定が自動入力される (実際: ${autoType} / ${autoPop})`
    );
    await page.click('#settings-dialog .cancel');
    // ここからはThunderbirdインポートの流れを検証
    await page.click('#import-btn');
    await page.waitForSelector('#import-dialog[open]', { timeout: 5000 });

    console.log('== 2. Thunderbird プロファイルの検出とインポート ==');
    await page.click('#detect-btn');
    await page.waitForSelector('#profiles-result .profile', { timeout: 10000 });
    const summary = await page.textContent('#profiles-result .profile .summary');
    assert(summary.includes(USER), `検出結果にアカウント (${USER}) が表示される`);
    assert(summary.includes('連絡先: 3 件'), `検出結果に連絡先 3 件が表示される (実際: ${summary.trim()})`);

    await page.click('#profiles-result .profile button.primary');
    await page.waitForSelector('#import-result.ok', { timeout: 10000 });
    const importText = await page.textContent('#import-result');
    assert(importText.includes('アカウント 1 件'), 'IMAP アカウント 1 件がインポートされる');
    assert(importText.includes('連絡先 3 件'), `連絡先 3 件(重複除去後)がインポートされる (実際: ${importText.trim()})`);
    assert(importText.includes('POP3'), 'POP3 アカウントのスキップが通知される');

    console.log('== 3. パスワード入力 → 接続 ==');
    await page.waitForSelector('#password-dialog[open]', { timeout: 5000 });
    assert(true, 'インポート後にパスワード入力ダイアログが開く');
    // 前後に空白を入れても自動で除去されて接続できること(コピペ対策)
    await page.fill('#password-input', `  ${PASS}  `);
    // 👁 ボタンで入力内容が見えるようになる
    await page.click('#password-dialog .pw-toggle');
    let pwType = await page.$eval('#password-input', (el) => el.type);
    assert(pwType === 'text', '👁 ボタンでパスワードが表示される');
    await page.click('#password-dialog .pw-toggle');
    pwType = await page.$eval('#password-input', (el) => el.type);
    assert(pwType === 'password', 'もう一度押すと非表示に戻る');
    await page.click('#password-form button.primary');
    await page.waitForSelector('#folder-pane .folder.active', { timeout: 10000 });
    const folders = await page.textContent('#folder-pane');
    assert(folders.includes('受信トレイ'), 'フォルダペインに受信トレイが表示される');
    assert(folders.includes('送信済み'), '送信済みフォルダが日本語名で表示される');
    assert(folders.includes('テスト 太郎'), 'アカウント表示名が prefs.js から取り込まれる');

    console.log('== 4. 受信トレイの一覧 ==');
    await page.waitForSelector('#list-items tr[data-uid]', { timeout: 10000 });
    const rows = await page.$$('#list-items tr[data-uid]');
    assert(rows.length === 3, `メッセージが 3 件表示される (実際: ${rows.length})`);
    const unread = await page.$$('#list-items tr.unread');
    assert(unread.length === 2, `未読が 2 件 (実際: ${unread.length})`);
    const listText = await page.textContent('#list-items');
    assert(listText.includes('ご確認お願いします'), '日本語件名(MIMEエンコード)がデコードされる');
    await page.screenshot({ path: path.join(SHOT_DIR, '1-inbox.png') });

    console.log('== 5. メッセージを開く → 既読がサーバーに同期 ==');
    await page.click('#list-items tr:has-text("ご確認お願いします")');
    await page.waitForSelector('#preview-pane .mail-header', { timeout: 10000 });
    const previewText = await page.textContent('#preview-pane');
    assert(previewText.includes('お世話になります'), '本文が表示される');
    const seenOnServer = await imapCheck(async (client) => {
      const lock = await client.getMailboxLock('INBOX');
      try {
        let count = 0;
        for await (const msg of client.fetch('1:*', { flags: true })) {
          if (msg.flags.has('\\Seen')) count++;
        }
        return count;
      } finally {
        lock.release();
      }
    });
    assert(seenOnServer === 2, `既読フラグが IMAP サーバーに反映される(=他のPCに同期) (実際: ${seenOnServer})`);
    await page.screenshot({ path: path.join(SHOT_DIR, '2-preview.png') });

    console.log('== 6. HTML メールの表示(確認してから表示) ==');
    await page.click('#list-items tr[data-uid] >> nth=0'); // 最新 = HTML メール
    await page.waitForSelector('#preview-pane .html-banner', { timeout: 10000 });
    assert(true, 'HTMLメールはまず確認バナーが表示される');
    await page.click('#preview-pane .show-html-btn');
    await page.waitForSelector('#preview-pane iframe', { timeout: 10000 });
    const frame = await (await page.$('#preview-pane iframe')).contentFrame();
    const h1 = await frame.textContent('h1');
    assert(h1 === 'Digest', '「HTMLで表示」で sandbox iframe に描画される');

    console.log('== 7. 返信(別ウィンドウ) → SMTP 送信 → 送信済みへ保存 ==');
    const cw7 = await composeWin(() => page.click('#reply-btn'));
    assert(true, '返信が別ウィンドウで開く');
    const replyTo = await cw7.evaluate(() => composeFieldValue('#compose-to'));
    const replySubject = await cw7.inputValue('#compose-subject');
    assert(replyTo === 'newsletter@example.org', `返信の宛先が自動入力される (実際: ${replyTo})`);
    assert(replySubject.startsWith('Re:'), `件名に Re: が付く (実際: ${replySubject})`);
    await cw7.fill('#compose-text', '返信本文です。\nよろしくお願いします。');
    await closeWin(cw7, () => cw7.click('#compose-form button.primary'));
    assert(true, '送信すると作成ウィンドウが自動で閉じる');
    await page.waitForTimeout(500);
    assert(smtpReceived.length === 1, 'SMTP サーバーがメールを受信する');
    assert(
      smtpReceived[0]?.to.includes('newsletter@example.org'),
      '宛先が正しい'
    );
    const { simpleParser } = require('mailparser');
    const sentParsed = await simpleParser(smtpReceived[0]?.raw || '');
    assert(
      (sentParsed.text || '').includes('返信本文です'),
      `本文(日本語)が送信される (実際: ${(sentParsed.text || '').slice(0, 30)})`
    );
    const sentCount = await imapCheck(async (client) => {
      const lock = await client.getMailboxLock('Sent');
      try {
        return client.mailbox.exists;
      } finally {
        lock.release();
      }
    });
    assert(sentCount === 1, `送信済みフォルダに保存される(=他のPCからも見える) (実際: ${sentCount})`);

    console.log('== 8. アドレス帳 ==');
    await page.click('.tab[data-view="abook"]');
    await page.waitForSelector('#abook-view:not([hidden])');
    let contactRows = await page.$$('#contact-items tr');
    assert(contactRows.length === 3, `インポートした連絡先 3 件が表示される (実際: ${contactRows.length})`);
    const contactsText = await page.textContent('#contact-items');
    assert(contactsText.includes('佐藤 花子'), 'DisplayName 形式の連絡先が表示される');
    assert(contactsText.includes('Bob Smith'), 'FirstName+LastName 形式の連絡先が表示される');
    assert(contactsText.includes('鈴木 一郎'), 'vCard 形式 (TB102+) の連絡先が表示される');

    await page.fill('#contact-search', '佐藤');
    contactRows = await page.$$('#contact-items tr');
    assert(contactRows.length === 1, '検索で絞り込める');
    await page.fill('#contact-search', '');

    await page.click('#new-contact-btn');
    await page.fill('#contact-name', '新規 追加');
    await page.fill('#contact-email', 'new@example.com');
    await page.click('#contact-form button.primary');
    await page.waitForFunction(
      () => document.querySelectorAll('#contact-items tr').length === 4,
      { timeout: 5000 }
    );
    assert(true, '連絡先を手動追加できる');
    await page.screenshot({ path: path.join(SHOT_DIR, '3-abook.png') });

    console.log('== 9. アドレス帳からメール作成(補完) ==');
    const cw9 = await composeWin(() =>
      page.click('#contact-items tr >> nth=0 >> button[title="メールを作成"]')
    );
    const composeTo = await cw9.evaluate(() => composeFieldValue('#compose-to'));
    assert(composeTo.includes('@'), `連絡先の ✉️ から宛先が入る (実際: ${composeTo})`);
    // 名前・アドレスの一部から補完
    await cw9.fill('#compose-to', '');
    await cw9.type('#compose-to', 'bob');
    await cw9.waitForSelector('#to-suggest .ac-item', { timeout: 5000 });
    const acText = await cw9.textContent('#to-suggest .ac-item');
    assert(acText.includes('Bob Smith'), `部分一致で候補が出る (実際: ${acText.trim()})`);
    await cw9.dispatchEvent('#to-suggest .ac-item', 'mousedown');
    const pickedTo = await cw9.evaluate(() => composeFieldValue('#compose-to'));
    assert(
      pickedTo.includes('bob@example.com'),
      `候補を選ぶと宛先に入る (実際: ${pickedTo})`
    );
    await closeWin(cw9, () => cw9.click('#compose-dialog .cancel'));
    // 閉じたときの自動下書きはこの後のテストに影響しないよう消しておく
    for (const d of await fetch(`http://localhost:${APP_PORT}/api/drafts`).then((r) => r.json())) {
      await fetch(`http://localhost:${APP_PORT}/api/drafts/${d.id}`, { method: 'DELETE' });
    }

    console.log('== 10. 未読に戻す / 削除 ==');
    await page.click('.tab[data-view="mail"]');
    await page.click('#list-items tr[data-uid] >> nth=1');
    await page.waitForSelector('#unread-btn');
    await page.click('#unread-btn');
    // API 完了後に行へ .unread が付くのを待つ
    await page.waitForSelector('#list-items tr.unread', { timeout: 10000 });
    const unreadOnServer = await imapCheck(async (client) => {
      const lock = await client.getMailboxLock('INBOX');
      try {
        let count = 0;
        for await (const msg of client.fetch('1:*', { flags: true })) {
          if (!msg.flags.has('\\Seen')) count++;
        }
        return count;
      } finally {
        lock.release();
      }
    });
    assert(unreadOnServer >= 1, '未読フラグがサーバーに反映される');

    await page.click('#list-items tr[data-uid] >> nth=2');
    await page.waitForSelector('#delete-btn');
    await page.click('#delete-btn');
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr[data-uid]').length === 2,
      { timeout: 10000 }
    );
    const totalOnServer = await imapCheck(async (client) => {
      const lock = await client.getMailboxLock('INBOX');
      try {
        return client.mailbox.exists;
      } finally {
        lock.release();
      }
    });
    assert(totalOnServer === 2, `削除がサーバーに反映される (実際: ${totalOnServer})`);

    console.log('== 11. AI返信アシスト (Claude API) ==');
    // AI設定: APIキーとパターン
    await page.click('#ai-settings-btn');
    await page.waitForSelector('#ai-dialog[open]');
    let patternRows = await page.$$('#ai-pattern-list .ai-pattern-row');
    assert(patternRows.length === 2, `初期の返信パターンが 2 件(院内用/外部用)表示される (実際: ${patternRows.length})`);
    const labels = await page.$$eval('#ai-pattern-list .p-label', (els) => els.map((e) => e.value));
    assert(
      labels.includes('院内用') && labels.includes('外部用'),
      `院内用・外部用パターンがある (実際: ${labels.join(', ')})`
    );
    await page.fill('#ai-key', 'test-api-key');
    // 既存パターンのラベル名とプロンプトを編集できる
    const externalRow = await page.$('#ai-pattern-list .ai-pattern-row:has(input[value="外部用"])');
    await (await externalRow.$('.p-label')).fill('取引先用');
    await (await externalRow.$('.p-instruction')).fill(
      '院外の取引先宛の返信です。「いつもお世話になっております。」で始め、末尾に「今後ともよろしくお願いいたします。」を入れてください。'
    );
    // 新しいパターンを追加できる
    await page.click('#ai-add-pattern');
    const newRow = await page.$('#ai-pattern-list .ai-pattern-row:last-child');
    await (await newRow.$('.p-label')).fill('英語で');
    await (await newRow.$('.p-instruction')).fill('英語のビジネスメールとして返信してください。');
    await page.click('#ai-form button.primary');
    await page.waitForFunction(() => !document.querySelector('#ai-dialog[open]'), { timeout: 5000 });
    assert(true, 'APIキー・ラベル名/プロンプトの編集・パターン追加を保存できる');

    // 返信 → パターン選択 → 生成
    await page.click('#list-items tr:has-text("ご確認お願いします")');
    await page.waitForSelector('#reply-btn');
    const cw11 = await composeWin(() => page.click('#reply-btn'));
    const chips = await cw11.$$('#ai-patterns .chip');
    assert(chips.length === 3, `パターンチップが 3 件表示される (実際: ${chips.length})`);
    // 作成画面から直接「パターンを編集」できる(名前と指示文。3 種類まで)
    await cw11.click('#ai-edit-patterns-btn');
    await cw11.waitForSelector('#ai-dialog[open]');
    const keyHidden11 = await cw11.$eval('#ai-key-section', (el) => el.hidden);
    const addDisabled11 = await cw11.$eval('#ai-add-pattern', (el) => el.disabled);
    const rows11 = await cw11.$$('#ai-pattern-list .ai-pattern-row');
    assert(keyHidden11 && rows11.length === 3 && addDisabled11, `作成画面からの編集は名前と指示文だけ、3 種類に達すると「追加」は押せない (行 ${rows11.length}, 追加不可 ${addDisabled11})`);
    const engRow = await cw11.$('#ai-pattern-list .ai-pattern-row:has(input[value="英語で"])');
    await (await engRow.$('.p-label')).fill('English');
    await (await engRow.$('.p-instruction')).fill('Reply in polite business English.');
    await cw11.click('#ai-form button.primary');
    await cw11.waitForFunction(() => !document.querySelector('#ai-dialog[open]'), { timeout: 5000 });
    await cw11.waitForFunction(() => [...document.querySelectorAll('#ai-patterns .chip')].some((c) => c.textContent === 'English'), null, { timeout: 5000 });
    const chipsAfter = await cw11.$$eval('#ai-patterns .chip', (els) => els.map((e) => e.textContent));
    assert(chipsAfter.includes('English') && !chipsAfter.includes('英語で') && chipsAfter.length === 3, `名前の変更が作成画面のボタンにすぐ反映される (実際: ${chipsAfter.join(', ')})`);
    // 行を消せば追加できる(3 種類の枠の入れ替え)
    await cw11.click('#ai-edit-patterns-btn');
    await cw11.waitForSelector('#ai-dialog[open]');
    await cw11.click('#ai-pattern-list .ai-pattern-row:last-child .p-delete');
    const addEnabled11 = await cw11.$eval('#ai-add-pattern', (el) => !el.disabled);
    assert(addEnabled11, '1 つ消すと「追加」がまた押せる');
    await cw11.click('#ai-dialog .cancel');
    // メインの窓にも届いている(他の窓への通知)
    await page.waitForFunction(() => (state.ai?.patterns || []).some((p) => p.label === 'English'), null, { timeout: 5000 }).catch(() => {});
    const mainLabels11 = await page.evaluate(() => (state.ai?.patterns || []).map((p) => p.label));
    assert(mainLabels11.includes('English'), `メインの窓の設定にもすぐ反映される (実際: ${mainLabels11.join(', ')})`);
    const chipLabels = await cw11.$$eval('#ai-patterns .chip', (els) => els.map((e) => e.textContent));
    assert(chipLabels.includes('取引先用'), `編集したラベル名がチップに反映される (実際: ${chipLabels.join(', ')})`);
    const genEnabled = await cw11.$eval('#ai-generate-btn', (b) => !b.disabled);
    assert(genEnabled, 'APIキー設定後は生成ボタンが有効');

    await cw11.click('#ai-patterns .chip:has-text("取引先用")');
    await cw11.fill('#ai-instructions', '来週の水曜に伺うと伝えてください');
    await cw11.click('#ai-generate-btn');
    await cw11.waitForFunction(
      () => document.querySelector('#compose-text').value.includes('お世話になっております'),
      { timeout: 10000 }
    );
    const bodyText = await cw11.inputValue('#compose-text');
    assert(bodyText.includes(AI_DRAFT.slice(0, 20)), '生成された下書きが本文に入る');
    assert(bodyText.includes('----- 元のメッセージ -----'), '元メッセージの引用が下書きの後に残る');

    assert(claudeRequests.length === 1, `Claude API が 1 回呼ばれる (実際: ${claudeRequests.length})`);
    const req1 = claudeRequests[0];
    assert(req1.headers['x-api-key'] === 'test-api-key', 'APIキーがリクエストに使われる');
    assert(req1.body.model === 'claude-opus-5-6', `モデルが claude-opus-5-6 (実際: ${req1.body.model})`);
    assert(
      req1.body.max_tokens >= 16000 && req1.body.output_config?.effort === 'medium' && !req1.body.thinking && req1.body.temperature === undefined &&
        req1.body.fallbacks === 'default' && String(req1.headers['anthropic-beta']).includes('server-side-fallback-2026-07-01') && !('betas' in req1.body),
      'このモデルに合った頼み方をする(考える分の余裕・使えない指定を送らない・断られたときの引き継ぎ)'
    );
    assert(
      String(req1.body.system).includes('今後ともよろしくお願いいたします'),
      '編集したプロンプトが system プロンプトに入る'
    );
    assert(
      String(req1.body.system).includes('来週の水曜'),
      '追加指示が system プロンプトに入る'
    );
    assert(
      String(req1.body.system).includes('敬語のルール') &&
        String(req1.body.system).includes('こちらで準備いたします') &&
        String(req1.body.system).includes('二重敬語'),
      '敬語の向き(自分の行動に尊敬語を使わない等)のルールが常に指示される'
    );
    const userMsg1 = req1.body.messages[0].content;
    assert(
      String(userMsg1).includes('お世話になります。添付の件'),
      '元メールの本文が文脈として渡される'
    );

    // パターンを切り替えて再生成
    await cw11.click('#ai-patterns .chip:has-text("院内用")');
    await cw11.fill('#ai-instructions', '');
    await cw11.click('#ai-generate-btn');
    // 生成完了(ボタンが元の表示に戻る)を待つ
    await cw11.waitForFunction(
      () => document.querySelector('#ai-generate-btn').textContent.includes('下書きを生成'),
      { timeout: 10000 }
    );
    assert(claudeRequests.length === 2, `再生成で Claude API が 2 回目も呼ばれる (実際: ${claudeRequests.length})`);
    assert(
      String(claudeRequests[1].body.system).includes('お疲れ様です') &&
        String(claudeRequests[1].body.system).includes('フランク'),
      '院内用パターンに切り替わった指示(フランクな文面)が使われる'
    );
    // 以前の硬い院内用の指示文が保存・同期されていても、新しいフランクな文に読み替える
    const oldInternal =
      '院内の同僚・他部署のスタッフ宛の返信です。過度にかしこまらず、簡潔で要点がすぐ伝わる文面にしてください。冒頭は「お疲れ様です。」で始めてください。';
    const aiUrl = `http://localhost:${APP_PORT}/api/ai/config`;
    const aiCfgNow = await fetch(aiUrl).then((r) => r.json());
    await fetch(aiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        patterns: aiCfgNow.patterns.map((p) =>
          p.id === 'internal' ? { ...p, instruction: oldInternal } : p
        ),
      }),
    });
    const migrated = (await fetch(aiUrl).then((r) => r.json())).patterns.find((p) => p.id === 'internal');
    assert(
      migrated.instruction.includes('フランク'),
      '以前の硬い院内用の指示文は自動で新しい文に読み替えられる'
    );
    await cw11.screenshot({ path: path.join(SHOT_DIR, '4-ai-compose.png') });
    await closeWin(cw11, () => cw11.click('#compose-dialog .cancel'));
    // AI生成で本文が変わっているため下書きが自動保存される → 後続テストのため消す
    for (const d of await fetch(`http://localhost:${APP_PORT}/api/drafts`).then((r) => r.json())) {
      await fetch(`http://localhost:${APP_PORT}/api/drafts/${d.id}`, { method: 'DELETE' });
    }

    console.log('== 12. アドレス帳の整理(編集・グループ・一括操作) ==');
    await page.click('.tab[data-view="abook"]');
    await page.waitForSelector('#abook-view:not([hidden])');
    // 行クリックで編集
    await page.click('#contact-items tr:has-text("新規 追加") td:nth-child(2)');
    await page.waitForSelector('#contact-dialog[open]');
    let title = await page.textContent('#contact-dialog-title');
    assert(title.includes('編集'), '行クリックで編集ダイアログが開く');
    const editName = await page.inputValue('#contact-name');
    assert(editName === '新規 追加', '既存の値がフォームに入る');
    await page.fill('#contact-name', '田中 太郎');
    await page.fill('#contact-tags', 'テスト, 院内');
    await page.click('#contact-form button.primary');
    await page.waitForSelector('#contact-items tr:has-text("田中 太郎")', { timeout: 5000 });
    const tanakaChips = await page.textContent('#contact-items tr:has-text("田中 太郎") .tags');
    assert(
      tanakaChips.includes('テスト') && tanakaChips.includes('院内'),
      `名前とグループを編集できる (実際: ${tanakaChips.trim()})`
    );

    // 重複メールアドレスの登録を防ぐ(ただし「上書き保存」で既存に反映できる)
    await page.click('#new-contact-btn');
    await page.fill('#contact-email', 'bob@example.com');
    await page.fill('#contact-memo', '上書きで足したメモ');
    await page.click('#contact-form button.primary');
    await page.waitForFunction(
      () => document.querySelector('#contact-error').textContent.length > 0,
      { timeout: 5000 }
    );
    const dupError = await page.textContent('#contact-error');
    assert(dupError.includes('既に登録'), `重複メールはエラーになる (実際: ${dupError})`);
    await page.click('#contact-overwrite');
    await page.waitForFunction(() => !document.querySelector('#contact-dialog[open]'), {
      timeout: 5000,
    });
    const bobAfter = await fetch(`http://localhost:${APP_PORT}/api/contacts`)
      .then((r) => r.json())
      .then((list) => list.find((c) => c.email === 'bob@example.com'));
    assert(
      bobAfter && bobAfter.name === 'Bob Smith' && bobAfter.memo === '上書きで足したメモ',
      `「上書き保存」で既存の連絡先に反映される(空欄の名前は元のまま) (実際: ${JSON.stringify([bobAfter?.name, bobAfter?.memo])})`
    );
    const bobCount = await fetch(`http://localhost:${APP_PORT}/api/contacts`)
      .then((r) => r.json())
      .then((list) => list.filter((c) => c.email === 'bob@example.com').length);
    assert(bobCount === 1, '上書き保存しても連絡先は増えない');

    // 一括選択 → グループに追加
    await page.check('#contact-items tr:has-text("佐藤 花子") input[type="checkbox"]');
    await page.check('#contact-items tr:has-text("鈴木 一郎") input[type="checkbox"]');
    const bulkbarVisible = await page.$eval('#abook-bulkbar', (el) => !el.hidden);
    assert(bulkbarVisible, '選択すると一括操作バーが表示される');
    const bulkCount = await page.textContent('#bulk-count');
    assert(bulkCount.includes('2'), `選択件数が表示される (実際: ${bulkCount})`);
    await page.fill('#bulk-tag', '院内');
    await page.click('#bulk-tag-add');
    // グループタブに切り替えて反映(院内=3件)を確認(編集済みの田中1件+一括追加2件)
    await page.click('#abook-tab-groups');
    await page.waitForFunction(
      () => {
        const box = [...document.querySelectorAll('#abook-side .box')].find((b) =>
          b.textContent.includes('院内')
        );
        return box && box.textContent.includes('3');
      },
      { timeout: 5000 }
    );
    const groupBox = await page.textContent('#abook-side .box:has-text("院内")');
    assert(groupBox.includes('3'), `サイドバーにグループと件数が出る (実際: ${groupBox.trim()})`);

    // グループで絞り込み
    await page.click('#abook-side .box:has-text("院内")');
    await page.waitForFunction(
      () => document.querySelectorAll('#contact-items tr[data-contact-id]').length === 3,
      { timeout: 5000 }
    );
    assert(true, 'グループをクリックすると絞り込まれる (3件)');

    // グループ全員にメール作成
    await page.hover('#abook-side .box:has-text("院内")');
    const cw12 = await composeWin(() =>
      page.click('#abook-side .box:has-text("院内") .group-mail')
    );
    const groupTo = await cw12.evaluate(() => composeFieldValue('#compose-to'));
    assert(
      groupTo.split(',').length === 3,
      `グループ全員が宛先に入る (実際: ${groupTo})`
    );
    await closeWin(cw12, () => cw12.click('#compose-dialog .cancel'));
    await page.click('.tab[data-view="abook"]');

    // グループから外す(個別タブで全連絡先から選ぶ)
    await page.click('#abook-tab-contacts');
    await page.waitForSelector('#abook-side .box:has-text("すべての連絡先")');
    await page.check('#contact-items tr:has-text("田中 太郎") input[type="checkbox"]');
    await page.fill('#bulk-tag', '院内');
    await page.click('#bulk-tag-remove');
    await page.click('#abook-tab-groups');
    await page.waitForFunction(
      () => {
        const box = [...document.querySelectorAll('#abook-side .box')].find((b) =>
          b.textContent.includes('院内')
        );
        return box && box.textContent.includes('2');
      },
      { timeout: 5000 }
    );
    assert(true, 'グループから外すと件数が減る (院内: 2件)');

    // 一括削除(個別タブ)
    await page.click('#abook-tab-contacts');
    await page.waitForSelector('#contact-items tr:has-text("Bob Smith")');
    await page.check('#contact-items tr:has-text("Bob Smith") input[type="checkbox"]');
    await page.click('#bulk-delete');
    await page.waitForFunction(
      () => document.querySelectorAll('#contact-items tr[data-contact-id]').length === 3,
      { timeout: 5000 }
    );
    assert(true, '一括削除できる (残り3件)');

    console.log('== 13. アカウントごとの署名 ==');
    await page.click('#settings-btn');
    await page.waitForSelector('#settings-dialog[open]');
    await page.click('#account-list .acc');
    await page.fill('#cfg-signature', '〇〇病院 放射線科\nテスト 太郎');
    await page.click('#settings-form button.primary');
    await page.waitForFunction(() => !document.querySelector('#settings-dialog[open]'), {
      timeout: 10000,
    });
    assert(true, '署名を保存できる');

    // 新規作成: 本文に署名が入る
    await page.click('.tab[data-view="mail"]');
    const cw13a = await composeWin(() => page.click('#compose-btn'));
    let composeBody = await cw13a.inputValue('#compose-text');
    assert(composeBody.includes('〇〇病院 放射線科'), '新規作成で署名が自動挿入される');
    await closeWin(cw13a, () => cw13a.click('#compose-dialog .cancel'));

    // 返信: 署名が引用の前に入る
    await page.click('#list-items tr:has-text("ご確認お願いします")');
    await page.waitForSelector('#reply-btn');
    const cw13b = await composeWin(() => page.click('#reply-btn'));
    composeBody = await cw13b.inputValue('#compose-text');
    const sigPos = composeBody.indexOf('〇〇病院');
    const quotePos = composeBody.indexOf('----- 元のメッセージ -----');
    assert(sigPos !== -1 && quotePos !== -1 && sigPos < quotePos, '返信では署名が引用の前に入る');

    // AI生成: 下書き → 署名 → 引用 の順になる
    await cw13b.click('#ai-generate-btn');
    await cw13b.waitForFunction(
      () => document.querySelector('#compose-text').value.includes('お世話になっております'),
      { timeout: 10000 }
    );
    composeBody = await cw13b.inputValue('#compose-text');
    const draftPos = composeBody.indexOf('ご連絡いただいた件');
    const sigPos2 = composeBody.indexOf('〇〇病院');
    const quotePos2 = composeBody.indexOf('----- 元のメッセージ -----');
    assert(
      draftPos !== -1 && draftPos < sigPos2 && sigPos2 < quotePos2,
      'AI生成でも 下書き→署名→引用 の順になる'
    );
    await cw13b.screenshot({ path: path.join(SHOT_DIR, '5-signature.png') });
    await closeWin(cw13b, () => cw13b.click('#compose-dialog .cancel'));
    for (const d of await fetch(`http://localhost:${APP_PORT}/api/drafts`).then((r) => r.json())) {
      await fetch(`http://localhost:${APP_PORT}/api/drafts/${d.id}`, { method: 'DELETE' });
    }

    console.log('== 14. 設定の自動同期(2台目のPCとの共有) ==');
    const httpJson = async (port, p, opts = {}) => {
      // テストから一覧を直接読むときは、「受信」ボタンと同じ扱いにする(メールサーバーへ新着を見に行き、結果を待つ)。
      // ふだんの一覧(取り込み済みをすぐ返し、新着は裏で確かめる)の動きは、opts.cached を付けて確かめる
      if ((!opts.method || opts.method === 'GET') && /^\/api\/(messages|unified)\?/.test(p) && !/[?&]refresh=/.test(p) && !opts.cached) p += '&refresh=1';
      const r = await fetch(`http://localhost:${port}${p}`, {
        headers: { 'Content-Type': 'application/json' },
        ...opts,
      });
      return r.json();
    };
    // PC-A: サーバーへ設定を保存
    const pushA = await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    assert(pushA.ok === true, 'PC-A が設定をサーバーへ保存できる');

    // PC-B: まっさらな2台目を起動し、同じアカウントだけ設定
    const dataDirB = path.join(tmp, 'dataB');
    const homeDirB = path.join(tmp, 'homeB');
    fs.mkdirSync(dataDirB, { recursive: true });
    fs.mkdirSync(homeDirB, { recursive: true });
    appProcB = await startApp({
      PORT: '3998',
      DATA_DIR: dataDirB,
      HOME: homeDirB,
      NO_BROWSER: '1',
      SYNC_DISABLED: '1', // タイマーではなく /api/sync/now で明示的に検証する
    });
    const accB = await httpJson(3998, '/api/accounts', {
      method: 'POST',
      body: JSON.stringify({
        name: 'テスト 太郎',
        email: USER,
        user: USER,
        pass: PASS,
        imap: { host: '127.0.0.1', port: IMAP_PORT, secure: false },
        smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
      }),
    });
    assert(accB.ok === true, 'PC-B にアカウントを設定できる');

    const pullB = await httpJson(3998, '/api/sync/now', { method: 'POST' });
    assert(pullB.pulled === true, 'PC-B がサーバーから設定を取り込む');

    const contactsB = await httpJson(3998, '/api/contacts');
    assert(
      contactsB.length === 3,
      `アドレス帳が PC-B に同期される (実際: ${contactsB.length} 件)`
    );
    assert(
      contactsB.some((c) => c.name === '田中 太郎' && (c.tags || []).includes('テスト')),
      'グループ情報も同期される'
    );
    const cfgB = await httpJson(3998, '/api/config');
    assert(
      (cfgB.accounts[0].signature || '').includes('〇〇病院'),
      '署名が PC-B に同期される'
    );
    const aiB = await httpJson(3998, '/api/ai/config');
    assert(
      aiB.patterns.some((p) => p.label === '取引先用') &&
        aiB.patterns.some((p) => p.label === 'English'),
      'AI返信パターンが PC-B に同期される'
    );

    // 逆方向: PC-B での追加が PC-A に届く
    await httpJson(3998, '/api/contacts', {
      method: 'POST',
      body: JSON.stringify({ name: '同期 花子', email: 'sync@example.com' }),
    });
    await httpJson(3998, '/api/sync/now', { method: 'POST' });
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    const contactsA = await httpJson(APP_PORT, '/api/contacts');
    assert(
      contactsA.some((c) => c.email === 'sync@example.com'),
      'PC-B で追加した連絡先が PC-A にも同期される'
    );

    // アカウント定義の同期: PC-A に2つ目のアカウントを追加(パスワードなし)
    await httpJson(APP_PORT, '/api/accounts', {
      method: 'POST',
      body: JSON.stringify({
        name: 'サブアカウント',
        email: 'sub@example.com',
        user: 'sub@example.com',
        imap: { host: '127.0.0.1', port: IMAP_PORT, secure: false },
        smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
      }),
    });
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    await httpJson(3998, '/api/sync/now', { method: 'POST' });
    const cfgB2 = await httpJson(3998, '/api/config');
    const subOnB = cfgB2.accounts.find((a) => a.email === 'sub@example.com');
    assert(
      Boolean(subOnB) && subOnB.hasPass === false,
      `アカウント定義が PC-B に同期される(パスワードは未設定のまま) (アカウント数: ${cfgB2.accounts.length})`
    );
    assert(
      subOnB && subOnB.imap.host === '127.0.0.1' && subOnB.imap.port === IMAP_PORT,
      'サーバー設定(IMAPホスト/ポート)も引き継がれる'
    );
    const mainOnB = cfgB2.accounts.find((a) => a.email === USER);
    assert(mainOnB.hasPass === true, '既存アカウントのパスワードは上書きされない');

    // 同期用フォルダはメール画面に表示されない
    await page.click('#refresh-btn');
    await page.waitForTimeout(500);
    const folderText = await page.textContent('#folder-pane');
    assert(!folderText.includes('SimpleSyncMail'), '同期用フォルダはフォルダ一覧に出ない');

    console.log('== 15. POP3 アカウント (GMOサーバー等) ==');
    await page.click('#settings-btn');
    await page.waitForSelector('#settings-dialog[open]');
    await page.click('#account-list .new-acc');
    await page.fill('#cfg-name', 'GMOテスト');
    await page.fill('#cfg-user', POP_USER);
    await page.fill('#cfg-pass', POP_PASS);
    await page.selectOption('#cfg-recv-type', 'pop3');
    const pop3HintShown = await page.$eval('#pop3-hint', (el) => !el.hidden);
    assert(pop3HintShown, 'POP3選択時に説明(GMOの設定例)が表示される');
    await page.selectOption('#cfg-imap-sec', 'plain');
    const autoPort = await page.inputValue('#cfg-imap-port');
    assert(autoPort === '110', `POP3+保護なしでポートが110に自動補完される (実際: ${autoPort})`);
    await page.fill('#cfg-imap-host', '127.0.0.1');
    await page.fill('#cfg-imap-port', String(POP3_PORT));
    await page.fill('#cfg-smtp-host', '127.0.0.1');
    await page.fill('#cfg-smtp-port', String(SMTP_PORT));
    await page.selectOption('#cfg-smtp-sec', 'plain');
    await page.click('#settings-form button.primary');
    await page.waitForFunction(() => !document.querySelector('#settings-dialog[open]'), {
      timeout: 10000,
    });
    assert(true, 'POP3アカウントの接続テストが通り保存できる');

    // 受信(POP3のメールが実際に描画されるまで待つ)
    await openAccount(page, 'GMOテスト');
    await page.waitForSelector('#list-items tr:has-text("Invoice for July")', { timeout: 15000 });
    const popFolders = await page.textContent('#folder-pane');
    assert(popFolders.includes('受信トレイ'), 'POP3アカウントの受信トレイが表示される');
    const popRows = await page.$$('#list-items tr[data-uid]');
    assert(popRows.length === 2, `POP3のメールが受信できる (実際: ${popRows.length} 件)`);

    // 開封 → 既読(ローカル管理)
    await page.click('#list-items tr:has-text("Invoice for July")');
    await page.waitForSelector('#preview-pane .mail-header', { timeout: 10000 });
    const popBody = await page.textContent('#preview-pane');
    assert(popBody.includes('Please find the invoice'), 'POP3メールの本文が表示される');
    const popUnread = await page.$$('#list-items tr.unread');
    assert(popUnread.length === 1, `開封したメールが既読になる (未読: ${popUnread.length})`);

    // 削除(サーバーからも消える)
    await page.click('#delete-btn');
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr[data-uid]').length === 1,
      { timeout: 10000 }
    );
    assert(pop3Messages.length === 1, `削除がPOP3サーバーにも反映される (サーバー残: ${pop3Messages.length})`);

    console.log('== 16. レイアウト・マーク・BCC・統合トレイ・アバター ==');
    // レイアウト切り替え(縦3列)と保存
    await page.click('#layout-btn');
    let layout = await page.evaluate(() => document.body.dataset.layout);
    assert(layout === 'threecol', '縦3列レイアウトに切り替わる');
    const savedLayout = await page.evaluate(
      () => JSON.parse(localStorage.getItem('mailapp-ui')).layout
    );
    assert(savedLayout === 'threecol', 'レイアウト設定が保存される');
    // フォルダペインの幅をドラッグで調整
    const rf = await page.$('#resizer-folder');
    const rfBox = await rf.boundingBox();
    await page.mouse.move(rfBox.x + 2, rfBox.y + 200);
    await page.mouse.down();
    await page.mouse.move(300, rfBox.y + 200);
    await page.mouse.up();
    const folderW = await page.evaluate(
      () => JSON.parse(localStorage.getItem('mailapp-ui')).folderW
    );
    assert(folderW >= 290 && folderW <= 310, `ペイン幅をドラッグで調整できる (実際: ${folderW}px)`);
    await page.click('#layout-btn'); // 上下分割に戻す

    // 重要(★)・要返信(↩)マーク → IMAPサーバーに同期
    await openAccount(page, 'テスト 太郎');
    await page.waitForSelector('#list-items tr[data-uid]', { timeout: 10000 });
    await page.click('#list-items tr:has-text("Weekly digest") .mark-star');
    await page.waitForSelector('#list-items tr:has-text("Weekly digest") .mark-star.on');
    await page.click('#list-items tr:has-text("ご確認お願いします") .mark-reply');
    await page.waitForSelector('#list-items tr:has-text("ご確認お願いします") .mark-reply.on');
    const serverFlags = await imapCheck(async (client) => {
      const lock = await client.getMailboxLock('INBOX');
      try {
        const out = { flagged: 0, needsReply: 0 };
        for await (const m of client.fetch('1:*', { flags: true })) {
          if (m.flags.has('\\Flagged')) out.flagged++;
          if (m.flags.has('NeedsReply')) out.needsReply++;
        }
        return out;
      } finally {
        lock.release();
      }
    });
    assert(serverFlags.flagged === 1, `重要マークがIMAPサーバーに同期される (実際: ${serverFlags.flagged})`);
    assert(serverFlags.needsReply === 1, `要返信マークがIMAPサーバーに同期される (実際: ${serverFlags.needsReply})`);

    // ★を付けたメールを選択(開く)しても星は消えない(選択行の青地でも見分けられる)
    await page.click('#list-items tr:has-text("Weekly digest")');
    await page.waitForSelector('#preview-pane .mail-header', { timeout: 10000 });
    const starSel = await page.evaluate(() => {
      const tr = [...document.querySelectorAll('#list-items tr')].find((r) =>
        r.textContent.includes('Weekly digest')
      );
      const star = tr.querySelector('.mark-star');
      return {
        selected: tr.classList.contains('selected'),
        on: star.classList.contains('on'),
        starColor: getComputedStyle(star).color,
        offColor: getComputedStyle(tr.querySelector('.mark-reply')).color,
        inState: (state.loadedMessages || [])
          .filter((m) => m.subject === 'Weekly digest')
          .map((m) => m.flagged),
      };
    });
    assert(
      starSel.selected &&
        starSel.on &&
        starSel.inState.every(Boolean) &&
        starSel.starColor !== starSel.offColor,
      `選択中の行でも★が金色のまま見分けられる (実際: ${JSON.stringify(starSel)})`
    );
    const flaggedAfterOpen = await imapCheck(async (client) => {
      const lock = await client.getMailboxLock('INBOX');
      try {
        let flagged = 0;
        for await (const m of client.fetch('1:*', { flags: true })) {
          if (m.flags.has('\\Flagged')) flagged++;
        }
        return flagged;
      } finally {
        lock.release();
      }
    });
    assert(flaggedAfterOpen === 1, '選択して開いた後もサーバー上の★は残っている');

    // 統合受信トレイ
    await page.click('#folder-pane .unified-row');
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr[data-uid]').length === 3,
      { timeout: 15000 }
    );
    const accChips = await page.$$('#list-items .acc-chip');
    assert(accChips.length === 3, `統合トレイに全アカウントのメールがアカウント表示付きで並ぶ (実際: ${accChips.length})`);
    await page.click('#list-items tr:has-text("Server maintenance notice")');
    await page.waitForSelector('#preview-pane .mail-header', { timeout: 10000 });
    const uniBody = await page.textContent('#preview-pane');
    assert(uniBody.includes('maintenance'), '統合トレイからPOP3アカウントのメールも開ける');

    // 自分にBCC(デフォルトON)
    const sentBefore = smtpReceived.length;
    const cw16 = await composeWin(() => page.click('#compose-btn'));
    const bccChecked = await cw16.$eval('#compose-bcc-self', (el) => el.checked);
    assert(bccChecked, '「自分にBCC」がデフォルトでONになっている');
    await cw16.fill('#compose-to', 'bob@example.com');
    await cw16.fill('#compose-subject', 'BCC test');
    await cw16.fill('#compose-text', 'BCC本文テスト');
    await closeWin(cw16, () => cw16.click('#compose-form button.primary'));
    await page.waitForTimeout(500);
    const lastSent = smtpReceived[smtpReceived.length - 1];
    assert(smtpReceived.length === sentBefore + 1, 'メールが送信される');
    assert(
      lastSent.to.includes('bob@example.com') && lastSent.to.includes(USER),
      `自分宛のBCCが付与される (実際: ${lastSent.to.join(', ')})`
    );

    // アバターのカスタマイズ(背景色+文字)
    await page.click('#settings-btn');
    await page.waitForSelector('#settings-dialog[open]');
    await page.click('#account-list .acc:has-text("テスト 太郎")');
    await page.fill('#cfg-avatar-text', '院内');
    await page.$eval('#cfg-avatar-color', (el) => {
      el.value = '#cc0000';
      el.dispatchEvent(new Event('input'));
    });
    const avatarPreviewText = await page.textContent('#cfg-avatar-preview');
    assert(avatarPreviewText === '院内', 'アイコンのプレビューが更新される');
    await page.click('#settings-form button.primary');
    await page.waitForFunction(() => !document.querySelector('#settings-dialog[open]'), {
      timeout: 10000,
    });
    // reloadConfig → renderFolderPane で反映されるまで待つ
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('#folder-pane .account-row .avatar')].some(
          (el) => el.textContent === '院内'
        ),
      { timeout: 10000 }
    );
    // 保存直後は同期による再描画が走ることがあるため、毎回要素を取り直して待つ
    await page.waitForFunction(
      () => {
        const row = [...document.querySelectorAll('#folder-pane .account-row')].find((r) =>
          r.textContent.includes('テスト 太郎')
        );
        const el = row && row.querySelector('.avatar');
        return (
          el &&
          el.textContent === '院内' &&
          getComputedStyle(el).backgroundColor === 'rgb(204, 0, 0)'
        );
      },
      null,
      { timeout: 10000 }
    );
    assert(true, 'アイコン文字が反映される (実際: 院内)');
    assert(true, 'アイコン背景色が反映される (実際: rgb(204, 0, 0))');
    await page.screenshot({ path: path.join(SHOT_DIR, '6-marks-unified.png') });

    console.log('== 17. 検索・未読・添付・PDF・予約送信の取りやめ・バッジ・写真・タブ ==');
    // 検索(件名)
    await openAccount(page, 'テスト 太郎');
    await page.waitForSelector('#list-items tr:has-text("Weekly digest")', { timeout: 10000 });
    await page.fill('#mail-search', 'Weekly');
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr[data-uid]').length === 1,
      { timeout: 10000 }
    );
    const searchRow = await page.textContent('#list-items');
    assert(searchRow.includes('Weekly digest'), '件名で検索できる');
    await page.fill('#mail-search', '');
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr[data-uid]').length === 2,
      { timeout: 10000 }
    );

    // 未読のみフィルタ(1通を未読に戻してから)
    await page.click('#list-items tr:has-text("ご確認お願いします")');
    await page.waitForSelector('#unread-btn');
    await page.click('#unread-btn');
    await page.waitForSelector('#list-items tr.unread', { timeout: 5000 });
    await page.click('#filter-unread');
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr[data-uid]').length === 1,
      { timeout: 10000 }
    );
    assert(true, '「未読のみ」で未読メールだけに絞り込める');
    await page.click('#filter-unread'); // 解除
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr[data-uid]').length === 2,
      { timeout: 10000 }
    );

    // 未読件数バッジ
    await page.evaluate(() => refreshBadges());
    await page.waitForSelector('#folder-pane .account-row:has-text("テスト 太郎") .badge', {
      timeout: 10000,
    });
    const badgeText = await page.textContent(
      '#folder-pane .account-row:has-text("テスト 太郎") .badge'
    );
    assert(badgeText === '1', `アカウントに未読件数バッジが出る (実際: ${badgeText})`);

    // 全部読むとバッジが消える(バッジは一覧の「未読のみ」と同じ数え方)
    await page.click('#list-items tr.unread');
    await page.waitForFunction(() => !document.querySelector('#list-items tr.unread'), null, {
      timeout: 10000,
    });
    await page.evaluate(() => refreshBadges());
    await page.waitForFunction(
      () => {
        const row = [...document.querySelectorAll('#folder-pane .account-row')].find((r) =>
          r.textContent.includes('テスト 太郎')
        );
        return row && !row.querySelector('.badge');
      },
      null,
      { timeout: 10000 }
    );
    assert(true, '全部読むと未読バッジが消える(一覧と食い違わない)');
    // 後続のテストのために1通を未読に戻す
    await page.click('#unread-btn');
    await page.waitForSelector('#list-items tr.unread', { timeout: 5000 });

    // 添付ファイル送信
    const cw17a = await composeWin(() => page.click('#compose-btn'));
    await cw17a.fill('#compose-to', 'bob@example.com');
    await cw17a.fill('#compose-subject', '添付テスト');
    await cw17a.fill('#compose-text', '添付を送ります');
    await cw17a.setInputFiles('#compose-files', {
      name: 'test-attachment.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('attachment content here'),
    });
    const chipText = await cw17a.textContent('#compose-file-list');
    assert(chipText.includes('test-attachment.txt'), '選択した添付ファイルが表示される');
    await closeWin(cw17a, () => cw17a.click('#compose-form button.primary'));
    await page.waitForTimeout(500);
    const attParsed = await simpleParser(smtpReceived[smtpReceived.length - 1].raw);
    assert(
      attParsed.attachments.length === 1 &&
        attParsed.attachments[0].filename === 'test-attachment.txt',
      '添付ファイル付きで送信される'
    );

    // PDF付きメールの受信とプレビュー
    const pdfBytes = Buffer.from(
      '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF'
    );
    await imapCheck(async (client) => {
      const boundary = 'bnd001';
      const raw = [
        'From: kaikei@example.co.jp',
        'To: testuser@example.com',
        'Subject: PDF report',
        `Date: ${new Date().toUTCString()}`,
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        '',
        `--${boundary}`,
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Report attached.',
        `--${boundary}`,
        'Content-Type: application/pdf; name="report.pdf"',
        'Content-Disposition: attachment; filename="report.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        pdfBytes.toString('base64'),
        `--${boundary}--`,
      ].join('\r\n');
      await client.append('INBOX', raw);
    });
    await page.click('#refresh-btn');
    await page.waitForSelector('#list-items tr:has-text("PDF report")', { timeout: 10000 });
    const clip = await page.$('#list-items tr:has-text("PDF report") .att-clip');
    assert(Boolean(clip), '一覧に添付ファイルの有無(📎)が表示される');
    const noClip = await page.$('#list-items tr:has-text("ご確認お願いします") .att-clip');
    assert(!noClip, '添付なしのメールには📎が付かない');
    // 添付ファイル名でも検索できる
    await page.fill('#mail-search', 'report.pdf');
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr[data-uid]').length === 1,
      { timeout: 10000 }
    );
    const attSearchRow = await page.textContent('#list-items');
    assert(attSearchRow.includes('PDF report'), '添付ファイル名で検索できる');
    await page.fill('#mail-search', '');
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr[data-uid]').length >= 3,
      { timeout: 10000 }
    );
    await page.click('#list-items tr:has-text("PDF report")');
    await page.waitForSelector('#preview-pane .attachment-row', { timeout: 10000 });
    const attRow = await page.textContent('#preview-pane .attachment-row');
    assert(attRow.includes('report.pdf'), '受信メールの添付ファイルが表示される');
    await page.click('#preview-pane .pdf-preview-btn');
    await page.waitForSelector('#preview-pane .pdf-frame', { timeout: 5000 });
    const pdfUrl = await page.$eval('#preview-pane .pdf-frame', (el) => el.dataset.url);
    const pdfResp = await fetch(`http://localhost:${APP_PORT}${pdfUrl}`);
    assert(
      pdfResp.status === 200 &&
        (pdfResp.headers.get('content-type') || '').includes('pdf'),
      `PDFをアプリ内でプレビューできる (content-type: ${pdfResp.headers.get('content-type')})`
    );
    const pdfBtnText = await page.$eval('#preview-pane .pdf-preview-btn', (el) => el.textContent);
    const pdfSrc = await page.$eval('#preview-pane .pdf-frame', (el) => el.src);
    assert(
      pdfBtnText.includes('閉じる') && pdfSrc.startsWith('blob:'),
      `プレビュー中はボタンが「✕ 閉じる」になり blob で確実に表示 (実際: ${pdfBtnText})`
    );
    await page.click('#preview-pane .pdf-preview-btn');
    await page.waitForFunction(() => !document.querySelector('#preview-pane .pdf-frame'), null, {
      timeout: 5000,
    });
    assert(true, 'もう一度押すとプレビューが閉じる');

    // 複数添付の一括ダウンロード(ZIP)
    await imapCheck(async (client) => {
      const b = 'bnd002';
      const raw = [
        'From: shiryou@example.co.jp',
        'To: testuser@example.com',
        'Subject: Two attachments',
        `Date: ${new Date().toUTCString()}`,
        `Content-Type: multipart/mixed; boundary="${b}"`,
        '',
        `--${b}`,
        'Content-Type: text/plain',
        '',
        'Two files attached.',
        `--${b}`,
        'Content-Type: text/plain; name="alpha.txt"',
        'Content-Disposition: attachment; filename="alpha.txt"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('alpha content').toString('base64'),
        `--${b}`,
        'Content-Type: text/plain; name="beta.txt"',
        'Content-Disposition: attachment; filename="beta.txt"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('beta content').toString('base64'),
        `--${b}--`,
      ].join('\r\n');
      await client.append('INBOX', raw);
    });
    await page.click('#refresh-btn');
    await page.waitForSelector('#list-items tr:has-text("Two attachments")', { timeout: 10000 });
    await page.click('#list-items tr:has-text("Two attachments")');
    await page.waitForSelector('#preview-pane .zip-all', { timeout: 10000 });
    assert(true, '複数添付には「すべてダウンロード」ボタンが出る');
    const zipHref = await page.$eval('#preview-pane .zip-all', (el) => el.getAttribute('href'));
    const zipResp = await fetch(`http://localhost:${APP_PORT}${zipHref}`);
    const zipBuf = Buffer.from(await zipResp.arrayBuffer());
    assert(
      zipResp.status === 200 &&
        (zipResp.headers.get('content-type') || '').includes('zip') &&
        zipBuf.slice(0, 2).toString() === 'PK',
      '一括ダウンロードでZIPが返る'
    );
    const zipTmp = path.join(os.tmpdir(), `mailapp-test-${Date.now()}.zip`);
    fs.writeFileSync(zipTmp, zipBuf);
    const unzipOut = require('child_process')
      .execSync(`unzip -l "${zipTmp}"`)
      .toString();
    require('child_process').execSync(`unzip -t "${zipTmp}"`); // CRC検証(失敗すればthrow)
    fs.rmSync(zipTmp, { force: true });
    assert(
      unzipOut.includes('alpha.txt') && unzipOut.includes('beta.txt'),
      'ZIPに全添付ファイルが含まれ、破損がない'
    );
    // 1件だけの添付には一括ボタンは出ない
    await page.click('#list-items tr:has-text("PDF report")');
    await page.waitForSelector('#preview-pane .attachment-row', { timeout: 10000 });
    const singleZipBtn = await page.$('#preview-pane .zip-all');
    assert(!singleZipBtn, '添付1件のときは一括ボタンを出さない');

    // 予約送信は取りやめた(PC が動いていない時刻には送れず、送れなかったことに気づけないため)
    const cw17b = await composeWin(() => page.click('#compose-btn'));
    assert(!(await cw17b.$('#compose-sendat')) && !/予約/.test(await cw17b.textContent('#compose-form')), '作成画面に予約送信の欄は無い');
    await closeWin(cw17b, () => cw17b.click('#compose-dialog .cancel'));
    const preCount = smtpReceived.length;
    const acctList = await fetch(`http://localhost:${APP_PORT}/api/config`).then((r) => r.json());
    const mainAcc = acctList.accounts.find((a) => a.email === USER);
    const sched17 = await fetch(`http://localhost:${APP_PORT}/api/outbox`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: mainAcc.id, to: 'scheduled@example.com', subject: '予約送信', text: '予約', sendAt: new Date(Date.now() + 60000).toISOString() }),
    });
    assert(sched17.status === 410 && /取りやめ/.test((await sched17.json()).error), `新しい予約は受け付けない (実際: ${sched17.status})`);
    // 取りやめる前に予約されていたメール(この PC に残っているもの)は、勝手に送らず・消さず、利用者に選んでもらう
    const outboxPath17 = path.join(dataDir, 'outbox.json');
    const left17 = (id, to, when) => ({ id, accountId: mainAcc.id, to, cc: '', bcc: '', subject: `残っていた予約 ${id}`, text: '以前に予約したメール', bccSelf: false, attachments: [], sendAt: new Date(when).toISOString(), createdAt: new Date(Date.now() - 86400000).toISOString(), attempts: 0, lastError: null });
    fs.writeFileSync(outboxPath17, JSON.stringify([left17('old-a', 'past@example.com', Date.now() - 3600000), left17('old-b', 'future@example.com', Date.now() + 3600000)]));
    await new Promise((r) => setTimeout(r, 2500));
    assert(smtpReceived.length === preCount && JSON.parse(fs.readFileSync(outboxPath17, 'utf8')).length === 2, '以前の予約は、時刻を過ぎていても自動では送らない(消しもしない)');
    await page.evaluate(() => refreshBadges());
    await page.waitForFunction(() => !document.querySelector('#outbox-banner').hidden, null, { timeout: 10000 });
    const banner17 = await page.textContent('#outbox-banner');
    assert(/2 通/.test(banner17) && /まだ送られていません/.test(banner17) && (await page.$('#folder-pane .outbox-row')), `送られていない予約があることを、画面の上の帯と左の一覧で知らせる (実際: ${banner17.replace(/\s+/g, ' ').trim().slice(0, 60)})`);
    await page.click('#outbox-banner button');
    await page.waitForSelector('#outbox-dialog[open]');
    const outboxText = await page.textContent('#outbox-dialog');
    assert(/取りやめました/.test(outboxText) && outboxText.includes('past@example.com') && outboxText.includes('future@example.com') && /送られていません/.test(outboxText), '一覧に、取りやめた理由と、送られていないメールの宛先が出る');
    await page.click('#outbox-items tr:has-text("past@example.com") .outbox-send'); // 確認の問いは、テスト全体の設定で「はい」になる
    await page.waitForFunction(() => !document.querySelector('#outbox-items').textContent.includes('past@example.com'), null, { timeout: 10000 });
    assert(smtpReceived.length === preCount + 1 && smtpReceived[smtpReceived.length - 1].to.includes('past@example.com'), '「今すぐ送る」で、その 1 通だけを送る');
    await page.click('#outbox-items tr:has-text("future@example.com") .outbox-cancel');
    await page.waitForFunction(() => document.querySelector('#outbox-items').textContent.includes('ありません'), null, { timeout: 10000 });
    assert(smtpReceived.length === preCount + 1 && JSON.parse(fs.readFileSync(outboxPath17, 'utf8')).length === 0, '「取り消す」で、送らずに予約を消す');
    await page.click('#outbox-dialog .cancel');
    assert((await page.$eval('#outbox-banner', (el) => el.hidden)) && !(await page.$('#folder-pane .outbox-row')), '片付くと、帯も左の一覧の表示も消える');

    // 差出人の写真: アドレス帳に写真を登録すると表示に使われる
    const tinyPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    await fetch(`http://localhost:${APP_PORT}/api/contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'ニュース配信',
        email: 'newsletter@example.org',
        photo: tinyPng,
      }),
    });
    await page.evaluate(() => reloadContacts());
    await page.waitForTimeout(300);
    await page.click('#list-items tr:has-text("Weekly digest")');
    await page.waitForSelector('#preview-pane .mail-header', { timeout: 10000 });
    const hasPhoto = await page.$('#preview-pane .avatar-img');
    assert(Boolean(hasPhoto), '写真のある差出人はアイコンが写真になる');

    // ダブルクリックでメールを別ウィンドウに開く
    const msgWin = await popupFor(() =>
      page.dblclick('#list-items tr:has-text("PDF report")')
    );
    await msgWin.waitForSelector('#tab-content .mail-header', { timeout: 15000 });
    const tabContent = await msgWin.textContent('#tab-content');
    assert(tabContent.includes('PDF report'), 'ダブルクリックでメールが別ウィンドウに開く');
    const winTitle = await msgWin.title();
    assert(winTitle.includes('PDF report'), `ウィンドウのタイトルが件名になる (実際: ${winTitle})`);
    const chromeHidden = await msgWin.$eval('#toolbar', (el) => getComputedStyle(el).display === 'none');
    assert(chromeHidden, '別ウィンドウではツールバー等が隠れてメール表示に専念する');
    // 別ウィンドウからの返信 → 同じウィンドウ内で作成ダイアログが開く
    await msgWin.click('#tab-content .tab-reply-btn');
    await msgWin.waitForSelector('#compose-dialog[open]', { timeout: 10000 });
    const msgWinReplyTo = await msgWin.evaluate(() => composeFieldValue('#compose-to'));
    assert(msgWinReplyTo.includes('@'), `別ウィンドウから返信できる (宛先: ${msgWinReplyTo})`);
    await msgWin.click('#compose-dialog .cancel');
    await msgWin.close();
    await page.screenshot({ path: path.join(SHOT_DIR, '7-final.png') });

    console.log('== 18. 要返信ビュー・スレッド・テーマ・PWA・ログイン・グループ編集 ==');
    // 要返信ビュー(全アカウント横断+放置の色変化)
    await page.click('#folder-pane .needsreply-row');
    await page.waitForSelector('#list-items tr:has-text("ご確認お願いします")', {
      timeout: 15000,
    });
    const nrChip = await page.$('#list-items tr:has-text("ご確認") .acc-chip');
    assert(Boolean(nrChip), '要返信ビューに全アカウント横断でマーク済みメールが並ぶ');
    const overdue = await page.$('#list-items tr.overdue');
    assert(Boolean(overdue), '3日以上放置した要返信メールは色が変わる');

    // スレッド表示
    await openAccount(page, 'テスト 太郎');
    await page.waitForSelector('#list-items tr:has-text("Weekly digest")', { timeout: 10000 });
    await imapCheck(async (client) => {
      const raw = [
        'From: testuser@example.com',
        'To: kaikei@example.co.jp',
        'Subject: Re: PDF report',
        `Date: ${new Date().toUTCString()}`,
        '',
        'Thanks, received.',
      ].join('\r\n');
      await client.append('INBOX', raw, ['\\Seen']);
    });
    await page.click('#refresh-btn');
    await page.waitForSelector('#list-items tr:has-text("Re: PDF report")', { timeout: 10000 });
    await page.click('#thread-btn');
    await page.waitForSelector('#list-items .thread-count', { timeout: 5000 });
    const threadBadge = await page.textContent('#list-items .thread-count');
    assert(threadBadge.includes('2'), `同じ件名がスレッドにまとまる (実際: ${threadBadge})`);
    const hiddenChild = await page.$('#list-items tr.thread-child[hidden]');
    assert(Boolean(hiddenChild), 'スレッドの子メールは折りたたまれている');
    await page.click('#list-items .thread-count');
    await page.waitForSelector('#list-items tr.thread-child:not([hidden])', { timeout: 5000 });
    assert(true, 'バッジをクリックするとスレッドが展開される');
    // スレッドの塊が見て分かる(色分け+字下げ)
    const threadLook = await page.evaluate(() => {
      // 選択中の行は青くなるので、色の比較前に選択表示だけ外す
      document.querySelectorAll('#list-items tr').forEach((r) => r.classList.remove('selected'));
      const parent = document.querySelector('#list-items tr.thread-parent');
      const child = document.querySelector('#list-items tr.thread-child');
      const plain = [...document.querySelectorAll('#list-items tr[data-uid]')].find(
        (r) => !r.classList.contains('thread-parent') && !r.classList.contains('thread-child')
      );
      const bg = (tr) => getComputedStyle(tr.children[4]).backgroundColor;
      const pad = (tr) => parseFloat(getComputedStyle(tr.children[4]).paddingLeft);
      return {
        parentBg: bg(parent),
        childBg: bg(child),
        plainBg: plain ? bg(plain) : '',
        parentPad: pad(parent),
        childPad: pad(child),
        lastClosed: Boolean(document.querySelector('#list-items tr.thread-last')),
      };
    });
    assert(
      threadLook.childBg !== threadLook.plainBg &&
        threadLook.parentBg !== threadLook.plainBg &&
        threadLook.parentBg !== threadLook.childBg,
      `スレッドのまとめ役と続きに背景色が付く (実際: ${JSON.stringify(threadLook)})`
    );
    assert(
      threadLook.childPad > threadLook.parentPad && threadLook.lastClosed,
      `続きのメールは字下げして表示される (親: ${threadLook.parentPad}px / 子: ${threadLook.childPad}px)`
    );
    await page.click('#thread-btn'); // 解除

    // ダークモードと文字サイズ
    await page.click('#theme-btn');
    let isDark = await page.evaluate(() => document.body.classList.contains('dark'));
    assert(isDark, 'ダークモードに切り替わる');
    const darkSaved = await page.evaluate(
      () => JSON.parse(localStorage.getItem('mailapp-ui')).dark
    );
    assert(darkSaved === true, 'テーマ設定が保存される');
    await page.click('#theme-btn'); // 戻す
    await page.click('#font-btn');
    const zoom = await page.evaluate(() => document.body.style.zoom);
    assert(String(zoom) === '1.1', `文字サイズを変更できる (実際: ${zoom})`);
    await page.click('#font-btn');
    await page.click('#font-btn');
    await page.click('#font-btn'); // 100%に戻す

    // PWA(マニフェスト・サービスワーカー・アイコン)
    const manifestResp = await fetch(`http://localhost:${APP_PORT}/manifest.json`);
    const manifest = await manifestResp.json();
    assert(
      manifestResp.status === 200 && manifest.display === 'standalone',
      'PWAマニフェストが配信される'
    );
    const swResp = await fetch(`http://localhost:${APP_PORT}/sw.js`);
    assert(swResp.status === 200, 'サービスワーカーが配信される');
    const swCount = await page.evaluate(() =>
      navigator.serviceWorker.getRegistrations().then((r) => r.length)
    );
    assert(swCount > 0, 'サービスワーカーが登録されている');
    for (const icon of ['icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'icon.svg']) {
      const r = await fetch(`http://localhost:${APP_PORT}/${icon}`);
      if (r.status !== 200) {
        assert(false, `アイコン ${icon} が配信される`);
      }
    }
    assert(true, 'アプリアイコン(SVG+PNG各サイズ)が配信される');

    // 差出人をアドレス帳へ追加(Gmail経由で受信した相手の登録)
    await page.click('#list-items tr:has-text("ご確認お願いします")');
    await page.waitForSelector('#add-contact-btn', { timeout: 10000 });
    await page.click('#add-contact-btn');
    await page.waitForSelector('#contact-dialog[open]');
    const prefilledEmail = await page.inputValue('#contact-email');
    assert(
      prefilledEmail === 'sato@example.jp',
      `受信メールの差出人がアドレス帳登録画面に引き継がれる (実際: ${prefilledEmail})`
    );
    const dialogTitle = await page.textContent('#contact-dialog-title');
    assert(dialogTitle.includes('新しい連絡先'), '新規登録として開く');
    await page.click('#contact-dialog .cancel');

    // グループのメンバー編集
    await page.click('.tab[data-view="abook"]');
    await page.waitForSelector('#abook-view:not([hidden])');
    await page.click('#abook-tab-groups');
    await page.waitForSelector('#abook-side .box:has-text("院内")');
    await page.hover('#abook-side .box:has-text("院内")');
    await page.click('#abook-side .box:has-text("院内") .group-edit');
    await page.waitForSelector('#group-dialog[open]');
    const groupName = await page.inputValue('#group-name');
    assert(groupName === '院内', 'グループ編集ダイアログが開く');
    const checkedBefore = await page.$$eval(
      '#group-members input:checked',
      (els) => els.length
    );
    assert(checkedBefore === 2, `現在のメンバーにチェックが入っている (実際: ${checkedBefore})`);
    // 佐藤を外して同期 花子を入れる
    await page.uncheck('#group-members .group-member-row:has-text("佐藤 花子") input');
    await page.check('#group-members .group-member-row:has-text("同期 花子") input');
    await page.click('#group-form button.primary');
    await page.waitForFunction(() => !document.querySelector('#group-dialog[open]'), {
      timeout: 10000,
    });
    await page.click('#abook-side .box:has-text("院内")');
    await page.waitForFunction(
      () => {
        const rows = [...document.querySelectorAll('#contact-items tr[data-contact-id]')];
        return (
          rows.length === 2 &&
          rows.some((r) => r.textContent.includes('同期 花子')) &&
          rows.some((r) => r.textContent.includes('鈴木 一郎'))
        );
      },
      { timeout: 10000 }
    );
    assert(true, 'グループのメンバー構成を編集できる(佐藤→同期 花子に入替)');

    // ログイン認証(LAN公開時のセッション方式)
    const dataDirC = path.join(tmp, 'dataC');
    const homeDirC = path.join(tmp, 'homeC');
    fs.mkdirSync(dataDirC, { recursive: true });
    fs.mkdirSync(homeDirC, { recursive: true });
    appProcC = await startApp({
      PORT: '3996',
      DATA_DIR: dataDirC,
      HOME: homeDirC,
      NO_BROWSER: '1',
      SYNC_DISABLED: '1',
      LAN_PIN: '8888',
    });
    const noAuth = await fetch('http://localhost:3996/');
    const noAuthBody = await noAuth.text();
    assert(
      noAuth.status === 401 && noAuthBody.includes('PIN'),
      '未ログインではログイン画面が表示される'
    );
    const badLogin = await fetch('http://localhost:3996/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '0000' }),
    });
    assert(badLogin.status === 401, '間違ったPINは拒否される');
    const goodLogin = await fetch('http://localhost:3996/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '8888' }),
    });
    const setCookie = goodLogin.headers.get('set-cookie') || '';
    assert(
      goodLogin.status === 200 && setCookie.includes('sid='),
      'ログイン成功でセッションCookieが発行される'
    );
    const withCookie = await fetch('http://localhost:3996/api/config', {
      headers: { cookie: setCookie.split(';')[0] },
    });
    assert(withCookie.status === 200, 'Cookieがあれば以後のアクセスが通る');
    // Google でログインの戻り先(127.0.0.1 宛、Cookie なし)は PIN に阻まれない(state が無ければ 400 の案内になる)
    const cbNoCookie = await fetch('http://127.0.0.1:3996/api/oauth/google/callback?state=none&code=x');
    assert(cbNoCookie.status === 400 && /手続きが見つかりません/.test(await cbNoCookie.text()), 'LANモードでも Google ログインの戻り先は PIN なしで本体に届く(Cookie が付かない 127.0.0.1 宛)');
    const otherNoCookie = await fetch('http://127.0.0.1:3996/api/config');
    assert(otherNoCookie.status === 401, '戻り先以外は従来どおり PIN が要る');
    // 起動スクリプトからの問い合わせ(版・放置時間・画面の有無)も PIN なしで通る(LAN モードで更新や二重起動防止が働くため)
    const verNoCookie = await fetch('http://127.0.0.1:3996/api/version');
    const idleNoCookie = await fetch('http://127.0.0.1:3996/api/idle');
    const focusNoCookie = await fetch('http://127.0.0.1:3996/api/presence/focus', { method: 'POST' });
    assert(verNoCookie.status === 200 && idleNoCookie.status === 200 && focusNoCookie.status === 200, 'LANモードでも起動スクリプトからの版・放置時間・画面の有無の問い合わせは通る');

    console.log('== 19. 同期の堅牢化(後から作ったPCにも全アカウントが降りる) ==');
    // 新しいPC-D: 自分でアカウントを登録した「後」に同期しても、
    // 他のアカウント定義が取り込まれること(タイムスタンプの前後関係に依存しない)
    const dataDirD = path.join(tmp, 'dataD');
    const homeDirD = path.join(tmp, 'homeD');
    fs.mkdirSync(dataDirD, { recursive: true });
    fs.mkdirSync(homeDirD, { recursive: true });
    appProcD = await startApp({
      PORT: '3995',
      DATA_DIR: dataDirD,
      HOME: homeDirD,
      NO_BROWSER: '1',
      SYNC_DISABLED: '1',
    });
    await fetch('http://localhost:3995/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'テスト 太郎',
        email: USER,
        user: USER,
        pass: PASS,
        imap: { host: '127.0.0.1', port: IMAP_PORT, secure: false },
        smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
      }),
    });
    // PC-D のアカウント登録の方が「新しい」状態で同期
    await fetch('http://localhost:3995/api/sync/now', { method: 'POST' });
    const cfgD = await fetch('http://localhost:3995/api/config').then((r) => r.json());
    const emailsD = cfgD.accounts.map((a) => a.email);
    assert(
      emailsD.includes('sub@example.com') && emailsD.includes(POP_USER),
      `後から同期しても他のアカウントが全部降りてくる (実際: ${emailsD.join(', ')})`
    );
    const mainD = cfgD.accounts.find((a) => a.email === USER);
    assert(
      (mainD.signature || '').includes('〇〇病院'),
      '署名も一緒に適用される'
    );
    const gmoD = cfgD.accounts.find((a) => a.email === POP_USER);
    assert(
      gmoD.type === 'pop3' && gmoD.hasPass === true,
      'POP3種別は保持され、パスワードも暗号化同期で届く'
    );

    console.log('== 20. 転送・全員に返信・CC/BCC・下書き・移動・通知・一括操作 ==');
    await page.click('.tab[data-view="mail"]');
    await page.waitForSelector('#mail-view:not([hidden])');
    await openAccount(page, 'テスト 太郎');
    await page.waitForSelector('#list-items tr[data-uid]', { timeout: 10000 });

    // CC付き送信: エンベロープにCC宛先が含まれ、ヘッダーにも出る
    const ccPre = smtpReceived.length;
    const cw20a = await composeWin(() => page.click('#compose-btn'));
    await cw20a.fill('#compose-to', 'bob@example.com');
    await cw20a.fill('#compose-cc', 'hanako@example.jp');
    await cw20a.fill('#compose-subject', 'CC test');
    await cw20a.fill('#compose-text', 'CCのテストです');
    await closeWin(cw20a, () => cw20a.click('#compose-form button.primary'));
    await page.waitForTimeout(500);
    assert(smtpReceived.length === ccPre + 1, 'CC付きメールが送信される');
    const ccMail = smtpReceived[smtpReceived.length - 1];
    const ccParsed = await simpleParser(ccMail.raw);
    assert(
      ccMail.to.includes('hanako@example.jp') &&
        (ccParsed.cc?.text || '').includes('hanako@example.jp'),
      'CCの宛先がエンベロープとヘッダーの両方に入る'
    );

    // CC表示と全員に返信: 自分を除いた全員がCCに入る
    await imapCheck(async (client) => {
      const raw = [
        'From: leader@example.co.jp',
        'To: testuser@example.com, member@example.co.jp',
        'Cc: watcher@example.co.jp',
        'Subject: Team update',
        `Date: ${new Date().toUTCString()}`,
        '',
        'Weekly team update.',
      ].join('\r\n');
      await client.append('INBOX', raw);
    });
    await page.click('#refresh-btn');
    await page.waitForSelector('#list-items tr:has-text("Team update")', { timeout: 10000 });
    await page.click('#list-items tr:has-text("Team update")');
    await page.waitForSelector('#reply-all-btn', { timeout: 10000 });
    const metaText = await page.textContent('#preview-pane .meta');
    assert(metaText.includes('CC:') && metaText.includes('watcher@example.co.jp'),
      'プレビューにCCが表示される');
    const cw20b = await composeWin(() => page.click('#reply-all-btn'));
    const raTo = await cw20b.evaluate(() => composeFieldValue('#compose-to'));
    const raCc = await cw20b.evaluate(() => composeFieldValue('#compose-cc'));
    assert(raTo === 'leader@example.co.jp', `全員に返信: 宛先は元の差出人 (実際: ${raTo})`);
    assert(
      raCc.includes('member@example.co.jp') &&
        raCc.includes('watcher@example.co.jp') &&
        !raCc.includes('testuser@example.com'),
      `全員に返信: CCに自分以外の全員が入る (実際: ${raCc})`
    );
    await closeWin(cw20b, () => cw20b.click('#compose-dialog .cancel'));

    // 転送: 元メールの添付ファイルごと転送される
    await imapCheck(async (client) => {
      const b = 'bndfwd';
      const raw = [
        'From: sender-fwd@example.co.jp',
        'To: testuser@example.com',
        'Subject: Forward source',
        `Date: ${new Date().toUTCString()}`,
        `Content-Type: multipart/mixed; boundary="${b}"`,
        '',
        `--${b}`,
        'Content-Type: text/plain',
        '',
        'Please forward this.',
        `--${b}`,
        'Content-Type: text/plain; name="spec.txt"',
        'Content-Disposition: attachment; filename="spec.txt"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('spec file body').toString('base64'),
        `--${b}--`,
      ].join('\r\n');
      await client.append('INBOX', raw);
    });
    await page.click('#refresh-btn');
    await page.waitForSelector('#list-items tr:has-text("Forward source")', { timeout: 10000 });
    await page.click('#list-items tr:has-text("Forward source")');
    await page.waitForSelector('#forward-btn', { timeout: 10000 });
    const cw20c = await composeWin(() => page.click('#forward-btn'));
    const fwdSubject = await cw20c.inputValue('#compose-subject');
    assert(fwdSubject === 'Fwd: Forward source', `転送: 件名にFwd:が付く (実際: ${fwdSubject})`);
    const fwdBody = await cw20c.inputValue('#compose-text');
    assert(
      fwdBody.includes('転送元メッセージ') && fwdBody.includes('Please forward this.'),
      '転送: 本文に元メッセージが引用される'
    );
    const fwdPre = smtpReceived.length;
    await cw20c.fill('#compose-to', 'fwd-dest@example.com');
    await closeWin(cw20c, () => cw20c.click('#compose-form button.primary'));
    await page.waitForTimeout(800);
    assert(smtpReceived.length === fwdPre + 1, '転送メールが送信される');
    const fwdParsed = await simpleParser(smtpReceived[smtpReceived.length - 1].raw);
    assert(
      fwdParsed.attachments.length === 1 &&
        fwdParsed.attachments[0].filename === 'spec.txt' &&
        fwdParsed.attachments[0].content.toString() === 'spec file body',
      '転送: 元メールの添付ファイルが一緒に送られる'
    );

    // 下書き: ウィンドウを閉じるだけで自動保存 → 開いて復元 → 送信すると消える
    const cw20d = await composeWin(() => page.click('#compose-btn'));
    await cw20d.fill('#compose-to', 'draft-dest@example.com');
    await cw20d.fill('#compose-subject', '書きかけのメール');
    await cw20d.fill('#compose-text', 'ここまで書いた。続きは後で。');
    // 「閉じる」ボタンで閉じる = 送信していないので自動で下書きに保存される
    await closeWin(cw20d, () => cw20d.click('#compose-dialog .cancel'));
    await page.evaluate(() => refreshBadges());
    await page.waitForSelector('#folder-pane .drafts-row', { timeout: 10000 });
    assert(true, '送信せずに閉じると自動で下書きに保存され、フォルダペインに「下書き」が出る');
    await page.click('#folder-pane .drafts-row');
    await page.waitForSelector('#drafts-dialog[open]');
    const draftRow = await page.textContent('#drafts-items');
    assert(
      draftRow.includes('draft-dest@example.com') && draftRow.includes('書きかけのメール'),
      '下書き一覧に宛先と件名が表示される'
    );
    const cw20e = await composeWin(() => page.click('#drafts-items .draft-open'));
    const draftTo = await cw20e.evaluate(() => composeFieldValue('#compose-to'));
    const draftBody = await cw20e.inputValue('#compose-text');
    assert(
      draftTo === 'draft-dest@example.com' && draftBody === 'ここまで書いた。続きは後で。',
      '下書きを開くと書きかけの内容が復元される'
    );
    await cw20e.fill('#compose-text', 'ここまで書いた。続きは後で。\n\n続きを書いて完成。');
    await closeWin(cw20e, () => cw20e.click('#compose-form button.primary'));
    await page.waitForTimeout(500);
    const draftsAfterSend = await fetch(`http://localhost:${APP_PORT}/api/drafts`).then((r) =>
      r.json()
    );
    assert(draftsAfterSend.length === 0, '下書きから送信すると下書きは消える');
    // メインの窓は「受信」を押さなくても下書きの表示が消える(別窓からの通知で更新)
    let draftsRowGone = false;
    try {
      await page.waitForFunction(() => !document.querySelector('#folder-pane .drafts-row'), null, { timeout: 5000 });
      draftsRowGone = true;
    } catch {}
    assert(draftsRowGone, '送信するとメインの窓の「下書き」表示も受信ボタンを押さずに消える');

    // メールの移動: ダイアログでフォルダを選んで移動 → IMAP上でも移動している
    await imapCheck(async (client) => {
      const raw = [
        'From: mover@example.com',
        'To: testuser@example.com',
        'Subject: Move me please',
        `Date: ${new Date().toUTCString()}`,
        '',
        'This message will be moved.',
      ].join('\r\n');
      await client.append('INBOX', raw, ['\\Seen']);
    });
    await page.click('#refresh-btn');
    await page.waitForSelector('#list-items tr:has-text("Move me please")', { timeout: 10000 });
    await page.click('#list-items tr:has-text("Move me please")');
    await page.waitForSelector('#move-btn', { timeout: 10000 });
    await page.click('#move-btn');
    await page.waitForSelector('#move-dialog[open]');
    await page.waitForFunction(
      () => document.querySelectorAll('#move-target option').length >= 2,
      { timeout: 10000 }
    );
    await page.selectOption('#move-target', 'Trash');
    await page.click('#move-confirm');
    await page.waitForFunction(
      () =>
        ![...document.querySelectorAll('#list-items tr')].some((tr) =>
          tr.textContent.includes('Move me please')
        ),
      { timeout: 10000 }
    );
    assert(true, '移動すると一覧から消える');
    const movedInTrash = await imapCheck(async (client) => {
      const lock = await client.getMailboxLock('Trash');
      try {
        let found = false;
        for await (const m of client.fetch('1:*', { envelope: true })) {
          if (m.envelope.subject === 'Move me please') found = true;
        }
        return found;
      } finally {
        lock.release();
      }
    });
    assert(movedInTrash, 'IMAPサーバー上でもごみ箱に移動している');

    // 新着デスクトップ通知: 通知APIをスタブして未読増加で発火することを確認
    await page.evaluate(() => {
      window.__notifs = [];
      window.Notification = class {
        static permission = 'granted';
        static requestPermission() {
          return Promise.resolve('granted');
        }
        constructor(title, opts) {
          window.__notifs.push({ title, opts });
        }
      };
    });
    await page.click('#settings-btn');
    await page.waitForSelector('#settings-dialog[open]');
    await page.check('#notify-toggle');
    await page.waitForFunction(
      () => JSON.parse(localStorage.getItem('mailapp-ui')).notify === true,
      { timeout: 5000 }
    );
    assert(true, '設定で新着通知をオンにできる(設定が保存される)');
    await page.click('#settings-dialog .cancel');
    await page.evaluate(() => refreshBadges()); // 現在の未読数を基準にする
    await page.waitForTimeout(300);
    await imapCheck(async (client) => {
      const raw = [
        'From: breaking@example.com',
        'To: testuser@example.com',
        'Subject: Breaking news',
        `Date: ${new Date().toUTCString()}`,
        '',
        'New unread mail arrives.',
      ].join('\r\n');
      await client.append('INBOX', raw); // 未読で追加
    });
    await page.evaluate(() => refreshBadges());
    await page.waitForFunction(() => (window.__notifs || []).length > 0, { timeout: 10000 });
    const notif = await page.evaluate(() => window.__notifs[0]);
    assert(
      notif.title === '新着メール' && notif.opts.body.includes('未読'),
      `未読が増えるとデスクトップ通知が出る (実際: ${notif.title} / ${notif.opts.body})`
    );

    // 一括操作: 全選択 → 一括既読 → 個別選択 → 一括削除
    await page.click('#refresh-btn');
    await page.waitForSelector('#list-items tr:has-text("Breaking news")', { timeout: 10000 });
    // (「受信」のあとの読み直しで一覧が描き直される途中に測らないよう、測る → 全部選ぶ → 測るを一度に行う)
    const [firstRowTopBefore, firstRowTopAfter] = await page.evaluate(() => {
      const top = () => document.querySelector('#list-items tr[data-uid]').getBoundingClientRect().top;
      const before = top();
      const cb = document.querySelector('#mail-sel-all');
      cb.checked = true;
      cb.onchange();
      return [before, top()];
    });
    await page.waitForSelector('#mail-bulkbar:not([hidden])', { timeout: 5000 });
    assert(Math.abs(firstRowTopAfter - firstRowTopBefore) < 1, `選択のリボンが出てもメールの行は下にずれない (${firstRowTopBefore} → ${firstRowTopAfter})`);
    const mailBulkCount = await page.textContent('#mail-bulk-count');
    const mailRowCount = await page.$$eval('#list-items tr[data-uid]', (els) => els.length);
    await page.click('#mail-bulk-clear');
    await page.waitForFunction(() => document.querySelector('#mail-bulkbar').hidden, { timeout: 5000 });
    assert(true, 'リボンの「✕ 解除」で選択を解除して閉じられる');
    await page.check('#mail-sel-all');
    await page.waitForSelector('#mail-bulkbar:not([hidden])', { timeout: 5000 });
    assert(
      mailBulkCount.startsWith(`${mailRowCount} 件`),
      `全選択で一括操作バーに件数が出る (実際: ${mailBulkCount} / 行数: ${mailRowCount})`
    );
    await page.click('#mail-bulk-read');
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr.unread').length === 0,
      { timeout: 15000 }
    );
    assert(true, '一括で既読にできる');
    const unseenAfterBulk = await imapCheck(async (client) => {
      const lock = await client.getMailboxLock('INBOX');
      try {
        return await client.search({ seen: false });
      } finally {
        lock.release();
      }
    });
    assert(
      (unseenAfterBulk || []).length === 0,
      'IMAPサーバー上でもすべて既読になっている'
    );
    // 1件だけ選んで一括削除
    await page.waitForSelector('#list-items tr:has-text("Breaking news")');
    await page.check('#list-items tr:has-text("Breaking news") td.sel input');
    await page.waitForSelector('#mail-bulkbar:not([hidden])');
    await page.click('#mail-bulk-delete');
    await page.waitForFunction(
      () =>
        ![...document.querySelectorAll('#list-items tr')].some((tr) =>
          tr.textContent.includes('Breaking news')
        ),
      { timeout: 15000 }
    );
    assert(true, '選択したメールを一括削除できる');
    await page.screenshot({ path: path.join(SHOT_DIR, '8-fullset.png') });

    console.log('== 21. CSVインポートの堅牢化(Shift_JIS・BOM・タブ区切り・警告) ==');
    // Shift_JIS の CSV(日本語ヘッダー+引用符内改行)を UI から取り込む
    // ※ Node では Shift_JIS にエンコードできないため、事前生成したバイト列を使う
    const SJIS_CSV_B64 =
      'lrwskKkslVyOppa8LINqg2KDToNsgVuDgCyDgYFbg4uDQYNog4yDWCyVyoLMg4GBW4OLg0GDaIOMg1gsg4GDgg0K' +
      'kb6YWSyOUpNjLI5Sk2Mgkb6YWSwsdGFyby55YW1hZGFAZXhhbXBsZS5qcCwsIoOKg26DcoOKicgNCpJTk5YiDQqJ' +
      '1I5xLJNjkoYsk2OShiCJ1I5xLCxoYW5ha28udGFuYWthQGV4YW1wbGUuanAsLA0K';
    await page.click('#import-btn');
    await page.waitForSelector('#import-dialog[open]');
    await page.setInputFiles('#file-abook', {
      name: 'thunderbird-export.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(SJIS_CSV_B64, 'base64'),
    });
    await page.click('#import-files-btn');
    await page.waitForFunction(
      () => ($('#import-result')?.textContent || '').includes('インポートしました'),
      { timeout: 10000 }
    );
    const sjisResult = await page.textContent('#import-result');
    assert(
      sjisResult.includes('連絡先 2 件'),
      `Shift_JIS の CSV から連絡先を取り込める (実際: ${sjisResult.trim()})`
    );
    const importedContacts = await fetch(`http://localhost:${APP_PORT}/api/contacts`).then((r) =>
      r.json()
    );
    const taro = importedContacts.find((c) => c.email === 'taro.yamada@example.jp');
    assert(
      taro && taro.name === '山田 太郎',
      `Shift_JIS でも名前が文字化けしない (実際: ${taro?.name})`
    );

    // UTF-8 BOM 付き+タブ区切り(Thunderbird の「タブ区切り」エクスポート)
    const tabData =
      '\uFEFFFirst Name\tLast Name\tDisplay Name\tPrimary Email\n' +
      'Jiro\tKato\t加藤 次郎\tjiro.kato@example.jp\n';
    await page.setInputFiles('#file-abook', {
      name: 'export.tab',
      mimeType: 'text/plain',
      buffer: Buffer.from(tabData, 'utf8'),
    });
    await page.click('#import-files-btn');
    await page.waitForFunction(
      () => ($('#import-result')?.textContent || '').includes('連絡先 1 件'),
      { timeout: 10000 }
    );
    const tabContacts = await fetch(`http://localhost:${APP_PORT}/api/contacts`).then((r) =>
      r.json()
    );
    const jiro = tabContacts.find((c) => c.email === 'jiro.kato@example.jp');
    assert(
      jiro && jiro.name === '加藤 次郎',
      `BOM付き・タブ区切りのエクスポートも取り込める (実際: ${jiro?.name})`
    );

    // 読み取れないファイルは警告を表示(黙って0件にしない)
    await page.setInputFiles('#file-abook', {
      name: 'broken.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('メールアドレスが1つもないファイル'),
    });
    await page.click('#import-files-btn');
    await page.waitForFunction(
      () => ($('#import-result')?.textContent || '').includes('読み取れませんでした'),
      { timeout: 10000 }
    );
    assert(true, '連絡先が読み取れないファイルは警告が表示される');
    await page.click('#import-dialog .cancel');

    console.log('== 22. 一覧のゼブラ表示と列幅の調整 ==');
    await page.waitForSelector('#list-items tr[data-uid]', { timeout: 10000 });
    const zebra = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('#list-items tr[data-uid]')];
      if (rows.length < 2) return null;
      return {
        odd: getComputedStyle(rows[0]).backgroundColor,
        even: getComputedStyle(rows[1]).backgroundColor,
      };
    });
    assert(
      zebra && zebra.odd !== zebra.even,
      `一覧が1行おきの縞模様(ゼブラ)になる (実際: ${zebra?.odd} / ${zebra?.even})`
    );

    // 件名/通信相手の境界を右へ60pxドラッグ → 通信相手が狭くなり、保存される
    const corrGrip = await page.$('#message-table .col-grip[data-col="corr"]');
    const gripBox = await corrGrip.boundingBox();
    const corrThBefore = await page.$eval('.col-corr', (th) => th.getBoundingClientRect().width);
    await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(gripBox.x + gripBox.width / 2 + 60, gripBox.y + gripBox.height / 2, {
      steps: 4,
    });
    await page.mouse.up();
    const corrThAfter = await page.$eval('.col-corr', (th) => th.getBoundingClientRect().width);
    const savedCols = await page.evaluate(
      () => JSON.parse(localStorage.getItem('mailapp-ui')).mailCols
    );
    assert(
      Math.abs(corrThBefore - corrThAfter - 60) < 15 && savedCols.corr > 0,
      `境界のドラッグで列幅を調整でき、保存される (前: ${Math.round(corrThBefore)}px → 後: ${Math.round(corrThAfter)}px, 保存値: ${savedCols.corr})`
    );

    // ダブルクリックで既定の幅に戻る
    await page.dblclick('#message-table .col-grip[data-col="corr"]');
    const resetCols = await page.evaluate(
      () => JSON.parse(localStorage.getItem('mailapp-ui')).mailCols
    );
    assert(resetCols.corr === undefined, 'ダブルクリックで列幅が既定に戻る');

    console.log('== 23. 生ヘッダーの表示 ==');
    await page.click('#list-items tr:has-text("ご確認お願いします")');
    await page.waitForSelector('#headers-btn', { timeout: 10000 });
    await page.click('#headers-btn');
    await page.waitForSelector('#headers-dialog[open]');
    await page.waitForFunction(
      () => (document.querySelector('#headers-text').textContent || '').includes('From:'),
      { timeout: 10000 }
    );
    const decodedHeaders = await page.textContent('#headers-text');
    assert(
      decodedHeaders.includes('Subject:') &&
        decodedHeaders.includes('To: testuser@example.com'),
      '生ヘッダー(From/To/Subject)が表示される'
    );
    assert(
      !/\n\r?\n[^:\n]+$/.test(decodedHeaders) && !decodedHeaders.includes('お世話になります'),
      'ヘッダーのみ表示され本文は含まれない'
    );
    assert(
      decodedHeaders.includes('ご確認お願いします') && decodedHeaders.includes('佐藤'),
      'エンコードされた日本語の件名・差出人が解読されて読める'
    );
    await page.uncheck('#headers-decode');
    const rawHeaders = await page.textContent('#headers-text');
    assert(
      rawHeaders.includes('=?UTF-8?B?') && !rawHeaders.includes('ご確認お願いします'),
      'チェックを外すと生のエンコードのまま表示される'
    );
    await page.check('#headers-decode');
    const emlHref = await page.$eval('#headers-eml', (a) => a.getAttribute('href'));
    const emlResp = await fetch(`http://localhost:${APP_PORT}${emlHref}`);
    const emlBody = await emlResp.text();
    assert(
      emlResp.status === 200 &&
        (emlResp.headers.get('content-type') || '').includes('message/rfc822') &&
        emlBody.includes('Subject:'),
      'メール全体を .eml でダウンロードできる'
    );
    await page.click('#headers-dialog .cancel');

    console.log('== 24. フォルダツリー保持・右クリック一括既読・HTMLメールの高さ ==');
    // アカウントを切り替えても前のアカウントのツリーは開いたまま
    await openAccount(page, 'テスト 太郎');
    await page.waitForSelector('#folder-pane .folder:has-text("送信済み")', { timeout: 10000 });
    await openAccount(page, 'GMOテスト');
    // GMOテストの受信トレイが開く(=フォルダ行が2アカウント分になる)まで待つ
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('#folder-pane .folder')].filter((f) =>
          f.textContent.includes('受信トレイ')
        ).length >= 2,
      { timeout: 10000 }
    );
    const taroFoldersStillOpen = await page.$('#folder-pane .folder:has-text("送信済み")');
    assert(
      Boolean(taroFoldersStillOpen),
      '別のアカウントを開いても前のアカウントのフォルダツリーは開いたまま'
    );
    // ▸/▾ で選択を変えずに開閉できる(太郎のツリーの分だけフォルダ数が減る)
    const foldersBothOpen = await page.$$eval('#folder-pane .folder', (els) => els.length);
    await page.click('#folder-pane .account-row:has-text("テスト 太郎") .twisty');
    await page.waitForFunction(
      (n) => document.querySelectorAll('#folder-pane .folder').length < n,
      foldersBothOpen,
      { timeout: 5000 }
    );
    assert(true, '▾ をクリックするとツリーを折りたためる');
    await page.click('#folder-pane .account-row:has-text("テスト 太郎") .twisty');
    await page.waitForFunction(
      (n) => document.querySelectorAll('#folder-pane .folder').length === n,
      foldersBothOpen,
      { timeout: 5000 }
    );
    assert(true, '▸ をクリックするとツリーが再び開く(選択は変わらない)');

    // フォルダ右クリック → まとめて既読
    await imapCheck(async (client) => {
      const raw = [
        'From: unread1@example.com',
        'To: testuser@example.com',
        'Subject: Unread one',
        `Date: ${new Date().toUTCString()}`,
        '',
        'unread body',
      ].join('\r\n');
      await client.append('INBOX', raw);
      await client.append(
        'INBOX',
        raw.replace('Unread one', 'Unread two').replace('unread1', 'unread2')
      );
    });
    await page.click('#folder-pane .folder:has-text("受信トレイ") >> nth=0', {
      button: 'right',
    });
    await page.waitForSelector('#ctx-menu:not([hidden])');
    const ctxLabel = await page.textContent('#ctx-menu .ctx-item');
    assert(ctxLabel.includes('すべて既読'), '右クリックで一括既読メニューが出る');
    await page.click('#ctx-menu .ctx-item');
    await page.waitForFunction(
      () => document.querySelector('#toast')?.textContent.includes('既読'),
      { timeout: 15000 }
    );
    const unseenLeft = await imapCheck(async (client) => {
      const lock = await client.getMailboxLock('INBOX');
      try {
        return await client.search({ seen: false });
      } finally {
        lock.release();
      }
    });
    assert(
      (unseenLeft || []).length === 0,
      `右クリック→一括既読でサーバー上も全て既読になる (残: ${(unseenLeft || []).length})`
    );

    // HTMLメールが長くても最後まで表示される(iframe が中身の高さに追従)
    await imapCheck(async (client) => {
      const raw = [
        'From: tallmail@example.com',
        'To: testuser@example.com',
        'Subject: Tall HTML',
        `Date: ${new Date().toUTCString()}`,
        'Content-Type: text/html; charset=utf-8',
        '',
        '<html><body><div style="height:3000px;background:#eef">tall</div><p id="bottom">最後の行</p></body></html>',
      ].join('\r\n');
      await client.append('INBOX', raw, ['\\Seen']);
    });
    await openAccount(page, 'テスト 太郎');
    await page.waitForSelector('#list-items tr:has-text("Tall HTML")', { timeout: 10000 });
    await page.click('#list-items tr:has-text("Tall HTML")');
    const showBtn = await page
      .waitForSelector('#preview-pane .show-html-btn', { timeout: 5000 })
      .catch(() => null);
    if (showBtn) await showBtn.click();
    await page.waitForSelector('#preview-pane iframe', { timeout: 10000 });
    await page.waitForFunction(
      () => (document.querySelector('#preview-pane iframe')?.offsetHeight || 0) > 2500,
      { timeout: 10000 }
    );
    assert(true, '長いHTMLメールでも途中で切れず全体が表示される');

    console.log('== 25. アドレス帳のタブ(個別/グループ)とグループ管理 ==');
    await page.click('.tab[data-view="abook"]');
    await page.waitForSelector('#abook-view:not([hidden])');
    await page.click('#abook-tab-contacts');
    await page.waitForSelector('#abook-side .box:has-text("すべての連絡先")');
    const groupBoxInContacts = await page.$('#abook-side-boxes .box:has-text("院内")');
    assert(!groupBoxInContacts, '「個別」タブにはグループが並ばない(全連絡先の一覧)');

    await page.click('#abook-tab-groups');
    await page.waitForSelector('#abook-side .box:has-text("院内")');
    await page.click('#abook-side .box:has-text("院内")');
    await page.waitForFunction(
      () => !document.querySelector('#group-addbar').hidden,
      { timeout: 5000 }
    );
    const addbarLabel = await page.textContent('#group-addbar-label');
    assert(
      addbarLabel.includes('院内'),
      `グループタブで選択中のグループが表示される (実際: ${addbarLabel})`
    );

    // メンバーの追加(入力 → ➕)
    const inGroupBefore = await page.$$eval(
      '#contact-items tr[data-contact-id]',
      (els) => els.length
    );
    await page.fill('#group-add-input', 'taro.yamada@example.jp');
    await page.click('#group-add-btn');
    await page.waitForSelector('#contact-items tr:has-text("山田 太郎")', { timeout: 5000 });
    const inGroupAfter = await page.$$eval(
      '#contact-items tr[data-contact-id]',
      (els) => els.length
    );
    assert(
      inGroupAfter === inGroupBefore + 1,
      `グループにメンバーを追加できる (${inGroupBefore} → ${inGroupAfter}人)`
    );

    // メンバーの削除(行の ➖)
    await page.click('#contact-items tr:has-text("山田 太郎") .group-remove');
    await page.waitForFunction(
      () =>
        ![...document.querySelectorAll('#contact-items tr')].some((tr) =>
          tr.textContent.includes('山田 太郎')
        ),
      { timeout: 5000 }
    );
    assert(true, '行の ➖ でグループから外せる(連絡先は残る)');

    // 新しいグループの作成
    await page.click('#abook-side-boxes .box.new-group');
    await page.waitForSelector('#group-dialog[open]');
    const delHidden = await page.$eval('#group-delete-btn', (el) => el.hidden);
    assert(delHidden, '新規作成では「解散」ボタンが出ない');
    await page.fill('#group-name', '外部');
    await page.check('#group-members .group-member-row:has-text("佐藤 花子") input');
    await page.click('#group-form button.primary');
    await page.waitForSelector('#abook-side .box:has-text("外部")', { timeout: 5000 });
    const newGroupLabel = await page.textContent('#group-addbar-label');
    assert(
      newGroupLabel.includes('外部') && newGroupLabel.includes('1'),
      `グループタブから新しいグループを作成できる (実際: ${newGroupLabel})`
    );

    // グループ編集のメンバー一覧を名前・アドレスの先頭一致で絞り込める
    await page.click('#group-addbar-edit');
    await page.waitForSelector('#group-dialog[open]');
    const memberVisible = () =>
      page.$$eval('#group-members .group-member-row:not([hidden])', (els) =>
        els.map((el) => el.textContent.trim())
      );
    const allRows = await memberVisible();
    await page.type('#group-member-search', '鈴');
    let visible = await memberVisible();
    assert(
      visible.some((t) => t.includes('鈴木 一郎')) &&
        visible.every((t) => t.includes('鈴木') || t.includes('佐藤 花子')),
      `名前の先頭一致で絞り込める (表示: ${visible.length} 件)`
    );
    await page.fill('#group-member-search', '');
    await page.type('#group-member-search', 'taro');
    visible = await memberVisible();
    assert(
      visible.some((t) => t.includes('taro.yamada@example.jp')),
      `メールアドレスの先頭一致でも絞り込める (表示: ${visible.length} 件)`
    );
    await page.fill('#group-member-search', '');
    await page.type('#group-member-search', 'example'); // 途中一致にはヒットしない
    visible = await memberVisible();
    assert(
      visible.every((t) => t.includes('佐藤 花子')),
      `先頭一致のみ(途中一致は出ない)。チェック済みメンバーは常に表示 (表示: ${visible.length} 件)`
    );
    await page.fill('#group-member-search', '');
    visible = await memberVisible();
    assert(visible.length === allRows.length, '検索を消すと全員に戻る');
    await page.click('#group-dialog .cancel');

    console.log('== 26. Shift/Ctrlクリックでの選択とグループ宛先 ==');
    await page.click('.tab[data-view="mail"]');
    await page.waitForSelector('#mail-view:not([hidden])');
    await page.waitForSelector('#list-items tr[data-uid]', { timeout: 10000 });
    // Ctrl+クリック: メールを開かずに選択をトグル
    await page.click('#list-items tr[data-uid] >> nth=0', { modifiers: ['Control'] });
    await page.click('#list-items tr[data-uid] >> nth=2', { modifiers: ['Control'] });
    await page.waitForSelector('#mail-bulkbar:not([hidden])');
    let selCount = await page.textContent('#mail-bulk-count');
    assert(selCount.startsWith('2 件'), `Ctrl+クリックで1件ずつ選択できる (実際: ${selCount})`);
    await page.click('#list-items tr[data-uid] >> nth=2', { modifiers: ['Control'] });
    selCount = await page.textContent('#mail-bulk-count');
    assert(selCount.startsWith('1 件'), `Ctrl+クリックで選択を外せる (実際: ${selCount})`);

    // Shift+クリック: 範囲選択(クリックした行が起点)
    await page.click('#list-items tr[data-uid] >> nth=0');
    await page.waitForSelector('#preview-pane .mail-header', { timeout: 10000 });
    await page.click('#list-items tr[data-uid] >> nth=3', { modifiers: ['Shift'] });
    selCount = await page.textContent('#mail-bulk-count');
    assert(selCount.startsWith('4 件'), `Shift+クリックで範囲選択できる (実際: ${selCount})`);
    const midChecked = await page.$eval(
      '#list-items tr[data-uid] >> nth=1',
      (tr) => tr.querySelector('td.sel input').checked
    );
    assert(midChecked, '範囲内の行にチェックが入る');

    // 宛先の補完候補にグループが出て、選ぶと全員に展開される
    const cw26 = await composeWin(() => page.click('#compose-btn'));
    await cw26.type('#compose-to', '院内');
    await cw26.waitForSelector('#to-suggest .ac-item:has-text("グループ全員")', {
      timeout: 5000,
    });
    await cw26.click('#to-suggest .ac-item:has-text("グループ全員")');
    const groupToVal = await cw26.evaluate(() => composeFieldValue('#compose-to'));
    assert(
      (groupToVal.match(/@/g) || []).length === 2,
      `補完でグループを選ぶと全員に展開される (実際: ${groupToVal})`
    );

    // グループ名を直接書いて送信してもメンバーに展開される
    const grpPre = smtpReceived.length;
    await cw26.fill('#compose-to', '');
    for (let i = 0; i < 3; i++) await cw26.keyboard.press('Backspace'); // チップを塊ごと削除
    const chipsCleared = await cw26.evaluate(() => composeFieldValue('#compose-to'));
    assert(chipsCleared === '', `Backspaceでチップを塊ごと削除できる (実際: "${chipsCleared}")`);
    await cw26.fill('#compose-to', '外部');
    await cw26.fill('#compose-subject', 'グループ宛テスト');
    await cw26.fill('#compose-text', 'グループ名を直接指定');
    await closeWin(cw26, () => cw26.click('#compose-form button.primary'));
    await page.waitForTimeout(500);
    assert(smtpReceived.length === grpPre + 1, 'グループ名だけの宛先でも送信できる');
    assert(
      smtpReceived[smtpReceived.length - 1].to.includes('hanako@example.jp'),
      'グループ名がメンバーのアドレスに展開されて届く'
    );

    console.log('== 27. 検索→全選択→一括削除(まとめて1コマンドで処理) ==');
    await imapCheck(async (client) => {
      for (let i = 1; i <= 8; i++) {
        await client.append(
          'INBOX',
          [
            `From: batch${i}@example.com`,
            'To: testuser@example.com',
            `Subject: BatchDel ${i}`,
            `Date: ${new Date().toUTCString()}`,
            '',
            `batch mail ${i}`,
          ].join('\r\n'),
          ['\\Seen']
        );
      }
    });
    await openAccount(page, 'テスト 太郎');
    await page.waitForSelector('#list-items tr:has-text("BatchDel")', { timeout: 10000 });
    await page.fill('#mail-search', 'BatchDel');
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr[data-uid]').length === 8,
      { timeout: 10000 }
    );
    await page.check('#mail-sel-all');
    await page.waitForSelector('#mail-bulkbar:not([hidden])');
    await page.click('#mail-bulk-delete');
    // 完了 = 一括操作バーが消える(削除中は「N 件を削除中…」表示のまま)
    await page.waitForFunction(() => document.querySelector('#mail-bulkbar').hidden, {
      timeout: 20000,
    });
    const rowsAfterDel = await page.$$eval('#list-items tr[data-uid]', (els) => els.length);
    assert(
      rowsAfterDel === 0,
      `検索結果の全選択→一括削除後、画面が固まらず選択も解除される (残り行: ${rowsAfterDel})`
    );
    const batchLeft = await imapCheck(async (client) => {
      const lock = await client.getMailboxLock('INBOX');
      try {
        let n = 0;
        for await (const m of client.fetch('1:*', { envelope: true })) {
          if ((m.envelope.subject || '').includes('BatchDel')) n++;
        }
        return n;
      } finally {
        lock.release();
      }
    });
    assert(batchLeft === 0, `一括削除がサーバーにも反映される (残: ${batchLeft})`);
    await page.fill('#mail-search', '');
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr[data-uid]').length > 0,
      { timeout: 10000 }
    );

    console.log('== 28. プレビューのヘッダーが狭いペインでも崩れない ==');
    // 縦3列(狭いプレビュー)でメールを開き、差出人名が潰れず・ボタンがはみ出さないこと
    const layoutNow = await page.evaluate(() => document.body.dataset.layout);
    if (layoutNow !== 'threecol') await page.click('#layout-btn');
    await page.click('#list-items tr[data-uid] >> nth=0');
    await page.waitForSelector('#preview-pane .mail-actions', { timeout: 10000 });
    const headerMetrics = await page.evaluate(() => {
      const pane = document.querySelector('#preview-pane');
      const meta = document.querySelector('#preview-pane .meta');
      const name = document.querySelector('#preview-pane .from-name');
      return {
        paneW: pane.clientWidth,
        scrollW: pane.scrollWidth,
        metaW: meta.getBoundingClientRect().width,
        nameH: name.getBoundingClientRect().height,
      };
    });
    assert(
      headerMetrics.metaW >= 150,
      `差出人・宛先の欄が潰れない (幅: ${Math.round(headerMetrics.metaW)}px)`
    );
    assert(
      headerMetrics.nameH < 45,
      `差出人名が縦書きにならない (高さ: ${Math.round(headerMetrics.nameH)}px)`
    );
    assert(
      headerMetrics.scrollW <= headerMetrics.paneW + 2,
      `操作ボタンが折り返され横にはみ出さない (${headerMetrics.scrollW} <= ${headerMetrics.paneW})`
    );
    await page.screenshot({ path: path.join(SHOT_DIR, '9-mail-header-narrow.png') });
    if (layoutNow !== 'threecol') await page.click('#layout-btn'); // 元に戻す

    console.log('== 29. 本文内のリンクを開ける ==');
    const linkUrl = `http://localhost:${APP_PORT}/manifest.json`;
    await imapCheck(async (client) => {
      const raw = [
        'From: linky@example.com',
        'To: testuser@example.com',
        'Subject: Link test text',
        `Date: ${new Date().toUTCString()}`,
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from(
          `資料はこちら: ${linkUrl} をご覧ください。\n連絡先: partner@example.co.jp まで。`,
          'utf8'
        ).toString('base64'),
      ].join('\r\n');
      await client.append('INBOX', raw, ['\\Seen']);
      const htmlRaw = [
        'From: linky2@example.com',
        'To: testuser@example.com',
        'Subject: Link test html',
        `Date: ${new Date().toUTCString()}`,
        'Content-Type: text/html; charset=utf-8',
        '',
        `<html><body><p>詳細は <a href="${linkUrl}">こちらのページ</a> へ。</p></body></html>`,
      ].join('\r\n');
      await client.append('INBOX', htmlRaw, ['\\Seen']);
    });
    await page.click('#refresh-btn');

    // テキストメール: URL がリンクになり、新しいタブで開く
    await page.waitForSelector('#list-items tr:has-text("Link test text")', { timeout: 10000 });
    await page.click('#list-items tr:has-text("Link test text")');
    await page.waitForSelector('#preview-pane .mail-body a', { timeout: 10000 });
    const textLinks = await page.$$eval('#preview-pane .mail-body a', (els) =>
      els.map((a) => a.textContent)
    );
    assert(
      textLinks.some((t) => t.includes('manifest.json')) &&
        textLinks.some((t) => t.includes('partner@example.co.jp')),
      `テキスト本文の URL・メールアドレスがリンクになる (実際: ${textLinks.length} 個)`
    );
    const urlTab = await popupFor(() =>
      page.click(`#preview-pane .mail-body a:has-text("manifest.json")`)
    );
    // noopener で開いた新しいタブは、作られた直後は about:blank のことがあるので移動先が決まるまで待つ
    await urlTab.waitForURL(/manifest\.json/, { timeout: 10000 }).catch(() => {});
    assert(urlTab.url().includes('manifest.json'), `URLリンクをクリックすると新しいタブで開く (実際: ${urlTab.url()})`);
    await urlTab.close();

    // メールアドレスのリンク → このアプリの作成ウィンドウが開く
    const mailtoWin = await composeWin(() =>
      page.click('#preview-pane .mail-body a:has-text("partner@example.co.jp")')
    );
    const mailtoTo = await mailtoWin.evaluate(() => composeFieldValue('#compose-to'));
    assert(
      mailtoTo === 'partner@example.co.jp',
      `メールアドレスをクリックすると作成画面が開く (宛先: ${mailtoTo})`
    );
    await closeWin(mailtoWin, () => mailtoWin.click('#compose-dialog .cancel'));

    // HTMLメール: サンドボックス内のリンクも新しいタブで開く
    await page.click('#list-items tr:has-text("Link test html")');
    const htmlShowBtn = await page
      .waitForSelector('#preview-pane .show-html-btn', { timeout: 5000 })
      .catch(() => null);
    if (htmlShowBtn) await htmlShowBtn.click();
    await page.waitForSelector('#preview-pane iframe', { timeout: 10000 });
    const linkFrame = await (await page.$('#preview-pane iframe')).contentFrame();
    await linkFrame.waitForSelector('a', { timeout: 5000 });
    const htmlTab = await popupFor(() => linkFrame.click('a'));
    await htmlTab.waitForURL(/manifest\.json/, { timeout: 10000 }).catch(() => {});
    assert(
      htmlTab.url().includes('manifest.json'),
      `HTMLメール内のリンクも新しいタブで開く(サンドボックスは維持) (実際: ${htmlTab.url()})`
    );
    await htmlTab.close();

    console.log('== 30. 新しいPCはログイン直後にアドレス帳が同期される(5分待たない) ==');
    // まず PC-A の最新の連絡先をサーバーへ確実に反映
    await fetch(`http://localhost:${APP_PORT}/api/sync/now`, { method: 'POST' });
    // 同期を無効化していない素の状態で新しいPC(E)を起動(定期同期は10分に設定して
    // 「アカウント登録直後の即時取り込み」だけで同期されることを確認する)
    const dataDirE = path.join(tmp, 'dataE');
    const homeDirE = path.join(tmp, 'homeE');
    fs.mkdirSync(dataDirE, { recursive: true });
    fs.mkdirSync(homeDirE, { recursive: true });
    appProcE = await startApp({
      PORT: '3994',
      DATA_DIR: dataDirE,
      HOME: homeDirE,
      NO_BROWSER: '1',
      SYNC_INTERVAL_MS: '600000',
    });
    const contactsBefore = await fetch('http://localhost:3994/api/contacts').then((r) => r.json());
    assert(contactsBefore.length === 0, '起動直後(ログイン前)は連絡先が空');
    await fetch('http://localhost:3994/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'テスト 太郎',
        email: USER,
        user: USER,
        pass: PASS,
        imap: { host: '127.0.0.1', port: IMAP_PORT, secure: false },
        smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
      }),
    });
    // アカウント登録直後の自動取り込み(数秒以内)を待つ
    let contactsAfter = [];
    for (let i = 0; i < 30; i++) {
      contactsAfter = await fetch('http://localhost:3994/api/contacts').then((r) => r.json());
      if (contactsAfter.length > 0) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert(
      contactsAfter.length > 0 &&
        contactsAfter.some((c) => c.email === 'hanako@example.jp'),
      `ログイン(アカウント登録)直後にアドレス帳が自動で降りてくる (実際: ${contactsAfter.length} 件)`
    );

    console.log('== 31. ↑↓キーで前後のメールをプレビュー ==');
    await page.click('.tab[data-view="mail"]');
    await page.waitForSelector('#list-items tr[data-uid]', { timeout: 10000 });
    const rowSubjects = await page.$$eval('#list-items tr[data-uid]', (els) =>
      els.map((el) => el.children[4].textContent.trim())
    );
    await page.click('#list-items tr[data-uid] >> nth=0');
    await page.waitForSelector('#preview-pane .mail-header', { timeout: 10000 });
    await page.keyboard.press('ArrowDown');
    await page.waitForFunction(
      (subj) => {
        const h = document.querySelector('#preview-pane .mail-header h2');
        const sel = document.querySelectorAll('#list-items tr[data-uid]')[1];
        return h && sel?.classList.contains('selected') && subj.includes(h.textContent.trim());
      },
      rowSubjects[1],
      { timeout: 10000 }
    );
    assert(true, '↓キーで次のメールが選択されプレビューされる');
    await page.keyboard.press('ArrowDown');
    await page.waitForFunction(
      () =>
        document
          .querySelectorAll('#list-items tr[data-uid]')[2]
          ?.classList.contains('selected'),
      { timeout: 10000 }
    );
    await page.keyboard.press('ArrowUp');
    await page.waitForFunction(
      (subj) => {
        const h = document.querySelector('#preview-pane .mail-header h2');
        const sel = document.querySelectorAll('#list-items tr[data-uid]')[1];
        return h && sel?.classList.contains('selected') && subj.includes(h.textContent.trim());
      },
      rowSubjects[1],
      { timeout: 10000 }
    );
    assert(true, '↑キーで前のメールに戻れる');
    // 検索欄の入力中はカーソルキーを奪わない
    await page.click('#mail-search');
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(300);
    const stillSecond = await page.$$eval('#list-items tr[data-uid]', (els) =>
      els.findIndex((el) => el.classList.contains('selected'))
    );
    assert(stillSecond === 1, '検索欄にフォーカス中は↓キーで選択が動かない');

    console.log('== 32. POP3アカウントにも送信済み・ゴミ箱(ローカル管理) ==');
    const cfgFinal = await fetch(`http://localhost:${APP_PORT}/api/config`).then((r) => r.json());
    const gmoAcc = cfgFinal.accounts.find((a) => a.email === POP_USER);
    const gmoBoxes = await fetch(
      `http://localhost:${APP_PORT}/api/mailboxes?account=${gmoAcc.id}`
    ).then((r) => r.json());
    assert(
      gmoBoxes.some((b) => b.specialUse === '\\Sent') &&
        gmoBoxes.some((b) => b.specialUse === '\\Trash'),
      `POP3アカウントにも送信済み・ゴミ箱フォルダが出る (実際: ${gmoBoxes.map((b) => b.name).join('/')})`
    );

    // 太郎のツリーを畳んで GMO のフォルダだけにする(同名フォルダの混同を避ける)
    await openAccount(page, 'GMOテスト');
    await page.waitForSelector('#list-items tr[data-uid]', { timeout: 15000 });
    if (await page.$('#folder-pane .folder:has-text("すべてのメール")')) {
      // (万一他のツリーが開いていても畳む)
    }
    await page.waitForTimeout(500); // フォルダペインの再描画が落ち着くのを待つ
    const taroExpanded = await page.$eval(
      '#folder-pane .account-row:has-text("テスト 太郎") .twisty',
      (el) => el.textContent.includes('▾')
    );
    if (taroExpanded) {
      await page.click('#folder-pane .account-row:has-text("テスト 太郎") .twisty');
    }
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('#folder-pane .folder')].filter((f) =>
          f.textContent.includes('送信済み')
        ).length === 1,
      { timeout: 5000 }
    );

    // POP3 アカウントから送信 → ローカルの「送信済み」に入る
    const cw32 = await composeWin(() => page.click('#compose-btn'));
    await cw32.selectOption('#compose-from', gmoAcc.id);
    await cw32.fill('#compose-to', 'bob@example.com');
    await cw32.fill('#compose-subject', 'POP3送信テスト');
    await cw32.fill('#compose-text', 'POP3からの送信本文です');
    await closeWin(cw32, () => cw32.click('#compose-form button.primary'));
    await page.click('#folder-pane .folder:has-text("送信済み")');
    await page.waitForSelector('#list-items tr:has-text("POP3送信テスト")', { timeout: 10000 });
    await page.click('#list-items tr:has-text("POP3送信テスト")');
    await page.waitForSelector('#preview-pane .mail-body', { timeout: 10000 });
    const popSentBody = await page.textContent('#preview-pane .mail-body');
    assert(
      popSentBody.includes('POP3からの送信本文です'),
      'POP3の送信メールがローカルの「送信済み」に残り、開ける'
    );

    // POP3 の削除はまずローカルのゴミ箱へ → ゴミ箱内で完全削除
    await page.click('#folder-pane .folder:has-text("受信トレイ") >> nth=0');
    await page.waitForSelector('#list-items tr[data-uid]', { timeout: 10000 });
    const popRowText = await page.textContent('#list-items tr[data-uid] >> nth=0');
    await page.click('#list-items tr[data-uid] >> nth=0');
    await page.waitForSelector('#delete-btn', { timeout: 10000 });
    await page.click('#delete-btn');
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr[data-uid]').length === 0,
      { timeout: 10000 }
    );
    await page.click('#folder-pane .folder:has-text("ゴミ箱")');
    // ゴミ箱には §15 で削除した分も含めて溜まっている
    await page.waitForSelector('#list-items tr:has-text("Server maintenance")', {
      timeout: 10000,
    });
    assert(true, `POP3の削除はローカルのゴミ箱へ移動する (${popRowText.trim().slice(0, 30)}…)`);
    // ゴミ箱を全選択して一括削除 = 完全削除
    await page.check('#mail-sel-all');
    await page.waitForSelector('#mail-bulkbar:not([hidden])');
    await page.click('#mail-bulk-delete');
    await page.waitForFunction(
      () => document.querySelector('#mail-bulkbar').hidden,
      null,
      { timeout: 15000 }
    );
    const trashLeft = await page.$$eval('#list-items tr[data-uid]', (els) => els.length);
    assert(trashLeft === 0, `ゴミ箱の中で削除すると完全に消える (残: ${trashLeft})`);
    const purgedIndex = JSON.parse(
      fs.readFileSync(path.join(tmp, 'data', 'pop3', gmoAcc.id, 'index.json'), 'utf8')
    );
    assert(
      Object.values(purgedIndex).every((m) => (m.folder || 'INBOX') !== 'Trash'),
      'ローカルの保存領域からも消えている'
    );

    console.log('== 33. 共通アカウントが別サーバーでも同期できる(全アカウント同期) ==');
    // 2つ目のIMAPサーバー(別プロバイダを模擬)を立てる
    const USER2 = 'user2@example.org';
    const PASS2 = 'pass2';
    imapServer2 = hoodiecrow({
      plugins: ['ID', 'SASL-IR', 'ENABLE', 'IDLE', 'SPECIAL-USE', 'NAMESPACE'],
      storage: { INBOX: { messages: [] }, '': { separator: '/', folders: { Sent: { 'special-use': '\\Sent' } } } },
      users: { [USER2]: { password: PASS2 } },
    });
    await new Promise((r) => imapServer2.listen(3141, '127.0.0.1', () => r()));
    // PC-A に2つ目のプロバイダのアカウントを追加 → 両方のサーバーへ設定が保存される
    const addU2 = await fetch(`http://localhost:${APP_PORT}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '別プロバイダ',
        email: USER2,
        user: USER2,
        pass: PASS2,
        imap: { host: '127.0.0.1', port: 3141, secure: false },
        smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
      }),
    }).then((r) => r.json());
    assert(addU2.ok === true, '2つ目のプロバイダのアカウントを追加できる');
    const syncA2 = await fetch(`http://localhost:${APP_PORT}/api/sync/now`, {
      method: 'POST',
    }).then((r) => r.json());
    assert(
      (syncA2.via || []).includes(USER2),
      `全アカウントのサーバー経由で同期される (実際: ${(syncA2.via || []).join(', ')})`
    );

    // PC-F: 2つ目のプロバイダのアカウント「だけ」を設定した新しいPC
    const dataDirF = path.join(tmp, 'dataF');
    const homeDirF = path.join(tmp, 'homeF');
    fs.mkdirSync(dataDirF, { recursive: true });
    fs.mkdirSync(homeDirF, { recursive: true });
    appProcF = await startApp({
      PORT: '3993',
      DATA_DIR: dataDirF,
      HOME: homeDirF,
      NO_BROWSER: '1',
      SYNC_INTERVAL_MS: '600000',
    });
    await fetch('http://localhost:3993/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '別プロバイダ',
        email: USER2,
        user: USER2,
        pass: PASS2,
        imap: { host: '127.0.0.1', port: 3141, secure: false },
        smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
      }),
    });
    let contactsF = [];
    for (let i = 0; i < 30; i++) {
      contactsF = await fetch('http://localhost:3993/api/contacts').then((r) => r.json());
      if (contactsF.length > 0) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert(
      contactsF.length > 0 && contactsF.some((c) => c.email === 'hanako@example.jp'),
      `共通アカウントが「最初のアカウント」でなくてもアドレス帳が同期される (実際: ${contactsF.length} 件)`
    );
    const cfgF = await fetch('http://localhost:3993/api/config').then((r) => r.json());
    assert(
      cfgF.accounts.some((a) => a.email === USER),
      '他のアカウント定義も別サーバー経由で降りてくる'
    );

    console.log('== 34. 署名を持たないPCの保存でサーバーの署名が消えない ==');
    // サーバー上のドキュメントを最新にしておく(署名・アドレス帳入り)
    await fetch(`http://localhost:${APP_PORT}/api/sync/now`, { method: 'POST' });
    // PC-G: 署名なしの新PC。取り込み前に保存(push)だけが走る状況を作る
    const dataDirG = path.join(tmp, 'dataG');
    fs.mkdirSync(dataDirG, { recursive: true });
    appProcG = await startApp({
      PORT: '3992',
      DATA_DIR: dataDirG,
      HOME: dataDirG,
      NO_BROWSER: '1',
      SYNC_DISABLED: '1', // 自動pullなし。ただしアカウント保存時のpushは走る
    });
    await fetch('http://localhost:3992/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'テスト 太郎',
        email: USER,
        user: USER,
        pass: PASS,
        imap: { host: '127.0.0.1', port: IMAP_PORT, secure: false },
        smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
      }),
    });
    await new Promise((r) => setTimeout(r, 3500)); // markSyncの遅延push(2秒)を待つ

    // PC-H: さらに新しいPC。サーバーのドキュメントから署名・アドレス帳が取れるか
    const dataDirH = path.join(tmp, 'dataH');
    fs.mkdirSync(dataDirH, { recursive: true });
    appProcH = await startApp({
      PORT: '3991',
      DATA_DIR: dataDirH,
      HOME: dataDirH,
      NO_BROWSER: '1',
      SYNC_INTERVAL_MS: '600000',
    });
    await fetch('http://localhost:3991/api/accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'テスト 太郎',
        email: USER,
        user: USER,
        pass: PASS,
        imap: { host: '127.0.0.1', port: IMAP_PORT, secure: false },
        smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
      }),
    });
    let sigH = '';
    let contactsH = [];
    for (let i = 0; i < 30; i++) {
      const cfgH = await fetch('http://localhost:3991/api/config').then((r) => r.json());
      sigH = cfgH.accounts.find((a) => a.email === USER)?.signature || '';
      contactsH = await fetch('http://localhost:3991/api/contacts').then((r) => r.json());
      if (sigH && contactsH.length) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert(
      sigH.includes('〇〇病院'),
      `署名なしPCの保存後でも、署名が新PCに同期される (実際: ${JSON.stringify(sigH.slice(0, 20))})`
    );
    assert(
      contactsH.length > 0,
      `アドレス帳もサーバー上で保持される (実際: ${contactsH.length} 件)`
    );

    console.log('== 35. 統合ビューのカスタマイズ(要返信・重要・未読・送信済み) ==');
    await page.click('.tab[data-view="mail"]');
    await page.waitForSelector('#mail-view:not([hidden])');
    // 既定では要返信のみ
    let smartRows = await page.$$eval('#folder-pane .smart-row', (els) =>
      els.map((el) => el.textContent.trim())
    );
    assert(
      smartRows.length === 1 && smartRows[0].includes('要返信'),
      `既定の統合ビューは要返信のみ (実際: ${smartRows.join(' / ')})`
    );
    // ⚙ から重要・未読・送信済みを追加
    await page.hover('#folder-pane .unified-row');
    await page.click('#folder-pane .unified-row .smart-cfg');
    await page.waitForSelector('#smartviews-dialog[open]');
    await page.check('#smartviews-list input[data-view="flagged"]');
    await page.check('#smartviews-list input[data-view="unread"]');
    await page.check('#smartviews-list input[data-view="sent"]');
    await page.click('#smartviews-dialog .cancel');
    smartRows = await page.$$eval('#folder-pane .smart-row', (els) =>
      els.map((el) => el.textContent.trim())
    );
    assert(smartRows.length === 4, `⚙で統合ビューを追加できる (実際: ${smartRows.join(' / ')})`);
    const savedSmart = await page.evaluate(
      () => JSON.parse(localStorage.getItem('mailapp-ui')).smartViews
    );
    assert(savedSmart.flagged && savedSmart.sent, '表示設定がこの端末に保存される');

    // 重要ビュー: ★を付けたメールが全アカウント横断で出る
    await openAccount(page, 'テスト 太郎');
    await page.waitForSelector('#list-items tr:has-text("Link test text")', { timeout: 10000 });
    await page.click('#list-items tr:has-text("Link test text") .mark-star');
    await page.waitForSelector('#list-items tr:has-text("Link test text") .mark-star.on', {
      timeout: 5000,
    });
    await page.click('#folder-pane .smart-row:has-text("重要")');
    await page.waitForSelector('#list-items tr:has-text("Link test text")', { timeout: 15000 });
    assert(true, '重要ビューに★付きメールが表示される');

    // 未読ビュー
    await imapCheck(async (client) => {
      const raw = [
        'From: smartunread@example.com',
        'To: testuser@example.com',
        'Subject: Smart unread test',
        `Date: ${new Date().toUTCString()}`,
        '',
        'unread for smart view',
      ].join('\r\n');
      await client.append('INBOX', raw);
    });
    await page.click('#folder-pane .smart-row:has-text("未読")');
    await page.waitForSelector('#list-items tr:has-text("Smart unread test")', {
      timeout: 15000,
    });
    assert(true, '未読ビューに未読メールが表示される');

    // 送信済みビュー: 全アカウントの送信済みが並び、開ける
    await page.click('#folder-pane .smart-row:has-text("送信済み")');
    await page.waitForSelector('#list-items tr:has-text("CC test")', { timeout: 15000 });
    const sentViewText = await page.textContent('#list-items');
    assert(
      sentViewText.includes('POP3送信テスト'),
      'POP3アカウントの送信済みもまとめて表示される'
    );
    await page.click('#list-items tr:has-text("CC test")');
    await page.waitForSelector('#preview-pane .mail-body', { timeout: 10000 });
    const sentBody = await page.textContent('#preview-pane .mail-body');
    assert(sentBody.includes('CCのテスト'), '送信済みビューからメールを開ける(フォルダを自動判別)');

    // ⚙で要返信を外せる
    await page.hover('#folder-pane .unified-row');
    await page.click('#folder-pane .unified-row .smart-cfg');
    await page.waitForSelector('#smartviews-dialog[open]');
    await page.uncheck('#smartviews-list input[data-view="needsReply"]');
    await page.click('#smartviews-dialog .cancel');
    const noNr = await page.$('#folder-pane .needsreply-row');
    assert(!noNr, '⚙で統合ビューを非表示にもできる');
    // 後続のためデフォルトに戻す
    await page.hover('#folder-pane .unified-row');
    await page.click('#folder-pane .unified-row .smart-cfg');
    await page.waitForSelector('#smartviews-dialog[open]');
    await page.check('#smartviews-list input[data-view="needsReply"]');
    await page.click('#smartviews-dialog .cancel');

    // 統合トレイの ▾/▸ で横断ビューを折りたためる
    await page.click('#folder-pane .unified-row .twisty');
    await page.waitForFunction(
      () => document.querySelectorAll('#folder-pane .smart-row').length === 0,
      null,
      { timeout: 5000 }
    );
    const collapsedSaved = await page.evaluate(
      () => JSON.parse(localStorage.getItem('mailapp-ui')).smartCollapsed
    );
    assert(collapsedSaved === true, '統合トレイの ▾ で横断ビューを折りたためる(状態は保存)');
    await page.click('#folder-pane .unified-row .twisty');
    await page.waitForSelector('#folder-pane .needsreply-row', { timeout: 5000 });
    assert(true, '▸ で再び開ける');

    console.log('== 36. カーソル移動のプレビュー追従・続きの自動読み込み ==');
    // ページングを試すため 60 通追加(合計 50 件超え)
    await imapCheck(async (client) => {
      for (let i = 1; i <= 60; i++) {
        await client.append(
          'INBOX',
          [
            `From: bulk${i}@example.com`,
            'To: testuser@example.com',
            `Subject: Bulk mail ${i}`,
            `Date: ${new Date(Date.now() - i * 60000).toUTCString()}`,
            '',
            `bulk body ${i}`,
          ].join('\r\n'),
          ['\\Seen']
        );
      }
    });
    await openAccount(page, 'テスト 太郎');
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr[data-uid]').length === 50,
      null,
      { timeout: 15000 }
    );

    // 矢印キーを連打しても、プレビューは最終的に「選択中の行」と一致する
    await page.click('#list-items tr[data-uid] >> nth=0');
    await page.waitForSelector('#preview-pane .mail-header h2', { timeout: 10000 });
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowDown');
    await page.waitForFunction(
      () => {
        const rows = document.querySelectorAll('#list-items tr[data-uid]');
        const sel = rows[4];
        const h2 = document.querySelector('#preview-pane .mail-header h2');
        return (
          sel &&
          sel.classList.contains('selected') &&
          h2 &&
          h2.textContent.trim() === sel._msg.subject
        );
      },
      null,
      { timeout: 10000 }
    );
    assert(true, '矢印キーを連打してもプレビューが選択中のメールと一致する');

    // 最下行付近で ↓ を押すと続きが自動で読み込まれる(スクロール不要)
    await page.click('#list-items tr[data-uid] >> nth=49');
    await page.waitForSelector('#preview-pane .mail-header', { timeout: 10000 });
    await page.keyboard.press('ArrowDown');
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr[data-uid]').length > 50,
      null,
      { timeout: 15000 }
    );
    assert(true, '一覧の最後で↓を押すと続きのメールが読み込まれる');
    const selStill = await page.$('#list-items tr.selected');
    assert(Boolean(selStill), '続きが読み込まれても選択表示が消えない');

    // 統合トレイでもスクロールで続きが読み込まれる
    await page.click('#folder-pane .unified-row');
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr[data-uid]').length === 50,
      null,
      { timeout: 20000 }
    );
    await page.$eval('#list-scroll', (el) => (el.scrollTop = el.scrollHeight));
    await page.waitForFunction(
      () => document.querySelectorAll('#list-items tr[data-uid]').length > 50,
      null,
      { timeout: 20000 }
    );
    assert(true, '統合トレイでもスクロールで続きが読み込まれる');

    console.log('== 37. 返信時、既知のアドレスは登録名で表示される ==');
    await fetch(`http://localhost:${APP_PORT}/api/contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'リンク 太郎', email: 'linky@example.com' }),
    });
    await page.evaluate(() => reloadContacts());
    await openAccount(page, 'テスト 太郎');
    await page.fill('#mail-search', 'Link test text');
    await page.waitForSelector('#list-items tr:has-text("Link test text")', { timeout: 10000 });
    await page.click('#list-items tr:has-text("Link test text")');
    await page.waitForSelector('#reply-btn', { timeout: 10000 });
    const cw37 = await composeWin(() => page.click('#reply-btn'));
    const namedTo = await cw37.evaluate(() => composeFieldValue('#compose-to'));
    assert(
      namedTo === 'リンク 太郎 <linky@example.com>',
      `返信の宛先が登録名付きで表示される (実際: ${namedTo})`
    );
    await closeWin(cw37, () => cw37.click('#compose-dialog .cancel'));
    await page.fill('#mail-search', '');

    console.log('== 38. 複数宛先(、区切りもOK)と複数ファイル添付 ==');
    // 「、」で区切って複数の宛先を指定 → 全員に届く
    const multiPre = smtpReceived.length;
    const cw38 = await composeWin(() => page.click('#compose-btn'));
    // 作成ウィンドウは横広レイアウトで、ダイアログ内に縦スクロールが出ない
    const composeMetrics = await cw38.$eval('#compose-dialog', (el) => ({
      width: el.getBoundingClientRect().width,
      scrollable: el.scrollHeight > el.clientHeight + 2,
    }));
    assert(
      composeMetrics.width >= 700 && !composeMetrics.scrollable,
      `作成画面が横広で縦スクロール不要 (幅: ${Math.round(composeMetrics.width)}px)`
    );
    await cw38.type('#compose-to', 'bob@example.com、hanako@example.jp');
    const normalizedTo = await cw38.evaluate(() => composeFieldValue('#compose-to'));
    assert(
      normalizedTo.includes(',') && !normalizedTo.includes('、'),
      `「、」区切りは自動でカンマに直る (実際: ${normalizedTo})`
    );
    await cw38.fill('#compose-subject', '複数宛先テスト');
    await cw38.fill('#compose-text', '複数の宛先に送ります');
    await closeWin(cw38, () => cw38.click('#compose-form button.primary'));
    await page.waitForTimeout(500);
    const multiMail = smtpReceived[smtpReceived.length - 1];
    assert(smtpReceived.length === multiPre + 1, '複数宛先のメールが送信される');
    assert(
      multiMail.to.includes('bob@example.com') && multiMail.to.includes('hanako@example.jp'),
      `宛先全員に届く (実際: ${multiMail.to.join(', ')})`
    );

    // 複数ファイルの添付 → 止まらずに送信され、全部届く
    const attPre = smtpReceived.length;
    const cw38b = await composeWin(() => page.click('#compose-btn'));
    await cw38b.fill('#compose-to', 'bob@example.com');
    await cw38b.fill('#compose-subject', '複数添付テスト');
    await cw38b.fill('#compose-text', '3つのファイルを添付します');
    await cw38b.setInputFiles('#compose-files', [
      { name: 'file1.txt', mimeType: 'text/plain', buffer: Buffer.alloc(100 * 1024, 'a') },
      { name: 'file2.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(200 * 1024, 'b') },
      { name: 'file3.png', mimeType: 'image/png', buffer: Buffer.alloc(150 * 1024, 'c') },
    ]);
    const chips38 = await cw38b.textContent('#compose-file-list');
    assert(
      chips38.includes('file1.txt') && chips38.includes('file3.png'),
      '3つの添付ファイルが選択される'
    );
    await closeWin(cw38b, () => cw38b.click('#compose-form button.primary'));
    await page.waitForTimeout(800);
    assert(smtpReceived.length === attPre + 1, '複数添付でも送信が止まらない');
    const attParsed38 = await simpleParser(smtpReceived[smtpReceived.length - 1].raw);
    assert(
      attParsed38.attachments.length === 3 &&
        attParsed38.attachments.reduce((s, a) => s + a.size, 0) > 400 * 1024,
      `3つの添付が全部届く (実際: ${attParsed38.attachments.length} 件)`
    );

    console.log('== 39. 宛先・CCの相手をまとめてアドレス帳に登録 ==');
    await page.fill('#mail-search', 'Team update');
    await page.waitForSelector('#list-items tr:has-text("Team update")', { timeout: 10000 });
    await page.click('#list-items tr:has-text("Team update")');
    await page.waitForSelector('#preview-pane .add-all-btn', { timeout: 10000 });
    await page.click('#preview-pane .add-all-btn');
    await page.waitForSelector('#bulk-contacts-dialog[open]');
    const bulkRows = await page.$$eval('#bulk-contacts-list .bulk-contact-row', (els) =>
      els.map((el) => el.dataset.email)
    );
    assert(
      bulkRows.length === 3 &&
        bulkRows.includes('leader@example.co.jp') &&
        bulkRows.includes('member@example.co.jp') &&
        bulkRows.includes('watcher@example.co.jp') &&
        !bulkRows.includes('testuser@example.com'),
      `差出人・宛先・CCの未登録の相手が並ぶ(自分は除外) (実際: ${bulkRows.join(', ')})`
    );
    // 名前を編集してから登録
    await page.fill(
      '#bulk-contacts-list .bulk-contact-row[data-email="member@example.co.jp"] .bc-name',
      '会議 メンバー'
    );
    await page.click('#bulk-contacts-save');
    await page.waitForFunction(() => !document.querySelector('#bulk-contacts-dialog[open]'), {
      timeout: 10000,
    });
    const bulkContacts = await fetch(`http://localhost:${APP_PORT}/api/contacts`).then((r) =>
      r.json()
    );
    const memberContact = bulkContacts.find((c) => c.email === 'member@example.co.jp');
    assert(
      memberContact?.name === '会議 メンバー' &&
        bulkContacts.some((c) => c.email === 'watcher@example.co.jp') &&
        bulkContacts.some((c) => c.email === 'leader@example.co.jp'),
      '3人まとめてアドレス帳に登録される(編集した名前も反映)'
    );
    // 全員登録済みになるとボタンは出ない
    await page.click('#list-items tr:has-text("Team update")');
    await page.waitForSelector('#preview-pane .mail-header', { timeout: 10000 });
    const addAllGone = await page.$('#preview-pane .add-all-btn');
    assert(!addAllGone, '全員登録済みのメールではボタンが出ない');
    await page.fill('#mail-search', '');

    console.log('== 40. 宛先チップ(既知の相手は色付きの塊・×で削除) ==');
    await page.fill('#mail-search', 'Link test text');
    await page.waitForSelector('#list-items tr:has-text("Link test text")', { timeout: 10000 });
    await page.click('#list-items tr:has-text("Link test text")');
    await page.waitForSelector('#reply-btn', { timeout: 10000 });
    const cw40 = await composeWin(() => page.click('#reply-btn'));
    // 既知の相手は色付きチップ(登録名入り)になる
    const knownChip = await cw40.$eval(
      '#compose-dialog .chips-input .chip-item.chip-known .chip-label',
      (el) => el.textContent
    );
    assert(
      knownChip === 'リンク 太郎 <linky@example.com>',
      `既知の宛先が色付きチップで表示される (実際: ${knownChip})`
    );
    // × でチップを塊ごと削除できる
    await cw40.click('#compose-dialog .chip-item .chip-x');
    const afterX = await cw40.evaluate(() => composeFieldValue('#compose-to'));
    assert(afterX === '', '× でチップを塊ごと削除できる');
    // 入力して Enter で確定するとチップになる(未知の相手はグレー)
    await cw40.type('#compose-to', 'newperson@example.org');
    await cw40.keyboard.press('Enter');
    const chipInfo = await cw40.$eval(
      '#compose-dialog .chips-input .chip-item',
      (el) => ({ text: el.textContent.replace('×', '').trim(), known: el.classList.contains('chip-known') })
    );
    assert(
      chipInfo.text === 'newperson@example.org' && !chipInfo.known,
      `Enterで確定するとチップになる(未知はグレー) (実際: ${JSON.stringify(chipInfo)})`
    );
    await closeWin(cw40, () => cw40.click('#compose-dialog .cancel'));
    await page.fill('#mail-search', '');
    for (const d of await fetch(`http://localhost:${APP_PORT}/api/drafts`).then((r) => r.json())) {
      await fetch(`http://localhost:${APP_PORT}/api/drafts/${d.id}`, { method: 'DELETE' });
    }

    console.log('== 41. アカウントの表示順を変更 ==');
    await page.click('#settings-btn');
    await page.waitForSelector('#settings-dialog[open]');
    const orderBefore = await page.$$eval('#account-list .acc .mail', (els) =>
      els.map((e) => e.textContent)
    );
    assert(orderBefore.length >= 2, `アカウントが複数ある (実際: ${orderBefore.length} 件)`);
    const upDisabled = await page.$eval('#account-list .acc .order-up', (el) => el.disabled);
    assert(upDisabled, '先頭のアカウントの▲は押せない(それ以上上がれない)');
    await page.click('#account-list .acc .order-down');
    await page.waitForFunction(
      (prev) => document.querySelector('#account-list .acc .mail')?.textContent !== prev,
      orderBefore[0],
      { timeout: 10000 }
    );
    const orderAfter = await page.$$eval('#account-list .acc .mail', (els) =>
      els.map((e) => e.textContent)
    );
    assert(
      orderAfter[0] === orderBefore[1] && orderAfter[1] === orderBefore[0],
      `▼で1番目と2番目のアカウントが入れ替わる (実際: ${orderAfter.join(', ')})`
    );
    const cfg41 = await httpJson(APP_PORT, '/api/config');
    assert(
      cfg41.accounts[0].email === orderAfter[0] && cfg41.accounts[1].email === orderAfter[1],
      '並び順がサーバー側に保存される(再起動しても維持)'
    );
    // 左のフォルダ一覧にも新しい並びで反映される
    const paneEmails = await page.$$eval('#folder-pane .account-row .label[title]', (els) =>
      els.map((e) => e.getAttribute('title'))
    );
    const paneOrder = paneEmails.filter((t) => orderAfter.includes(t));
    assert(
      paneOrder[0] === orderAfter[0] && paneOrder[1] === orderAfter[1],
      `左のフォルダ一覧にも並び順が反映される (実際: ${paneOrder.join(', ')})`
    );
    // 並び順は他のPCにも同期される
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    await httpJson(3998, '/api/sync/now', { method: 'POST' });
    const cfgB41 = await httpJson(3998, '/api/config');
    const bEmails41 = cfgB41.accounts.map((a) => a.email);
    const common41 = orderAfter.filter((e2) => bEmails41.includes(e2));
    assert(
      common41.length >= 2 &&
        common41.every(
          (e2, k) => k === 0 || bEmails41.indexOf(common41[k - 1]) < bEmails41.indexOf(e2)
        ),
      `並び順が他のPCにも同期される (PC-B: ${bEmails41.join(', ')})`
    );
    // ▲で元の並びに戻せる
    await page.click('#account-list .acc:nth-child(2) .order-up');
    await page.waitForFunction(
      (prev) => document.querySelector('#account-list .acc .mail')?.textContent === prev,
      orderBefore[0],
      { timeout: 10000 }
    );
    const orderRestored = await page.$$eval('#account-list .acc .mail', (els) =>
      els.map((e) => e.textContent)
    );
    assert(
      orderRestored[0] === orderBefore[0] && orderRestored[1] === orderBefore[1],
      `▲で元の並びに戻せる (実際: ${orderRestored.join(', ')})`
    );
    await page.click('#settings-dialog .cancel');

    console.log('== 42. 文字サイズ変更でも下に空白・はみ出しが出ない ==');
    for (const expected of [110, 125, 90, 100]) {
      await page.click('#font-btn');
      const zoomGap = await page.evaluate(() => {
        const r = document.getElementById('statusbar').getBoundingClientRect();
        return { zoom: state.ui.zoom, gap: window.innerHeight - r.bottom };
      });
      assert(
        zoomGap.zoom === expected && Math.abs(zoomGap.gap) < 3,
        `文字サイズ ${expected}% でステータスバーが画面の一番下に付く (ずれ: ${Math.round(zoomGap.gap)}px)`
      );
    }

    console.log('== 43. POP3の既読・★・↩が他のPCへ引き継がれる ==');
    // サーバーに新しいメールを追加 → PC-A で取り込んで既読にする
    pop3Messages.push({
      uid: 'gmo-sync-01',
      raw:
        'From: keiri@example-hosp.jp\r\nTo: popuser@example.com\r\n' +
        'Subject: Pop3 seen sync\r\nDate: Wed, 22 Jul 2026 09:00:00 +0900\r\n\r\n' +
        'Please sync my seen state.',
    });
    const popAccA = (await httpJson(APP_PORT, '/api/config')).accounts.find(
      (a) => a.email === POP_USER
    );
    const listA43 = await httpJson(
      APP_PORT,
      `/api/messages?account=${popAccA.id}&mailbox=INBOX`
    );
    const msgA43 = (listA43.messages || []).find((m) => m.subject === 'Pop3 seen sync');
    assert(Boolean(msgA43) && msgA43.seen === false, 'PC-A に新着のPOP3メールが未読で届く');
    await httpJson(APP_PORT, `/api/messages/${msgA43.uid}/flags?account=${popAccA.id}&mailbox=INBOX`, {
      method: 'POST',
      body: JSON.stringify({ seen: true, flagged: true }),
    });
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });

    // PC-B: 同じPOP3アカウントにパスワードを入れ、先に同期 → その後はじめて受信
    let popAccB = (await httpJson(3998, '/api/config')).accounts.find(
      (a) => a.email === POP_USER
    );
    if (popAccB) {
      await httpJson(3998, `/api/accounts/${popAccB.id}/password`, {
        method: 'POST',
        body: JSON.stringify({ pass: POP_PASS }),
      });
    } else {
      popAccB = (
        await httpJson(3998, '/api/accounts', {
          method: 'POST',
          body: JSON.stringify({
            name: 'GMOテストB',
            email: POP_USER,
            user: POP_USER,
            pass: POP_PASS,
            type: 'pop3',
            imap: { host: '127.0.0.1', port: POP3_PORT, secure: false },
            smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
          }),
        })
      ).account;
    }
    await httpJson(3998, '/api/sync/now', { method: 'POST' }); // まだ未受信の状態で同期
    const listB43 = await httpJson(3998, `/api/messages?account=${popAccB.id}&mailbox=INBOX`);
    const msgB43 = (listB43.messages || []).find((m) => m.subject === 'Pop3 seen sync');
    assert(
      Boolean(msgB43) && msgB43.seen === true && msgB43.flagged === true,
      `初回取り込みでも PC-A の既読・★が引き継がれる (実際: ${JSON.stringify({ seen: msgB43?.seen, flagged: msgB43?.flagged })})`
    );

    // 逆方向: PC-B で未読に戻す → PC-A にも反映(新しい変更が勝つ)
    await httpJson(3998, `/api/messages/${msgB43.uid}/flags?account=${popAccB.id}&mailbox=INBOX`, {
      method: 'POST',
      body: JSON.stringify({ seen: false }),
    });
    await httpJson(3998, '/api/sync/now', { method: 'POST' });
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    const listA43b = await httpJson(
      APP_PORT,
      `/api/messages?account=${popAccA.id}&mailbox=INBOX`
    );
    const msgA43b = (listA43b.messages || []).find((m) => m.subject === 'Pop3 seen sync');
    assert(
      Boolean(msgA43b) && msgA43b.seen === false,
      'PC-B で未読に戻すと PC-A でも未読になる(新しい変更が勝つ)'
    );

    console.log('== 44. パスワードの同期(共通アカウントの鍵で暗号化) ==');
    // PC-A の最新状態(全パスワード)をサーバーへ
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    // まっさらな新PC(I)を起動し、共通アカウントを1つだけパスワード付きで設定
    const dataDirI = path.join(tmp, 'dataI');
    const homeDirI = path.join(tmp, 'homeI');
    fs.mkdirSync(dataDirI, { recursive: true });
    fs.mkdirSync(homeDirI, { recursive: true });
    appProcI = await startApp({
      PORT: '3990',
      DATA_DIR: dataDirI,
      HOME: homeDirI,
      NO_BROWSER: '1',
      SYNC_DISABLED: '1',
    });
    await httpJson(3990, '/api/accounts', {
      method: 'POST',
      body: JSON.stringify({
        name: 'テスト 太郎',
        email: USER,
        user: USER,
        pass: PASS,
        imap: { host: '127.0.0.1', port: IMAP_PORT, secure: false },
        smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
      }),
    });
    await httpJson(3990, '/api/sync/now', { method: 'POST' });
    const cfgI = await httpJson(3990, '/api/config');
    const user2OnI = cfgI.accounts.find((a) => a.email === 'user2@example.org');
    const popOnI = cfgI.accounts.find((a) => a.email === POP_USER);
    const subOnI = cfgI.accounts.find((a) => a.email === 'sub@example.com');
    assert(
      Boolean(user2OnI) && user2OnI.hasPass === true,
      '他のIMAPアカウントのパスワードが同期される(復号できた)'
    );
    assert(
      Boolean(popOnI) && popOnI.hasPass === true,
      'POP3アカウントのパスワードも同期される'
    );
    assert(
      Boolean(subOnI) && subOnI.hasPass === false,
      'どのPCもパスワードを知らないアカウントは未設定のまま'
    );
    // 同期されたパスワードで実際に受信できる(POP3)
    const listI = await httpJson(3990, `/api/messages?account=${popOnI.id}&mailbox=INBOX`);
    assert(
      (listI.messages || []).some((m) => m.subject === 'Pop3 seen sync'),
      '同期されたパスワードで実際にメールを受信できる'
    );

    console.log('== 45. 作成ウィンドウの呼び戻しと書きかけの自動保存 ==');
    const cw45 = await composeWin(() => page.click('#compose-btn'));
    await cw45.fill('#compose-to', 'lost@example.jp');
    await cw45.fill('#compose-subject', '書きかけのまま見失ったメール');
    await cw45.fill('#compose-text', 'ここまで書いたところで他のアプリに移った');
    // 元の画面に「作成中」の呼び戻し表示が出る
    await page.waitForFunction(() => !document.querySelector('#compose-open[hidden]'), null, {
      timeout: 10000,
    });
    const indicator = await page.textContent('#compose-open');
    assert(
      indicator.includes('作成中のメール 1件'),
      `作成ウィンドウを開くと元の画面に呼び戻し表示が出る (実際: ${indicator})`
    );
    await page.click('#compose-open'); // クリックしても壊れない(前面に呼び戻す)
    assert(true, '呼び戻しをクリックしてもエラーにならない');
    // ウィンドウを閉じる前でも、書きかけが下書きに自動保存される
    const autoSaved = await cw45.evaluate(() => composeAutoSave());
    assert(autoSaved === true, '書きかけが下書きへ自動保存される');
    const drafts45 = await httpJson(APP_PORT, '/api/drafts');
    const lost = drafts45.find((d) => d.subject === '書きかけのまま見失ったメール');
    assert(
      Boolean(lost) && lost.text.includes('他のアプリに移った'),
      'ウィンドウを閉じていなくても内容が下書きに残っている'
    );
    // 二重に増えない(同じ下書きを更新する)
    await cw45.fill('#compose-text', '続きを書き足した');
    await cw45.evaluate(() => composeAutoSave());
    const drafts45b = await httpJson(APP_PORT, '/api/drafts');
    const sameSubject = drafts45b.filter(
      (d) => d.subject === '書きかけのまま見失ったメール'
    );
    assert(
      sameSubject.length === 1 && sameSubject[0].text.includes('続きを書き足した'),
      `自動保存を繰り返しても下書きは増えず上書きされる (実際: ${sameSubject.length}件)`
    );
    await closeWin(cw45, () => cw45.click('#compose-dialog .cancel'));
    await page.waitForFunction(() => Boolean(document.querySelector('#compose-open[hidden]')), null, {
      timeout: 15000,
    });
    assert(true, 'ウィンドウを閉じると呼び戻し表示も消える');
    for (const d of await httpJson(APP_PORT, '/api/drafts')) {
      await fetch(`http://localhost:${APP_PORT}/api/drafts/${d.id}`, { method: 'DELETE' });
    }

    console.log('== 46. 連絡先をメモ(勤務先など)でも検索できる ==');
    const contacts46 = await httpJson(APP_PORT, '/api/contacts');
    const target46 = contacts46.find((c) => c.email === 'hanako@example.jp');
    await httpJson(APP_PORT, `/api/contacts/${target46.id}`, {
      method: 'PUT',
      body: JSON.stringify({
        name: target46.name,
        email: target46.email,
        tags: target46.tags || [],
        memo: '山田メディカル株式会社 総務課',
      }),
    });
    await page.click('.tab[data-view="abook"]');
    await page.waitForSelector('#contact-items tr', { timeout: 10000 });
    await page.evaluate(async () => {
      await reloadContacts();
      renderContacts();
    });
    await page.fill('#contact-search', '山田メディカル');
    await page.waitForFunction(
      () => document.querySelectorAll('#contact-items tr[data-contact-id]').length === 1,
      null,
      { timeout: 10000 }
    );
    const memoHit = await page.textContent('#contact-items');
    assert(
      memoHit.includes(target46.name) && memoHit.includes('山田メディカル株式会社'),
      `氏名が分からなくてもメモ(勤務先)で連絡先を探せる (実際: ${memoHit.replace(/\s+/g, ' ').trim().slice(0, 60)})`
    );
    await page.fill('#contact-search', '');
    await page.click('.tab[data-view="mail"]');
    // メール作成の宛先補完でもメモがヒットする
    const cw46 = await composeWin(() => page.click('#compose-btn'));
    await cw46.click('#compose-to');
    await cw46.type('#compose-to', '山田メディカル');
    await cw46.waitForSelector('#to-suggest .ac-item', { timeout: 10000 });
    const acText46 = await cw46.textContent('#to-suggest');
    assert(
      acText46.includes('hanako@example.jp'),
      `宛先入力でも勤務先名から候補が出る (実際: ${acText46.replace(/\s+/g, ' ').trim().slice(0, 60)})`
    );
    await closeWin(cw46, () => cw46.click('#compose-dialog .cancel'));
    for (const d of await httpJson(APP_PORT, '/api/drafts')) {
      await fetch(`http://localhost:${APP_PORT}/api/drafts/${d.id}`, { method: 'DELETE' });
    }

    console.log('== 47. POP3アカウントの下書きフォルダ(他のPCとも共有) ==');
    const popAcc47 = (await httpJson(APP_PORT, '/api/config')).accounts.find(
      (a) => a.email === POP_USER
    );
    const draft47 = await httpJson(APP_PORT, '/api/drafts', {
      method: 'POST',
      body: JSON.stringify({
        account: popAcc47.id,
        to: 'renraku@example-hosp.jp',
        subject: '共有される下書き',
        text: '別のPCからも続きが書ける',
      }),
    });
    // POP3アカウントのツリーに「下書き」フォルダが出る
    await page.evaluate(async () => {
      await refreshBadges();
      const acc = state.accounts.find((a) => a.type === 'pop3');
      state.expandedAccs.add(acc.id);
      if (!state.foldersByAcc[acc.id]) {
        state.foldersByAcc[acc.id] = await api(`/api/mailboxes?account=${acc.id}`);
      }
      renderFolderPane();
    });
    // IMAP アカウントのサーバー上の「下書き」フォルダと区別し、POP3 の下書き(共有)を選ぶ
    const popDraftsSel = '#folder-pane .folder[title*="他のPCとも共有"]';
    await page.waitForSelector(popDraftsSel, { timeout: 10000 });
    await page.click(popDraftsSel);
    await page.waitForSelector('#drafts-dialog[open]', { timeout: 5000 });
    const title47 = await page.textContent('#drafts-title');
    const rows47 = await page.textContent('#drafts-items');
    assert(
      title47.includes('GMOテスト') && rows47.includes('共有される下書き'),
      `POP3アカウントの下書きフォルダにそのアカウント分だけ表示される (実際: ${title47})`
    );
    await page.click('#drafts-dialog .cancel');

    // 他のPCへ共有される
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    await httpJson(3998, '/api/sync/now', { method: 'POST' });
    const popAccB47 = (await httpJson(3998, '/api/config')).accounts.find(
      (a) => a.email === POP_USER
    );
    const sharedB = (await httpJson(3998, '/api/drafts')).find(
      (d) => d.subject === '共有される下書き'
    );
    assert(
      Boolean(sharedB) &&
        sharedB.account === popAccB47.id &&
        sharedB.text.includes('別のPCからも'),
      'POP3アカウントの下書きが他のPCにも共有される'
    );

    // Gmail(IMAP)アカウントの下書きは共有しない(現状維持)
    const imapAcc47 = (await httpJson(APP_PORT, '/api/config')).accounts.find(
      (a) => a.email === USER
    );
    await httpJson(APP_PORT, '/api/drafts', {
      method: 'POST',
      body: JSON.stringify({
        account: imapAcc47.id,
        to: 'x@example.com',
        subject: 'IMAPの下書きは共有しない',
        text: 'このPCだけ',
      }),
    });
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    await httpJson(3998, '/api/sync/now', { method: 'POST' });
    const draftsB47 = await httpJson(3998, '/api/drafts');
    assert(
      !draftsB47.some((d) => d.subject === 'IMAPの下書きは共有しない'),
      'IMAPアカウントの下書きはこのPC内のまま(現状維持)'
    );

    // 他のPCで削除すると、こちらでも消える(同期で復活しない)
    await fetch(`http://localhost:3998/api/drafts/${sharedB.id}`, { method: 'DELETE' });
    await httpJson(3998, '/api/sync/now', { method: 'POST' });
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    const draftsA47 = await httpJson(APP_PORT, '/api/drafts');
    assert(
      !draftsA47.some((d) => d.id === draft47.id),
      '他のPCで削除した下書きはこのPCでも消える(復活しない)'
    );
    for (const d of draftsA47) {
      await fetch(`http://localhost:${APP_PORT}/api/drafts/${d.id}`, { method: 'DELETE' });
    }

    console.log('== 48. 一覧の高速化(見出しキャッシュ・前回内容の即時表示) ==');
    const acc48 = (await httpJson(APP_PORT, '/api/config')).accounts.find(
      (a) => a.email === USER
    );
    const url48 = `/api/messages?account=${acc48.id}&mailbox=INBOX`;
    const first48 = await httpJson(APP_PORT, url48);
    const second48 = await httpJson(APP_PORT, url48);
    assert(
      first48.messages.length > 0 &&
        JSON.stringify(first48.messages) === JSON.stringify(second48.messages),
      `2回目もまったく同じ一覧が返る (実際: ${first48.messages.length}件)`
    );
    // 既読・未読はキャッシュせず毎回サーバーから取り直す
    const target48 = second48.messages.find((m) => m.seen);
    await httpJson(
      APP_PORT,
      `/api/messages/${target48.uid}/flags?account=${acc48.id}&mailbox=INBOX`,
      { method: 'POST', body: JSON.stringify({ seen: false }) }
    );
    const third48 = await httpJson(APP_PORT, url48);
    assert(
      third48.messages.find((m) => m.uid === target48.uid)?.seen === false,
      '既読・未読の変化はキャッシュに邪魔されず反映される'
    );
    await httpJson(
      APP_PORT,
      `/api/messages/${target48.uid}/flags?account=${acc48.id}&mailbox=INBOX`,
      { method: 'POST', body: JSON.stringify({ seen: true }) }
    );
    // 新着メールはキャッシュがあっても出る
    await imapCheck(async (client) => {
      await client.append(
        'INBOX',
        [
          'From: newmail@example.com',
          `To: ${USER}`,
          'Subject: Cache freshness check',
          `Date: ${new Date().toUTCString()}`,
          '',
          'new arrival',
        ].join('\r\n'),
        ['\\Seen']
      );
    });
    const fourth48 = await httpJson(APP_PORT, url48);
    assert(
      fourth48.messages.some((m) => m.subject === 'Cache freshness check'),
      '新着メールはキャッシュがあっても一覧に出る'
    );
    // 画面側: 前回の一覧を保存し、次に開いたとき待たずに表示できる
    await openAccount(page, 'テスト 太郎');
    await page.waitForSelector('#list-items tr[data-uid]', { timeout: 15000 });
    const cached48 = await page.evaluate(() => {
      const saved = Boolean(localStorage.getItem(listCacheKey()));
      document.querySelector('#list-items').innerHTML = ''; // 一覧を空にしてから
      const ok = showCachedList(); // 通信せずに描けるか
      return {
        saved,
        ok,
        rows: document.querySelectorAll('#list-items tr[data-uid]').length,
        note: document.querySelector('#page-info').textContent,
      };
    });
    assert(
      cached48.saved && cached48.ok && cached48.rows > 0,
      `前回の一覧を保存し、通信を待たずに表示できる (実際: ${JSON.stringify(cached48)})`
    );
    assert(
      cached48.note.includes('最新を確認中'),
      `古い内容を出している間はその旨を表示する (実際: ${cached48.note})`
    );

    console.log('== 49. 添付付きメールは本文だけ先に開く ==');
    // 1MB の添付を持つメールを用意し、開いたときの通信量を測る
    const bigPayload = Buffer.alloc(1024 * 1024, 7).toString('base64');
    await imapCheck(async (client) => {
      await client.append(
        'INBOX',
        [
          'From: shiryou@example.co.jp',
          `To: ${USER}`,
          'Subject: Heavy attachment mail',
          `Date: ${new Date().toUTCString()}`,
          'MIME-Version: 1.0',
          'Content-Type: multipart/mixed; boundary="bndbig"',
          '',
          '--bndbig',
          'Content-Type: text/plain; charset=utf-8',
          'Content-Transfer-Encoding: base64',
          '',
          Buffer.from('資料を添付します。ご確認ください。', 'utf8').toString('base64'),
          '--bndbig',
          'Content-Type: application/pdf; name="omoi.pdf"',
          'Content-Disposition: attachment; filename="omoi.pdf"',
          'Content-Transfer-Encoding: base64',
          '',
          bigPayload,
          '--bndbig--',
          '',
        ].join('\r\n'),
        ['\\Seen']
      );
    });
    const listBig = await httpJson(
      APP_PORT,
      `/api/messages?account=${acc48.id}&mailbox=INBOX&q=Heavy%20attachment`
    );
    const bigMsg = listBig.messages.find((m) => m.subject === 'Heavy attachment mail');
    const openedBig = await httpJson(
      APP_PORT,
      `/api/messages/${bigMsg.uid}?account=${acc48.id}&mailbox=INBOX`
    );
    assert(
      openedBig.text.includes('資料を添付します') &&
        openedBig.attachments.length === 1 &&
        openedBig.attachments[0].filename === 'omoi.pdf',
      `本文と添付の情報が返る (実際: ${JSON.stringify(openedBig.attachments)})`
    );
    assert(
      openedBig.attachments[0].size > 900 * 1024 && openedBig.attachments[0].size < 1.2 * 1024 * 1024,
      `添付の大きさが正しく出る (実際: ${Math.round(openedBig.attachments[0].size / 1024)}KB)`
    );
    // 添付の実体は保存/プレビューのときに取りに行く
    const attBig = await fetch(
      `http://localhost:${APP_PORT}/api/messages/${bigMsg.uid}/attachment/0` +
        `?account=${acc48.id}&mailbox=INBOX`
    );
    const attBuf = Buffer.from(await attBig.arrayBuffer());
    assert(
      attBuf.length === 1024 * 1024 && attBuf.every((b) => b === 7),
      `添付は開いたときに正しく取得できる (実際: ${attBuf.length} bytes)`
    );

    console.log('== 50. ファイル名の無い添付も一覧に出て保存できる ==');
    // 転送メール(.eml が名前なしで添付されている形)とインライン画像
    await imapCheck(async (client) => {
      await client.append(
        'INBOX',
        [
          'From: tenso@example.co.jp',
          `To: ${USER}`,
          'Subject: Forwarded with eml',
          `Date: ${new Date().toUTCString()}`,
          'MIME-Version: 1.0',
          'Content-Type: multipart/mixed; boundary="FW"',
          '',
          '--FW',
          'Content-Type: text/plain; charset=utf-8',
          '',
          'forwarded mail attached',
          '--FW',
          'Content-Type: message/rfc822',
          '',
          'From: moto@example.co.jp',
          'To: tenso@example.co.jp',
          'Subject: original mail',
          '',
          'original body',
          '--FW',
          'Content-Type: image/png',
          'Content-ID: <sig1>',
          'Content-Transfer-Encoding: base64',
          '',
          Buffer.alloc(300, 5).toString('base64'),
          '--FW--',
          '',
        ].join('\r\n'),
        ['\\Seen']
      );
    });
    const listFw = await httpJson(
      APP_PORT,
      `/api/messages?account=${acc48.id}&mailbox=INBOX&q=Forwarded%20with%20eml`
    );
    const fwMsg = listFw.messages.find((m) => m.subject === 'Forwarded with eml');
    const openedFw = await httpJson(
      APP_PORT,
      `/api/messages/${fwMsg.uid}?account=${acc48.id}&mailbox=INBOX`
    );
    assert(
      openedFw.attachments.length === 2,
      `ファイル名の無い添付も一覧に出る (実際: ${JSON.stringify(openedFw.attachments.map((a) => a.filename))})`
    );
    assert(
      openedFw.attachments[0].filename.endsWith('.eml') &&
        openedFw.attachments[1].filename.endsWith('.png'),
      `種類に応じた名前が付く (実際: ${openedFw.attachments.map((a) => a.filename).join(', ')})`
    );
    for (let i = 0; i < openedFw.attachments.length; i++) {
      const r = await fetch(
        `http://localhost:${APP_PORT}/api/messages/${fwMsg.uid}/attachment/${i}` +
          `?account=${acc48.id}&mailbox=INBOX`
      );
      const body = Buffer.from(await r.arrayBuffer());
      assert(
        r.status === 200 &&
          body.length > 0 &&
          (r.headers.get('content-disposition') || '').startsWith('attachment;'),
        `名前の無い添付${i + 1}も保存できる (実際: ${r.status} / ${body.length} bytes)`
      );
      if (i === 0) {
        assert(
          body.toString('utf8').includes('Subject: original mail'),
          '添付されたメール(.eml)はヘッダーごと保存される'
        );
      }
    }

    console.log('== 51. 写真の添付はメール画面の中で開いて閉じられる ==');
    const png1x1 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    await imapCheck(async (client) => {
      await client.append(
        'INBOX',
        [
          'From: shashin@example.co.jp',
          `To: ${USER}`,
          'Subject: Photo mail',
          `Date: ${new Date().toUTCString()}`,
          'MIME-Version: 1.0',
          'Content-Type: multipart/mixed; boundary="PH"',
          '',
          '--PH',
          'Content-Type: text/plain; charset=utf-8',
          '',
          'photo attached',
          '--PH',
          'Content-Type: image/png; name="genba.png"',
          'Content-Disposition: attachment; filename="genba.png"',
          'Content-Transfer-Encoding: base64',
          '',
          png1x1,
          '--PH--',
          '',
        ].join('\r\n'),
        ['\\Seen']
      );
    });
    await page.fill('#mail-search', 'Photo mail');
    await page.waitForSelector('#list-items tr:has-text("Photo mail")', { timeout: 15000 });
    await page.click('#list-items tr:has-text("Photo mail")');
    await page.waitForSelector('#preview-pane .att-preview-btn', { timeout: 15000 });
    const imgBtnLabel = await page.textContent('#preview-pane .att-preview-btn');
    assert(imgBtnLabel.includes('表示'), `写真には「表示」ボタンが出る (実際: ${imgBtnLabel})`);
    await page.click('#preview-pane .att-preview-btn');
    await page.waitForSelector('#preview-pane .att-image', { timeout: 10000 });
    const imgInfo = await page.$eval('#preview-pane .att-image', (el) => ({
      w: el.naturalWidth,
      blob: el.src.startsWith('blob:'),
    }));
    const mailStillThere = Boolean(await page.$('#preview-pane .mail-header'));
    assert(
      imgInfo.w > 0 && imgInfo.blob && mailStillThere,
      `写真がメール画面の中に表示される(画面が切り替わらない) (実際: ${JSON.stringify(imgInfo)})`
    );
    await page.click('#preview-pane .att-preview-close');
    await page.waitForFunction(() => !document.querySelector('#preview-pane .att-image'), null, {
      timeout: 5000,
    });
    const backLabel = await page.textContent('#preview-pane .att-preview-btn');
    assert(
      Boolean(await page.$('#preview-pane .mail-header')) && backLabel.includes('表示'),
      '「✕ 閉じる」でメールの表示に戻れる'
    );
    await page.fill('#mail-search', '');

    console.log('== 52. 自分が送ったメールは「通信相手」に宛先が出る ==');
    // 自分宛BCCの送信控えが受信トレイに入っている状態を作る
    await imapCheck(async (client) => {
      await client.append(
        'INBOX',
        [
          `From: テスト 太郎 <${USER}>`,
          'To: アクアプラザ上田 <aquaplaza@example.ne.jp>',
          'Subject: Sent copy in inbox',
          `Date: ${new Date().toUTCString()}`,
          '',
          'BCCで自分にも届いた送信控え',
        ].join('\r\n'),
        ['\\Seen']
      );
    });
    await page.fill('#mail-search', 'Sent copy in inbox');
    await page.waitForSelector('#list-items tr:has-text("Sent copy in inbox")', {
      timeout: 15000,
    });
    const corrCell = await page.evaluate(() => {
      const tr = [...document.querySelectorAll('#list-items tr[data-uid]')].find((r) =>
        r.textContent.includes('Sent copy in inbox')
      );
      return { text: tr.children[5].textContent, title: tr.children[5].title };
    });
    assert(
      corrCell.text.includes('アクアプラザ上田') && !corrCell.text.includes('テスト 太郎'),
      `自分が差出人のメールは通信相手に宛先が出る (実際: ${corrCell.text})`
    );
    assert(
      corrCell.text.trim().startsWith('→'),
      `送った相手だと分かる印が付く (実際: ${corrCell.text})`
    );
    await page.fill('#mail-search', '');

    console.log('== 53. 下書きを開いて中身を確認してから削除できる ==');
    // 下書きを1件作る
    const cw53 = await composeWin(() => page.click('#compose-btn'));
    await cw53.fill('#compose-to', 'sute@example.jp');
    await cw53.fill('#compose-subject', '消すつもりの下書き');
    await cw53.fill('#compose-text', 'これは削除する下書きです');
    await closeWin(cw53, () => cw53.click('#compose-save-draft'));
    const drafts53 = await httpJson(APP_PORT, '/api/drafts');
    const doomed = drafts53.find((d) => d.subject === '消すつもりの下書き');
    assert(Boolean(doomed), '下書きが保存される');

    // 下書きを開く → 中身を確認 → その場で削除
    await page.evaluate(() => refreshBadges());
    await page.click('#folder-pane .drafts-row');
    await page.waitForSelector('#drafts-dialog[open]', { timeout: 5000 });
    const cw53b = await composeWin(() =>
      page.click('#drafts-items tr:has-text("消すつもりの下書き") .draft-open')
    );
    const bodyIn53 = await cw53b.inputValue('#compose-text');
    const discardLabel = await cw53b.textContent('#compose-discard');
    assert(
      bodyIn53.includes('これは削除する下書きです') && discardLabel.includes('下書きを削除'),
      `開くと中身が復元され、削除ボタンが出る (実際: ${discardLabel})`
    );
    cw53b.on('dialog', (d) => d.accept()); // 確認ダイアログはOK
    await closeWin(cw53b, () => cw53b.click('#compose-discard'));
    const drafts53b = await httpJson(APP_PORT, '/api/drafts');
    assert(
      !drafts53b.some((d) => d.id === doomed.id),
      `確認してから削除できる (残り: ${drafts53b.length}件)`
    );
    // 下書きに戻らないこと(閉じるときの自動保存が働かない)
    assert(
      !drafts53b.some((d) => d.subject === '消すつもりの下書き'),
      '削除した下書きが自動保存で復活しない'
    );

    console.log('== 54. パート取得に応じないサーバーでもメールが読める ==');
    // 本文だけを取りに行く FETCH に中身を返さないサーバーを間に挟んで再現する
    const meanPort = 3966;
    const meanProxy = net.createServer((client) => {
      const up = net.connect(IMAP_PORT, '127.0.0.1');
      let buf = '';
      client.on('data', (d) => {
        buf += d.toString('utf8');
        let i;
        while ((i = buf.indexOf('\r\n')) !== -1) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          // パート番号つきの取得だけ空で返す(メール全体の取得は通す)
          const m = line.match(/^(\S+)\s+UID FETCH \S+ \(UID RFC822\.SIZE BODY\.PEEK\[\d/i);
          if (m) {
            client.write(`${m[1]} OK FETCH completed\r\n`);
            continue;
          }
          up.write(line + '\r\n');
        }
      });
      up.on('data', (d) => client.write(d));
      up.on('end', () => client.end());
      client.on('error', () => {});
      up.on('error', () => {});
    });
    await new Promise((r) => meanProxy.listen(meanPort, '127.0.0.1', r));
    const meanDir = path.join(tmp, 'dataMean');
    fs.mkdirSync(meanDir, { recursive: true });
    const appMean = await startApp({
      PORT: '3965',
      DATA_DIR: meanDir,
      HOME: meanDir,
      NO_BROWSER: '1',
      SYNC_DISABLED: '1',
    });
    try {
      const accMean = await httpJson(3965, '/api/accounts', {
        method: 'POST',
        body: JSON.stringify({
          name: 'メールサーバー',
          email: USER,
          user: USER,
          pass: PASS,
          imap: { host: '127.0.0.1', port: meanPort, secure: false },
          smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
        }),
      });
      const listMean = await httpJson(
        3965,
        `/api/messages?account=${accMean.account.id}&mailbox=INBOX&q=Heavy%20attachment`
      );
      const target54 = listMean.messages.find((m) => m.subject === 'Heavy attachment mail');
      const openedMean = await httpJson(
        3965,
        `/api/messages/${target54.uid}?account=${accMean.account.id}&mailbox=INBOX`
      );
      assert(
        openedMean.text.includes('資料を添付します'),
        `パート取得に失敗しても本文が読める (実際: ${JSON.stringify((openedMean.text || openedMean.error || '').slice(0, 30))})`
      );
      assert(
        openedMean.attachments.length === 1,
        `添付の一覧も出る (実際: ${JSON.stringify(openedMean.attachments.map((a) => a.filename))})`
      );
      const attMean = await fetch(
        `http://localhost:3965/api/messages/${target54.uid}/attachment/0` +
          `?account=${accMean.account.id}&mailbox=INBOX`
      );
      const attMeanBuf = Buffer.from(await attMean.arrayBuffer());
      assert(
        attMean.status === 200 && attMeanBuf.length === 1024 * 1024,
        `添付もメール全体から取り出して保存できる (実際: ${attMean.status} / ${attMeanBuf.length} bytes)`
      );
    } finally {
      appMean.kill();
      meanProxy.close();
    }

    console.log('== 55. アイコンの二度押しでも固まらない ==');
    // すでに動いている状態でもう一度起動しても、エラーで止まらず、
    // 画面を開くだけで静かに終わること(先に動いている方は止まらない)
    const dupDir = path.join(tmp, 'dataDup');
    fs.mkdirSync(dupDir, { recursive: true });
    const dupStart = Date.now();
    const dup = spawn('node', [path.join(ROOT, 'server.js')], {
      env: {
        ...process.env,
        PORT: String(APP_PORT),
        DATA_DIR: dupDir,
        HOME: dupDir,
        NO_BROWSER: '1',
        SYNC_DISABLED: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let dupOut = '';
    dup.stdout.on('data', (d) => (dupOut += d));
    const dupCode = await new Promise((resolve) => {
      dup.on('exit', resolve);
      setTimeout(() => {
        dup.kill();
        resolve('timeout');
      }, 20000);
    });
    const dupMs = Date.now() - dupStart;
    assert(
      dupCode === 0 && dupOut.includes('すでに起動しています'),
      `2回目の起動は「すでに起動しています」で静かに終わる (終了コード: ${dupCode})`
    );
    assert(dupMs < 15000, `待たされずに終わる (実際: ${dupMs}ms)`);
    const aliveAfterDup = await httpJson(APP_PORT, '/api/config');
    assert(
      Array.isArray(aliveAfterDup.accounts),
      '先に動いているアプリは止まらない(二重起動で壊れない)'
    );

    // 起動口(アイコン・バッチが呼ぶ入口)も、すでに動いていれば静かに終わる
    const starter = spawn('node', [path.join(ROOT, 'scripts', 'start.js')], {
      env: {
        ...process.env,
        PORT: String(APP_PORT),
        NO_UPDATE: '1', // テストでは git pull を走らせない
        NO_BROWSER: '1',
        SYNC_DISABLED: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let startOut = '';
    starter.stdout.on('data', (d) => (startOut += d));
    const startCode = await new Promise((resolve) => {
      starter.on('exit', resolve);
      setTimeout(() => {
        starter.kill();
        resolve('timeout');
      }, 20000);
    });
    assert(
      startCode === 0 && /すでに起動しています|すでに画面が開いています/.test(startOut),
      `起動口も二度目は画面を開くだけで終わる (終了コード: ${startCode})`
    );

    console.log('== 56. 削除の「元に戻す」 ==');
    await imapCheck(async (client) => {
      await client.append(
        'INBOX',
        [
          'From: ayamari@example.co.jp',
          `To: ${USER}`,
          'Subject: UndoTarget mail',
          `Date: ${new Date().toUTCString()}`,
          '',
          '誤って削除しても戻せる',
        ].join('\r\n'),
        ['\\Seen']
      );
    });
    await page.fill('#mail-search', 'UndoTarget');
    await page.waitForSelector('#list-items tr:has-text("UndoTarget mail")', { timeout: 15000 });
    await page.evaluate(() => {
      window.undoDelayMs = 6000;
    });
    await page.click('#list-items tr:has-text("UndoTarget mail")');
    await page.waitForSelector('#delete-btn', { timeout: 10000 });
    await page.click('#delete-btn');
    await page.waitForFunction(
      () => !document.querySelector('#list-items tr[data-uid]'),
      null,
      { timeout: 5000 }
    );
    assert(true, '削除すると確認なしですぐ一覧から消える');
    const undoVisible = await page.evaluate(() => {
      const btn = document.querySelector('#toast .toast-action');
      return btn ? btn.textContent : '';
    });
    assert(undoVisible.includes('元に戻す'), `「元に戻す」ボタンが出る (実際: ${undoVisible})`);
    // 「元に戻す」が出ているあいだに別の知らせが来ても、ボタンは消えない(消えると取り消せなくなる)
    const kept56 = await page.evaluate(() => {
      toast('別の知らせ');
      const el = document.querySelector('#toast');
      return Boolean(el.querySelector('.toast-action')) && !/別の知らせ/.test(el.textContent);
    });
    assert(kept56, '「元に戻す」が出ているあいだは、ほかの知らせで上書きされない');
    const onServerDuringUndo = await imapCheck(async (client) => {
      const lock = await client.getMailboxLock('INBOX');
      try {
        return ((await client.search({ subject: 'UndoTarget' })) || []).length;
      } finally {
        lock.release();
      }
    });
    assert(onServerDuringUndo === 1, '猶予の間はサーバーからまだ消えていない');
    await page.click('#toast .toast-action');
    await page.waitForSelector('#list-items tr:has-text("UndoTarget mail")', { timeout: 10000 });
    assert(true, '「元に戻す」でメールが一覧に戻る');
    // 今度は取り消さずに、短い猶予で本当に削除されるのを確かめる
    await page.evaluate(() => {
      window.undoDelayMs = 700;
    });
    await page.click('#list-items tr:has-text("UndoTarget mail")');
    await page.waitForSelector('#delete-btn', { timeout: 10000 });
    await page.click('#delete-btn');
    await page.waitForFunction(
      () => !document.querySelector('#list-items tr[data-uid]'),
      null,
      { timeout: 5000 }
    );
    await page.waitForTimeout(2500);
    const onServerAfter = await imapCheck(async (client) => {
      const lock = await client.getMailboxLock('INBOX');
      try {
        return ((await client.search({ subject: 'UndoTarget' })) || []).length;
      } finally {
        lock.release();
      }
    });
    assert(onServerAfter === 0, '猶予が過ぎると実際に削除される(ゴミ箱へ)');
    await page.evaluate(() => {
      window.undoDelayMs = 0;
    });
    await page.fill('#mail-search', '');

    console.log('== 57. 全アカウント横断の検索 ==');
    // 2つのアカウントの受信トレイと、送信済みフォルダに同じ言葉のメールを用意
    await imapCheck(async (client) => {
      await client.append(
        'INBOX',
        [
          'From: a@example.co.jp',
          `To: ${USER}`,
          'Subject: CrossSearch alpha inbox1',
          `Date: ${new Date().toUTCString()}`,
          '',
          'first',
        ].join('\r\n'),
        ['\\Seen']
      );
      await client.append(
        'Sent',
        [
          `From: ${USER}`,
          'To: b@example.co.jp',
          'Subject: CrossSearch alpha sentbox',
          `Date: ${new Date().toUTCString()}`,
          '',
          'sent one',
        ].join('\r\n'),
        ['\\Seen']
      );
    });
    {
      const c2 = new ImapFlow({
        host: '127.0.0.1',
        port: 3141,
        secure: false,
        auth: { user: 'user2@example.org', pass: 'pass2' },
        logger: false,
      });
      await c2.connect();
      await c2.append(
        'INBOX',
        [
          'From: c@example.co.jp',
          'To: user2@example.org',
          'Subject: CrossSearch alpha inbox2',
          `Date: ${new Date().toUTCString()}`,
          '',
          'second account',
        ].join('\r\n'),
        ['\\Seen']
      );
      await c2.logout();
    }
    await page.selectOption('#search-scope', 'all');
    await page.fill('#mail-search', 'CrossSearch alpha');
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('#list-items tr[data-uid]')].filter((r) =>
          r.textContent.includes('CrossSearch alpha')
        ).length >= 3,
      null,
      { timeout: 20000 }
    );
    const crossInfo = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('#list-items tr[data-uid]')];
      return {
        subjects: rows.map((r) => r.children[4].textContent.trim()),
        accounts: [...new Set((state.loadedMessages || []).map((m) => m.account?.email))],
        mailboxes: [...new Set((state.loadedMessages || []).map((m) => m.mailbox))],
      };
    });
    assert(
      crossInfo.accounts.includes(USER) && crossInfo.accounts.includes('user2@example.org'),
      `複数アカウントの結果がまとめて出る (実際: ${crossInfo.accounts.join(', ')})`
    );
    assert(
      crossInfo.subjects.some((s) => s.includes('sentbox')),
      `送信済みフォルダのメールも見つかる (実際: ${crossInfo.subjects.join(' / ')})`
    );
    // 開けることも確認(アカウント・フォルダをまたいでも本文が出る)
    await page.click('#list-items tr:has-text("CrossSearch alpha inbox2")');
    await page.waitForSelector('#preview-pane .mail-header', { timeout: 15000 });
    const crossBody = await page.textContent('#preview-pane');
    assert(crossBody.includes('second account'), '横断検索の結果からメールを開ける');
    await page.selectOption('#search-scope', 'folder');
    await page.fill('#mail-search', '');

    console.log('== 58. 連絡先は1件ごとに同期される(同時編集・削除の伝播) ==');
    // PC-A と PC-B で別々の連絡先をほぼ同時に編集しても、両方の変更が残る
    const contactsA58 = await httpJson(APP_PORT, '/api/contacts');
    const hanako58 = contactsA58.find((c) => c.email === 'hanako@example.jp');
    await httpJson(APP_PORT, `/api/contacts/${hanako58.id}`, {
      method: 'PUT',
      body: JSON.stringify({ ...hanako58, memo: 'PC-Aで書いたメモ' }),
    });
    const contactsB58 = await httpJson(3998, '/api/contacts');
    const ichiroOnB = contactsB58.find((c) => c.email === 'ichiro@example.jp');
    await httpJson(3998, `/api/contacts/${ichiroOnB.id}`, {
      method: 'PUT',
      body: JSON.stringify({ ...ichiroOnB, name: '一郎(PC-B改名)' }),
    });
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    await httpJson(3998, '/api/sync/now', { method: 'POST' });
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    const afterA58 = await httpJson(APP_PORT, '/api/contacts');
    const afterB58 = await httpJson(3998, '/api/contacts');
    assert(
      afterA58.find((c) => c.email === 'hanako@example.jp')?.memo === 'PC-Aで書いたメモ' &&
        afterA58.find((c) => c.email === 'ichiro@example.jp')?.name === '一郎(PC-B改名)',
      'ほぼ同時の編集でも両方の変更が PC-A に残る'
    );
    assert(
      afterB58.find((c) => c.email === 'hanako@example.jp')?.memo === 'PC-Aで書いたメモ' &&
        afterB58.find((c) => c.email === 'ichiro@example.jp')?.name === '一郎(PC-B改名)',
      'ほぼ同時の編集でも両方の変更が PC-B に残る'
    );
    // 削除も全PCへ伝わる(以前は各PCで削除が必要だった)
    const delTarget58 = afterB58.find((c) => c.email === 'sync@example.com');
    if (delTarget58) {
      await fetch(`http://localhost:3998/api/contacts/${delTarget58.id}`, { method: 'DELETE' });
    }
    await httpJson(3998, '/api/sync/now', { method: 'POST' });
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    const afterDel58 = await httpJson(APP_PORT, '/api/contacts');
    assert(
      !afterDel58.some((c) => c.email === 'sync@example.com'),
      'PC-B で削除した連絡先が PC-A からも消える(削除の同期)'
    );

    console.log('== 59. アドレス帳のCSVエクスポート ==');
    const csvRes = await fetch(`http://localhost:${APP_PORT}/api/contacts/export.csv`);
    const csvBuf = Buffer.from(await csvRes.arrayBuffer());
    const csvText = csvBuf.toString('utf8').replace(/^\uFEFF/, '');
    assert(
      csvRes.status === 200 &&
        csvBuf[0] === 0xef &&
        csvBuf[1] === 0xbb &&
        csvBuf[2] === 0xbf &&
        csvText.startsWith('名前,メールアドレス,グループ,メモ') &&
        csvText.includes('hanako@example.jp') &&
        csvText.includes('PC-Aで書いたメモ'),
      `全連絡先がCSVで書き出される (${csvText.split('\n').length - 1}行)`
    );

    console.log('== 60. 文字サイズを大きくしても作成ウィンドウが収まる ==');
    // 文字サイズ125%にして作成ウィンドウを開き、送信ボタンまで画面内に収まることを確認
    await page.evaluate(() => {
      state.ui.zoom = 125;
      saveUi();
      applyTheme();
    });
    const cw60 = await composeWin(() => page.click('#compose-btn'));
    const fit60 = await cw60.evaluate(() => {
      // getBoundingClientRect は zoom 適用後の見た目の座標を返すので、そのまま窓の高さと比べられる
      const btn = document.querySelector('#compose-dialog button[type="submit"]');
      const r = btn.getBoundingClientRect();
      return {
        btnBottom: Math.round(r.bottom),
        winH: window.innerHeight,
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    assert(
      fit60.btnBottom <= fit60.winH,
      `125%でも送信ボタンが画面内に収まる (ボタン下端: ${fit60.btnBottom}px / 窓: ${fit60.winH}px)`
    );
    assert(
      fit60.overflowX <= 1,
      `125%でも横にはみ出さない (はみ出し: ${fit60.overflowX}px)`
    );
    await closeWin(cw60, () => cw60.click('#compose-dialog .cancel'));
    for (const d of await httpJson(APP_PORT, '/api/drafts')) {
      await fetch(`http://localhost:${APP_PORT}/api/drafts/${d.id}`, { method: 'DELETE' });
    }
    await page.evaluate(() => {
      state.ui.zoom = 100;
      saveUi();
      applyTheme();
    });

    console.log('== 61. 読んだ瞬間に未読バッジが減る ==');
    await imapCheck(async (client) => {
      await client.append(
        'INBOX',
        [
          'From: badge@example.co.jp',
          `To: ${USER}`,
          'Subject: BadgeTest 未読バッジ',
          `Date: ${new Date().toUTCString()}`,
          '',
          'unread badge test',
        ].join('\r\n')
      ); // \Seen を付けない=未読のまま
    });
    const badge61 = await page.evaluate(async () => {
      const acc = state.accounts.find((a) => a.type !== 'pop3' && a.hasPass);
      await selectAccount(acc.id);
      await refreshBadges();
      return { accId: acc.id, before: state.unreadCounts[acc.id] };
    });
    assert(badge61.before >= 1, `未読メールがバッジに数えられる (実際: ${badge61.before}件)`);
    // メールを開く(=既読)。3分ごとの自動更新を待たずにバッジが減ることを確かめる
    await page.click('#list-items tr:has-text("BadgeTest") >> nth=0');
    await page.waitForSelector('#preview-pane .mail-header', { timeout: 10000 });
    const after61 = await page.evaluate((accId) => state.unreadCounts[accId], badge61.accId);
    assert(
      after61 === badge61.before - 1,
      `開いた瞬間にバッジが減る(自動更新を待たない) (${badge61.before}→${after61})`
    );
    await page.click('#unread-btn');
    await page.waitForFunction(
      (arg) => state.unreadCounts[arg.accId] === arg.n,
      { accId: badge61.accId, n: badge61.before },
      { timeout: 10000 }
    );
    assert(true, '「未読にする」でバッジも即座に元に戻る');

    console.log('== 62. 本文が空で添付が重いメールも一瞬で開ける ==');
    // スキャナ・FAX複合機からのメールによくある「本文なし+重いPDF」を再現し、
    // 開くときに添付の分までダウンロードしていない(通信量が少ない)ことを確かめる
    const bigB64 = Buffer.alloc(1024 * 1024, 'A').toString('base64');
    await imapCheck(async (client) => {
      await client.append(
        'INBOX',
        [
          'From: scanner@example-hosp.jp',
          `To: ${USER}`,
          'Subject: EmptyBody scan',
          `Date: ${new Date().toUTCString()}`,
          'Content-Type: multipart/mixed; boundary="b62"',
          '',
          '--b62',
          'Content-Type: text/plain; charset=utf-8',
          '',
          '',
          '--b62',
          'Content-Type: application/pdf; name="scan.pdf"',
          'Content-Disposition: attachment; filename="scan.pdf"',
          'Content-Transfer-Encoding: base64',
          '',
          bigB64,
          '--b62--',
        ].join('\r\n'),
        ['\\Seen']
      );
    });
    // 通信量を数える中継サーバー越しに開く
    let bytes62 = 0;
    const countProxy = net.createServer((client) => {
      const up = net.connect(IMAP_PORT, '127.0.0.1');
      client.on('data', (d) => up.write(d));
      up.on('data', (d) => {
        bytes62 += d.length;
        client.write(d);
      });
      up.on('end', () => client.end());
      client.on('error', () => {});
      up.on('error', () => {});
    });
    await new Promise((r) => countProxy.listen(3964, '127.0.0.1', r));
    const cntDir = path.join(tmp, 'dataCount');
    fs.mkdirSync(cntDir, { recursive: true });
    const appCnt = await startApp({
      PORT: '3963',
      DATA_DIR: cntDir,
      HOME: cntDir,
      NO_BROWSER: '1',
      SYNC_DISABLED: '1',
    });
    try {
      const accCnt = await httpJson(3963, '/api/accounts', {
        method: 'POST',
        body: JSON.stringify({
          name: 'スキャナ確認',
          email: USER,
          user: USER,
          pass: PASS,
          imap: { host: '127.0.0.1', port: 3964, secure: false },
          smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
        }),
      });
      const listCnt = await httpJson(
        3963,
        `/api/messages?account=${accCnt.account.id}&mailbox=INBOX&q=EmptyBody`
      );
      const target62 = listCnt.messages.find((m) => m.subject === 'EmptyBody scan');
      const beforeBytes62 = bytes62;
      const opened62 = await httpJson(
        3963,
        `/api/messages/${target62.uid}?account=${accCnt.account.id}&mailbox=INBOX`
      );
      const usedBytes62 = bytes62 - beforeBytes62;
      assert(
        opened62.attachments.length === 1 && /scan\.pdf/.test(opened62.attachments[0].filename),
        `本文なしでも添付の一覧は出る (実際: ${JSON.stringify(opened62.attachments?.map((a) => a.filename))})`
      );
      assert(
        usedBytes62 < 200 * 1024,
        `開くときに添付(1MB)をダウンロードしない (通信量: ${Math.round(usedBytes62 / 1024)}KB)`
      );
      const att62 = await fetch(
        `http://localhost:3963/api/messages/${target62.uid}/attachment/0` +
          `?account=${accCnt.account.id}&mailbox=INBOX`
      );
      const att62Buf = Buffer.from(await att62.arrayBuffer());
      assert(
        att62.status === 200 && att62Buf.length === 1024 * 1024,
        `添付は必要になったときに取り出せる (実際: ${att62.status} / ${att62Buf.length} bytes)`
      );
    } finally {
      appCnt.kill();
      countProxy.close();
    }

    console.log('== 63. POP3の大量の積み残しで画面が待たされない ==');
    // サーバーに40通の未取り込みメールがある状態を作る。受信は「新しい30通だけ
    // すぐ」返し、残りは裏で取り込まれる(その間も画面の操作は待たされない)
    const popAcc63 = (await httpJson(APP_PORT, '/api/config')).accounts.find(
      (a) => a.email === POP_USER
    );
    const before63 = (
      await httpJson(APP_PORT, `/api/messages?account=${popAcc63.id}&mailbox=INBOX`)
    ).total;
    const unread63Base = (await httpJson(APP_PORT, '/api/unread-counts'))[popAcc63.id];
    for (let i = 1; i <= 40; i++) {
      pop3Messages.push({
        uid: `bulk63-${i}`,
        raw:
          'From: houkoku@example-hosp.jp\r\nTo: popuser@example.com\r\n' +
          `Subject: Backlog63 mail ${i}\r\n` +
          `Date: ${new Date(Date.UTC(2026, 6, 1, 0, i)).toUTCString()}\r\n\r\n` +
          `backlog body ${i}`,
      });
    }
    const list63 = await httpJson(APP_PORT, `/api/messages?account=${popAcc63.id}&mailbox=INBOX`);
    assert(
      list63.total === before63 + 30,
      `受信の応答は新しい30通だけをすぐ取り込んで返す (実際: +${list63.total - before63}通)`
    );
    assert(
      (list63.messages || []).some((m) => m.subject === 'Backlog63 mail 40'),
      '一番新しいメールが最初の取り込みに含まれる'
    );
    // 残り10通は裏で取り込まれる。受信を伴わない未読数(ローカルの索引を
    // 数えるだけ)で確かめる=裏取り込みそのものの動作確認になる
    const unread63Goal = unread63Base + 40; // 40通すべて未読で取り込まれるはず
    let unread63 = 0;
    for (let i = 0; i < 40 && unread63 < unread63Goal; i++) {
      unread63 = (await httpJson(APP_PORT, '/api/unread-counts'))[popAcc63.id];
      if (unread63 < unread63Goal) await new Promise((r) => setTimeout(r, 500));
    }
    assert(
      unread63 === unread63Goal,
      `積み残しも裏で全部取り込まれる (未読: ${unread63Base}→${unread63}通)`
    );

    console.log('== 64. アカウントの切り替えは待たされない ==');
    // 一度見たアカウントは、フォルダ構成も前回の一覧も端末が覚えている。
    // 切り替えた「瞬間」(サーバーの応答前)に両方描かれることを確かめる
    const swift64 = await page.evaluate(async () => {
      const pop = state.accounts.find((a) => a.type === 'pop3' && a.hasPass);
      const imap = state.accounts.find((a) => a.type !== 'pop3' && a.hasPass);
      await selectAccount(pop.id); // 一度見て覚えさせる
      await selectAccount(imap.id);
      const pending = selectAccount(pop.id); // 切り替え(まだ await しない)
      const rows = document.querySelectorAll('#list-items tr[data-uid]').length;
      const tree = [...document.querySelectorAll('#folder-pane .folder')].some(
        (el) => el.title === 'Sent'
      );
      const remembered = Boolean(JSON.parse(localStorage.getItem('mailapp-folders') || '{}')[pop.id]);
      await pending;
      return { rows, tree, remembered };
    });
    assert(
      swift64.rows > 0,
      `切り替えた瞬間に前回の一覧が出る(サーバーを待たない) (実際: ${swift64.rows}行)`
    );
    assert(swift64.tree, 'フォルダツリーも記憶からすぐ描かれる');
    assert(swift64.remembered, 'フォルダ構成は端末に保存され次回起動でも使われる');

    console.log('== 65. 応答しなくなった接続でも固まらない(自動で張り直す) ==');
    // スリープ復帰後などに起きる「繋がって見えるが返事が来ない」接続を、
    // 途中から沈黙する中継サーバーで再現する。詰まった接続は捨てられ、
    // 新しい接続でリクエストが成功することを確かめる
    const frozenSockets = [];
    const freezeProxy = net.createServer((client) => {
      const up = net.connect(IMAP_PORT, '127.0.0.1');
      const pair = { client, up };
      frozenSockets.push(pair);
      client.on('data', (d) => {
        if (!pair.frozen) up.write(d);
      });
      up.on('data', (d) => {
        if (!pair.frozen) client.write(d);
      });
      up.on('end', () => client.end());
      client.on('error', () => {});
      up.on('error', () => {});
    });
    await new Promise((r) => freezeProxy.listen(3961, '127.0.0.1', r));
    const hangDir = path.join(tmp, 'dataHang');
    fs.mkdirSync(hangDir, { recursive: true });
    const appHang = await startApp({
      PORT: '3962',
      DATA_DIR: hangDir,
      HOME: hangDir,
      NO_BROWSER: '1',
      SYNC_DISABLED: '1',
      IMAP_SOCKET_TIMEOUT: '3000', // テストを短くするため詰まり判定を早める
      IMAP_IDLE_CHECK_MS: '1000',
    });
    try {
      const accHang = await httpJson(3962, '/api/accounts', {
        method: 'POST',
        body: JSON.stringify({
          name: '回線確認',
          email: USER,
          user: USER,
          pass: PASS,
          imap: { host: '127.0.0.1', port: 3961, secure: false },
          smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
        }),
      });
      const ok65a = await httpJson(3962, `/api/messages?account=${accHang.account.id}&mailbox=INBOX`);
      assert(ok65a.total > 0, `中継サーバー経由で普通に受信できる (実際: ${ok65a.total}件)`);
      // 接続を凍結(以後この接続は一切応答しない。新しい接続は普通に通る)
      await new Promise((r) => setTimeout(r, 1200)); // 生存確認が働く放置時間を作る
      for (const p of frozenSockets) p.frozen = true;
      const t65 = Date.now();
      const ok65b = await httpJson(3962, `/api/messages?account=${accHang.account.id}&mailbox=INBOX`);
      const took65 = Date.now() - t65;
      assert(
        ok65b.total === ok65a.total && took65 < 15000,
        `詰まった接続を自動で捨てて新しい接続で応答する (${(took65 / 1000).toFixed(1)}秒)`
      );
    } finally {
      appHang.kill();
      freezeProxy.close();
      for (const p of frozenSockets) {
        p.client.destroy();
        p.up.destroy();
      }
    }

    console.log('== 66. AI生成: 件名が空なら件名も作る ==');
    const cw66 = await composeWin(() => page.click('#compose-btn'));
    await cw66.fill('#ai-instructions', '面会時間の変更のお知らせ');
    await cw66.click('#ai-generate-btn');
    await cw66.waitForFunction(
      () => document.querySelector('#compose-text').value.includes('お世話になっております'),
      { timeout: 10000 }
    );
    const subj66 = await cw66.inputValue('#compose-subject');
    const body66 = await cw66.inputValue('#compose-text');
    assert(subj66 === 'AIが考えた件名', `空の件名にAIの件名が入る (実際: ${JSON.stringify(subj66)})`);
    assert(!body66.includes('件名:'), '本文に「件名:」の行が混ざらない');
    // 件名を自分で入れてあるときは上書きしない
    await cw66.fill('#compose-subject', '自分で決めた件名');
    await cw66.click('#ai-generate-btn');
    await cw66.waitForFunction(
      () => document.querySelector('#ai-generate-btn').textContent.includes('下書きを生成'),
      { timeout: 10000 }
    );
    const subj66b = await cw66.inputValue('#compose-subject');
    assert(subj66b === '自分で決めた件名', '入力済みの件名は勝手に変えない');
    await closeWin(cw66, () => cw66.click('#compose-dialog .cancel'));
    for (const d of await httpJson(APP_PORT, '/api/drafts')) {
      await fetch(`http://localhost:${APP_PORT}/api/drafts/${d.id}`, { method: 'DELETE' });
    }

    console.log('== 67. 他のPCで付けた★が「受信」ですぐ取り込まれる ==');
    // PC-B が POP3 メールに★を付けて同期 → PC-A は「受信」ボタンで取り込む
    const popAccB67 = (await httpJson(3998, '/api/config')).accounts.find(
      (a) => a.email === POP_USER
    );
    const listB67 = await httpJson(3998, `/api/messages?account=${popAccB67.id}&mailbox=INBOX`);
    const targetB67 = listB67.messages.find((m) => m.subject === 'Backlog63 mail 40');
    await httpJson(3998, `/api/messages/${targetB67.uid}/flags?account=${popAccB67.id}&mailbox=INBOX`, {
      method: 'POST',
      body: JSON.stringify({ flagged: true, needsReply: true }),
    });
    await httpJson(3998, '/api/sync/now', { method: 'POST' });
    // PC-A: 画面の「受信」ボタン(同期も一緒に行う)
    await page.evaluate(() => {
      lastSyncNowAt = 0; // テスト用: 直前の同期による30秒の間引きを解除
    });
    await page.click('#refresh-btn');
    let flagged67 = null;
    for (let i = 0; i < 20; i++) {
      const listA67 = await httpJson(
        APP_PORT,
        `/api/messages?account=${popAcc63.id}&mailbox=INBOX`
      );
      flagged67 = listA67.messages.find((m) => m.subject === 'Backlog63 mail 40');
      if (flagged67?.flagged && flagged67?.needsReply) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert(
      Boolean(flagged67?.flagged && flagged67?.needsReply),
      '「受信」を押すと他のPCで付けた★・↩が取り込まれる'
    );

    console.log('== 68. 返信の冒頭に相手の宛名(企業名+氏名様)が入る ==');
    // 登録済みの相手: 名前とメモの組織名から宛名を組み立てる
    const contacts68 = await httpJson(APP_PORT, '/api/contacts');
    const hanako68 = contacts68.find((c) => c.email === 'hanako@example.jp');
    await httpJson(APP_PORT, `/api/contacts/${hanako68.id}`, {
      method: 'PUT',
      body: JSON.stringify({ ...hanako68, memo: '山田メディカル株式会社 総務課\n面会は水曜' }),
    });
    const encName68 = (s) => `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
    await imapCheck(async (client) => {
      await client.append(
        'INBOX',
        [
          `From: ${encName68('佐藤 花子')} <hanako@example.jp>`,
          `To: ${USER}`,
          'Subject: GreetTest one',
          `Date: ${new Date().toUTCString()}`,
          '',
          'greeting test 1',
        ].join('\r\n'),
        ['\\Seen']
      );
      await client.append(
        'INBOX',
        [
          `From: ${encName68('ミドリ商事 田中')} <midori@example.net>`,
          `To: ${USER}`,
          'Subject: GreetTest two',
          `Date: ${new Date().toUTCString()}`,
          '',
          'greeting test 2',
        ].join('\r\n'),
        ['\\Seen']
      );
    });
    await page.evaluate(async () => {
      await reloadContacts();
      const acc = state.accounts.find((a) => a.type !== 'pop3' && a.hasPass);
      await selectAccount(acc.id);
    });
    await page.waitForSelector('#list-items tr:has-text("GreetTest one")', { timeout: 10000 });
    await page.click('#list-items tr:has-text("GreetTest one")');
    await page.waitForSelector('#reply-btn', { timeout: 10000 });
    const cw68 = await composeWin(() => page.click('#reply-btn'));
    const body68 = await cw68.inputValue('#compose-text');
    assert(
      body68.startsWith('山田メディカル株式会社 総務課\n佐藤 花子様\n'),
      `登録済みの相手は「組織名+登録名様」で始まる (実際: ${JSON.stringify(body68.split('\n').slice(0, 2))})`
    );
    // AI生成でも宛名が指示に含まれる
    await cw68.click('#ai-generate-btn');
    await cw68.waitForFunction(
      () => document.querySelector('#ai-generate-btn').textContent.includes('下書きを生成'),
      { timeout: 10000 }
    );
    const lastReq68 = claudeRequests[claudeRequests.length - 1];
    assert(
      String(lastReq68.body.system).includes('佐藤 花子様'),
      'AI生成にも宛名(〇〇様で始める)が指示される'
    );
    await closeWin(cw68, () => cw68.click('#compose-dialog .cancel'));
    // 未登録の相手: 差出人の表示名をそのまま使う
    await page.click('#list-items tr:has-text("GreetTest two")');
    await page.waitForSelector('#reply-btn', { timeout: 10000 });
    const cw68b = await composeWin(() => page.click('#reply-btn'));
    const body68b = await cw68b.inputValue('#compose-text');
    assert(
      body68b.startsWith('ミドリ商事 田中様\n'),
      `未登録の相手は差出人の表示名+様で始まる (実際: ${JSON.stringify(body68b.split('\n')[0])})`
    );
    await closeWin(cw68b, () => cw68b.click('#compose-dialog .cancel'));
    for (const d of await httpJson(APP_PORT, '/api/drafts')) {
      await fetch(`http://localhost:${APP_PORT}/api/drafts/${d.id}`, { method: 'DELETE' });
    }

    console.log('== 69. 一覧の並べ替え(見出しクリック)と ★・↩ の絞り込み ==');
    await page.evaluate(async () => {
      const acc = state.accounts.find((a) => a.type !== 'pop3' && a.hasPass);
      await selectAccount(acc.id);
    });
    await page.waitForSelector('#list-items tr[data-uid]', { timeout: 10000 });
    const imapAcc69 = await page.evaluate(() => state.accountId);
    const list69 = await httpJson(APP_PORT, `/api/messages?account=${imapAcc69}&mailbox=INBOX`);
    const g1 = list69.messages.find((m) => m.subject === 'GreetTest one');
    const g2 = list69.messages.find((m) => m.subject === 'GreetTest two');
    await httpJson(APP_PORT, `/api/messages/${g2.uid}/flags?account=${imapAcc69}&mailbox=INBOX`, {
      method: 'POST',
      body: JSON.stringify({ flagged: true }),
    });
    await httpJson(APP_PORT, `/api/messages/${g1.uid}/flags?account=${imapAcc69}&mailbox=INBOX`, {
      method: 'POST',
      body: JSON.stringify({ needsReply: true }),
    });
    // 画面の並びが件名順(ブラウザの日本語照合順)になっているかを確かめる
    const subjectOrder = (dir) =>
      page.$$eval(
        '#list-items tr[data-uid]',
        (els, d) => {
          const subs = els.map((el) => el._msg.subject || '');
          const ok = subs.every(
            (sv, i) => i === 0 || subs[i - 1].localeCompare(sv, 'ja') * (d === 'asc' ? 1 : -1) <= 0
          );
          return { n: subs.length, ok, first: subs[0] };
        },
        dir
      );
    // 件名で並べ替え: 1回目は昇順、2回目は降順
    await page.click('#th-subject');
    const asc69 = await subjectOrder('asc');
    assert(
      asc69.n > 2 && asc69.ok,
      `件名をクリックすると昇順になる (先頭: ${JSON.stringify(asc69.first)})`
    );
    assert((await page.textContent('#th-subject')).includes('▲'), '見出しに昇順の印(▲)が出る');
    await page.click('#th-subject');
    const desc69 = await subjectOrder('desc');
    assert(desc69.ok, `もう一度クリックすると降順になる (先頭: ${JSON.stringify(desc69.first)})`);
    // 日付に戻すと新しい順(既定)
    await page.click('#th-date');
    const dates69 = await page.$$eval('#list-items tr[data-uid]', (els) =>
      els.map((el) => new Date(el._msg.date).getTime())
    );
    assert(
      dates69.every((d, i) => i === 0 || dates69[i - 1] >= d) &&
        (await page.textContent('#th-date')).includes('▼'),
      '日付をクリックすると新しい順(▼)に戻る'
    );
    // ★の見出しで重要だけ、↩の見出しで要返信だけに絞り込む
    await page.click('#th-flagged');
    await page.waitForFunction(
      () => document.querySelector('#statusbar').textContent.includes('重要のみ'),
      null,
      { timeout: 10000 }
    );
    await page.waitForSelector('#list-items tr[data-uid]', { timeout: 10000 });
    const starRows = await page.$$eval('#list-items tr[data-uid]', (els) => ({
      n: els.length,
      allOn: els.every((el) => el.querySelector('.mark-star.on')),
      hasG2: els.some((el) => el.textContent.includes('GreetTest two')),
    }));
    assert(
      starRows.n > 0 && starRows.allOn && starRows.hasG2,
      `★をクリックすると重要マークのメールだけになる (${starRows.n}件)`
    );
    await page.click('#th-flagged'); // 解除
    await page.click('#th-reply');
    await page.waitForFunction(
      () => document.querySelector('#statusbar').textContent.includes('要返信のみ'),
      null,
      { timeout: 10000 }
    );
    await page.waitForSelector('#list-items tr[data-uid]', { timeout: 10000 });
    const replyRows = await page.$$eval('#list-items tr[data-uid]', (els) => ({
      n: els.length,
      allOn: els.every((el) => el.querySelector('.mark-reply.on')),
      hasG1: els.some((el) => el.textContent.includes('GreetTest one')),
    }));
    assert(
      replyRows.n > 0 && replyRows.allOn && replyRows.hasG1,
      `↩をクリックすると要返信のメールだけになる (${replyRows.n}件)`
    );
    await page.click('#th-reply'); // 解除
    await page.waitForFunction(
      () => !document.querySelector('#statusbar').textContent.includes('要返信のみ'),
      null,
      { timeout: 10000 }
    );
    // 並び順は起動中だけ: 件名順にしてから画面を開き直すと日付の新しい順に戻る
    await page.click('#th-subject');
    assert(
      (await page.evaluate(() => state.ui.sort.key)) === 'subject',
      '件名順に切り替えた状態を作る'
    );
    await page.reload();
    await page.waitForSelector('#list-items tr[data-uid]', { timeout: 15000 });
    const sortAfterReload = await page.evaluate(() => state.ui.sort);
    assert(
      sortAfterReload.key === 'date' && sortAfterReload.dir === 'desc' &&
        (await page.textContent('#th-date')).includes('▼'),
      `開き直すと既定の日付順(新しい順)に戻る (実際: ${JSON.stringify(sortAfterReload)})`
    );

    console.log('== 70. メール表示のアドレスを右クリック → アドレス帳の編集・登録 ==');
    await page.click('#th-date'); // 並びを既定に戻しておく(日付の新しい順)
    await page.click('#th-date');
    await page.waitForSelector('#list-items tr:has-text("GreetTest one")', { timeout: 10000 });
    await page.click('#list-items tr:has-text("GreetTest one")');
    await page.waitForSelector('#preview-pane .addr[data-email="hanako@example.jp"]', { timeout: 10000 });
    await page.click('#preview-pane .addr[data-email="hanako@example.jp"]', { button: 'right' });
    await page.waitForSelector('#ctx-menu:not([hidden])', { timeout: 5000 });
    const menu70 = await page.textContent('#ctx-menu');
    assert(menu70.includes('アドレス帳で編集'), `登録済みの相手は「アドレス帳で編集」が出る (実際: ${menu70.replace(/\s+/g, ' ').trim()})`);
    await page.click('#ctx-menu .ctx-item:has-text("アドレス帳で編集")');
    await page.waitForSelector('#contact-dialog[open]', { timeout: 5000 });
    assert(
      (await page.inputValue('#contact-email')) === 'hanako@example.jp' &&
        (await page.inputValue('#contact-name')) === '佐藤 花子',
      '登録内容が入った編集画面が開く'
    );
    await page.click('#contact-dialog .cancel');
    // 未登録の相手
    await page.click('#list-items tr:has-text("GreetTest two")');
    await page.waitForSelector('#preview-pane .addr[data-email="midori@example.net"]', { timeout: 10000 });
    await page.click('#preview-pane .addr[data-email="midori@example.net"]', { button: 'right' });
    await page.waitForSelector('#ctx-menu:not([hidden])', { timeout: 5000 });
    assert((await page.textContent('#ctx-menu')).includes('アドレス帳に登録'), '未登録の相手は「アドレス帳に登録」が出る');
    await page.click('#ctx-menu .ctx-item:has-text("アドレス帳に登録")');
    await page.waitForSelector('#contact-dialog[open]', { timeout: 5000 });
    assert(
      (await page.inputValue('#contact-email')) === 'midori@example.net' &&
        (await page.inputValue('#contact-name')) === 'ミドリ商事 田中',
      '名前とアドレスが入った登録画面が開く'
    );
    await page.click('#contact-dialog .cancel');

    console.log('== 71. サーバー上の下書き(Gmailなど)を編集・添付して送信 ==');
    // Gmail などで作った下書きは IMAP の「下書き」フォルダに入る。
    // 開いて「編集して送信」→ 添付を足して送れ、送信後は下書きが消える
    await imapCheck(async (client) => {
      await client.append(
        'Drafts',
        [
          `From: ${USER}`,
          'To: draftto@example.co.jp',
          'Subject: DraftEdit test',
          `Date: ${new Date().toUTCString()}`,
          'Content-Type: multipart/mixed; boundary="b71"',
          '',
          '--b71',
          'Content-Type: text/plain; charset=utf-8',
          '',
          'draft body here',
          '--b71',
          'Content-Type: text/plain; name="memo.txt"',
          'Content-Disposition: attachment; filename="memo.txt"',
          'Content-Transfer-Encoding: base64',
          '',
          Buffer.from('memo from gmail draft').toString('base64'),
          '--b71--',
        ].join('\r\n'),
        ['\\Draft']
      );
    });
    await page.evaluate(async () => {
      const acc = state.accounts.find((a) => a.type !== 'pop3' && a.hasPass);
      await selectAccount(acc.id); // フォルダ構成をサーバーから取り直す(Drafts が増えている)
    });
    await page.waitForSelector('#folder-pane .folder[title="Drafts"]', { timeout: 10000 });
    await page.click('#folder-pane .folder[title="Drafts"]');
    await page.waitForSelector('#list-items tr:has-text("DraftEdit test")', { timeout: 10000 });
    await page.click('#list-items tr:has-text("DraftEdit test")');
    await page.waitForSelector('#edit-draft-btn', { timeout: 10000 });
    assert(true, '下書きフォルダのメールに「編集して送信」ボタンが出る');
    const cw71 = await composeWin(() => page.click('#edit-draft-btn'));
    const to71 = await cw71.evaluate(() => composeFieldValue('#compose-to'));
    assert(
      to71.includes('draftto@example.co.jp') &&
        (await cw71.inputValue('#compose-subject')) === 'DraftEdit test' &&
        (await cw71.inputValue('#compose-text')).includes('draft body here'),
      '宛先・件名・本文が入った作成画面で開く'
    );
    await cw71.setInputFiles('#compose-files', {
      name: 'add.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('added attachment'),
    });
    const smtpBefore71 = smtpReceived.length;
    await closeWin(cw71, () => cw71.click('#compose-form button.primary'));
    for (let i = 0; i < 40 && smtpReceived.length === smtpBefore71; i++) {
      await new Promise((r) => setTimeout(r, 250));
    }
    assert(smtpReceived.length === smtpBefore71 + 1, '下書きから送信できる');
    const sent71 = await simpleParser(smtpReceived[smtpReceived.length - 1].raw);
    const attNames71 = (sent71.attachments || []).map((a) => a.filename).sort();
    assert(
      sent71.to.text.includes('draftto@example.co.jp') &&
        (sent71.text || '').includes('draft body here') &&
        JSON.stringify(attNames71) === JSON.stringify(['add.txt', 'memo.txt']),
      `元の添付と追加した添付の両方が付いて送られる (実際: ${JSON.stringify(attNames71)})`
    );
    let draftsLeft71 = -1;
    for (let i = 0; i < 20; i++) {
      draftsLeft71 = await imapCheck(async (client) => {
        const lock = await client.getMailboxLock('Drafts');
        try {
          return client.mailbox.exists;
        } finally {
          lock.release();
        }
      });
      if (draftsLeft71 === 0) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert(draftsLeft71 === 0, `送信した下書きはサーバーの下書きフォルダから消える (残り: ${draftsLeft71})`);

    console.log('== 72. 日本語の件名・添付が送信済みの控えにも正しく残る ==');
    // 以前は控えのヘッダーを自前で組み立てていたため、日本語の件名が
    // エンコードされずサーバー側で空になり、添付も控えに入っていなかった
    const cw72 = await composeWin(() => page.click('#compose-btn'));
    await cw72.fill('#compose-to', 'hikae@example.co.jp');
    await cw72.fill('#compose-text', '控えの確認です。'); // 本文を先に
    await cw72.fill('#compose-subject', '９月衛生委員会資料です。'); // 件名は後から
    await cw72.setInputFiles('#compose-files', {
      name: '資料.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('shiryo'),
    });
    const smtpBefore72 = smtpReceived.length;
    await closeWin(cw72, () => cw72.click('#compose-form button.primary'));
    for (let i = 0; i < 40 && smtpReceived.length === smtpBefore72; i++) {
      await new Promise((r) => setTimeout(r, 250));
    }
    const sent72 = await simpleParser(smtpReceived[smtpReceived.length - 1].raw);
    assert(sent72.subject === '９月衛生委員会資料です。', `相手に届くメールの件名が正しい (実際: ${JSON.stringify(sent72.subject)})`);
    const copy72 = await imapCheck(async (client) => {
      const lock = await client.getMailboxLock('Sent');
      try {
        // 直前に保存された控え(送信済みの最後の1通)を取り出す
        const last = client.mailbox.exists;
        if (!last) return null;
        const dl = await client.download(String(last), undefined);
        const chunks = [];
        for await (const c of dl.content) chunks.push(c);
        return simpleParser(Buffer.concat(chunks));
      } finally {
        lock.release();
      }
    });
    assert(
      copy72 && copy72.subject === '９月衛生委員会資料です。',
      `送信済みの控えでも日本語の件名が空にならない (実際: ${JSON.stringify(copy72?.subject)})`
    );
    assert(
      (copy72?.attachments || []).some((a) => a.filename === '資料.txt'),
      '控えにも添付が含まれる'
    );

    console.log('== 73. 件名が空のまま送ろうとすると、AIの提案を見てから決められる ==');
    const cw73 = await composeWin(() => page.click('#compose-btn'));
    await cw73.fill('#compose-to', 'blank@example.co.jp');
    await cw73.fill('#compose-text', '衛生委員会の資料について確認したく、ご連絡しました。');
    const smtpBefore73 = smtpReceived.length;
    await cw73.evaluate(() => {
      window.skipSubjectAi = false; // このテストでは AI の提案を使う
    });
    await cw73.click('#compose-form button.primary');
    await cw73.waitForSelector('#subject-dialog[open]', { timeout: 15000 });
    const proposal73 = await cw73.inputValue('#subject-proposal');
    assert(
      proposal73 === '衛生委員会資料の件についてのお尋ね' && smtpReceived.length === smtpBefore73,
      `件名が空だと、送る前にAIの提案した件名が示される (実際: ${JSON.stringify(proposal73)})`
    );
    await cw73.click('#subject-cancel');
    await new Promise((r) => setTimeout(r, 500));
    const stillOpen73 = await cw73.evaluate(
      () => document.querySelector('#compose-dialog').open && !document.querySelector('#subject-dialog').open
    );
    assert(stillOpen73 && smtpReceived.length === smtpBefore73, 'キャンセルすると送らずに作成画面に戻る');
    // もう一度送信 → 提案を書き換えて「この件名で送信」
    await cw73.click('#compose-form button.primary');
    await cw73.waitForSelector('#subject-dialog[open]', { timeout: 15000 });
    await cw73.fill('#subject-proposal', '衛生委員会資料の件(修正版)');
    await closeWin(cw73, () => cw73.click('#subject-send'));
    for (let i = 0; i < 40 && smtpReceived.length === smtpBefore73; i++) {
      await new Promise((r) => setTimeout(r, 250));
    }
    const sent73 = await simpleParser(smtpReceived[smtpReceived.length - 1].raw);
    assert(
      sent73.subject === '衛生委員会資料の件(修正版)',
      `確認画面で決めた件名で送信される (実際: ${JSON.stringify(sent73.subject)})`
    );

    console.log('== 74. Delete / Backspace キーで選択中のメールを削除 ==');
    await imapCheck(async (client) => {
      for (const n of [1, 2, 3]) {
        await client.append(
          'INBOX',
          [
            'From: keydel@example.co.jp',
            `To: ${USER}`,
            `Subject: KeyDelete ${n}`,
            `Date: ${new Date(Date.now() + n * 1000).toUTCString()}`,
            '',
            `key delete body ${n}`,
          ].join('\r\n'),
          ['\\Seen']
        );
      }
    });
    await page.evaluate(async () => {
      const acc = state.accounts.find((a) => a.type !== 'pop3' && a.hasPass);
      await selectAccount(acc.id);
    });
    await page.waitForSelector('#list-items tr:has-text("KeyDelete 3")', { timeout: 10000 });
    // 1通を選んで Delete → 消えて、次のメールが選択される
    await page.click('#list-items tr:has-text("KeyDelete 3")');
    await page.waitForSelector('#preview-pane .mail-header', { timeout: 10000 });
    await page.keyboard.press('Delete');
    await page.waitForFunction(
      (t) => ![...document.querySelectorAll('#list-items tr')].some((tr) => tr.textContent.includes(t)),
      'KeyDelete 3',
      { timeout: 10000 }
    );
    await page
      .waitForFunction(
        () => document.querySelector('#list-items tr.selected'),
        null,
        { timeout: 5000 }
      )
      .catch(() => {});
    const nextSel74 = await page.evaluate(
      () =>
        document.querySelector('#list-items tr.selected')?.textContent ||
        `(選択なし: ${[...document.querySelectorAll('#list-items tr[data-uid]')].slice(0, 3).map((r) => r.children[4]?.textContent.trim()).join(' | ')})`
    );
    assert(
      nextSel74.includes('KeyDelete 2'),
      `Delete で選択中のメールが消え、次のメールが選択される (実際: ${nextSel74.replace(/\s+/g, ' ').trim().slice(0, 40)})`
    );
    // 検索欄に文字を入れて Backspace しても、メールは消えない
    await page.fill('#mail-search', 'ab');
    await page.focus('#mail-search');
    await page.keyboard.press('Backspace');
    await new Promise((r) => setTimeout(r, 800));
    const stillThere74 = await page.evaluate(
      (t) => [...document.querySelectorAll('#list-items tr')].some((tr) => tr.textContent.includes(t)),
      'KeyDelete 2'
    );
    assert(stillThere74, '入力欄で Backspace を押してもメールは消えない');
    await page.fill('#mail-search', '');
    await page.waitForSelector('#list-items tr:has-text("KeyDelete 1")', { timeout: 10000 });
    // チェックで2通選んで Backspace → まとめて消える
    await page.check('#list-items tr:has-text("KeyDelete 1") input[type="checkbox"]');
    await page.check('#list-items tr:has-text("KeyDelete 2") input[type="checkbox"]');
    await page.focus('#list-scroll');
    await page.keyboard.press('Backspace');
    await page.waitForFunction(
      () =>
        ![...document.querySelectorAll('#list-items tr')].some(
          (tr) => tr.textContent.includes('KeyDelete 1') || tr.textContent.includes('KeyDelete 2')
        ),
      null,
      { timeout: 10000 }
    );
    assert(true, 'チェックで複数選んで Backspace を押すとまとめて削除される');

    console.log('== 75. Shift/Ctrl/チェックで複数選択 → Delete でまとめて削除 ==');
    await imapCheck(async (client) => {
      for (const n of [1, 2, 3, 4, 5]) {
        await client.append(
          'INBOX',
          [
            'From: multi@example.co.jp',
            `To: ${USER}`,
            `Subject: Multi ${n}`,
            `Date: ${new Date(Date.now() + 60000 + n * 1000).toUTCString()}`,
            '',
            `multi body ${n}`,
          ].join('\r\n'),
          ['\\Seen']
        );
      }
    });
    await page.evaluate(async () => {
      const acc = state.accounts.find((a) => a.type !== 'pop3' && a.hasPass);
      await selectAccount(acc.id);
    });
    await page.waitForSelector('#list-items tr:has-text("Multi 5")', { timeout: 10000 });
    const pickedCount = () => page.evaluate(() => state.selectedMsgs.size);
    // 起点をクリック → Shift+クリックで範囲選択(5,4,3 の3通)
    await page.click('#list-items tr:has-text("Multi 5")');
    await page.click('#list-items tr:has-text("Multi 3")', { modifiers: ['Shift'] });
    assert((await pickedCount()) === 3, `Shift+クリックで範囲選択できる (実際: ${await pickedCount()}通)`);
    // Ctrl+クリックで1通だけ外す(部分解除)
    await page.click('#list-items tr:has-text("Multi 4")', { modifiers: ['Control'] });
    assert((await pickedCount()) === 2, `Ctrl+クリックで一部を解除できる (実際: ${await pickedCount()}通)`);
    // チェックボックスで拾って足す
    await page.check('#list-items tr:has-text("Multi 1") input[type="checkbox"]');
    assert((await pickedCount()) === 3, `チェックで拾って追加できる (実際: ${await pickedCount()}通)`);
    const pickedRows = await page.$$eval('#list-items tr.picked', (els) => els.length);
    assert(pickedRows === 3, `選択中の行に色が付く (実際: ${pickedRows}行)`);
    // Delete でまとめて削除 → 5,3,1 が消え 4,2 が残る
    await page.focus('#list-scroll');
    await page.keyboard.press('Delete');
    await page.waitForFunction(
      () => {
        const subs = [...document.querySelectorAll('#list-items tr[data-uid]')].map((r) => r.textContent);
        return (
          !subs.some((t) => /Multi [531]\b/.test(t)) &&
          subs.some((t) => t.includes('Multi 4')) &&
          subs.some((t) => t.includes('Multi 2'))
        );
      },
      null,
      { timeout: 10000 }
    );
    assert(true, 'Delete で選択した3通だけがまとめて削除される');
    // Shift+↓ で範囲を伸ばす → Ctrl+A で全選択 → Esc で解除
    await page.click('#list-items tr:has-text("Multi 4")');
    await page.waitForSelector('#preview-pane .mail-header', { timeout: 10000 });
    await page.focus('#list-scroll');
    await page.keyboard.press('Shift+ArrowDown');
    assert((await pickedCount()) === 2, `Shift+↓ で範囲選択を伸ばせる (実際: ${await pickedCount()}通)`);
    await page.keyboard.press('Control+a');
    const allCount = await pickedCount();
    const rowCount = await page.$$eval('#list-items tr[data-uid]', (els) => els.length);
    assert(allCount === rowCount && rowCount >= 2, `Ctrl+A で表示中を全選択 (実際: ${allCount}/${rowCount})`);
    await page.keyboard.press('Escape');
    assert((await pickedCount()) === 0, 'Esc で選択をすべて解除');

    console.log('== 76. 選択して右クリック / M キーでまとめて既読・未読 ==');
    await imapCheck(async (client) => {
      for (const n of [1, 2, 3]) {
        await client.append(
          'INBOX',
          [
            'From: bulkread@example.co.jp',
            `To: ${USER}`,
            `Subject: BulkRead ${n}`,
            `Date: ${new Date(Date.now() + 120000 + n * 1000).toUTCString()}`,
            '',
            `bulk read body ${n}`,
          ].join('\r\n')
        ); // 未読のまま
      }
    });
    await page.evaluate(async () => {
      const acc = state.accounts.find((a) => a.type !== 'pop3' && a.hasPass);
      await selectAccount(acc.id);
    });
    await page.waitForSelector('#list-items tr:has-text("BulkRead 3")', { timeout: 10000 });
    // チェックで2通選んで右クリック → 「既読にする(2件)」
    await page.check('#list-items tr:has-text("BulkRead 3") input[type="checkbox"]');
    await page.check('#list-items tr:has-text("BulkRead 2") input[type="checkbox"]');
    await page.click('#list-items tr:has-text("BulkRead 2")', { button: 'right' });
    await page.waitForSelector('#ctx-menu:not([hidden])', { timeout: 5000 });
    const ctx76 = await page.textContent('#ctx-menu');
    assert(ctx76.includes('既読にする(2件)'), `右クリックで選択中の件数付きのメニューが出る (実際: ${ctx76.replace(/\s+/g, ' ').trim().slice(0, 60)})`);
    await page.click('#ctx-menu .ctx-item:has-text("既読にする")');
    await page.waitForFunction(
      () => {
        const rows = [...document.querySelectorAll('#list-items tr[data-uid]')];
        const r3 = rows.find((r) => r.textContent.includes('BulkRead 3'));
        const r2 = rows.find((r) => r.textContent.includes('BulkRead 2'));
        const r1 = rows.find((r) => r.textContent.includes('BulkRead 1'));
        return r3 && r2 && r1 && !r3.classList.contains('unread') && !r2.classList.contains('unread') && r1.classList.contains('unread');
      },
      null,
      { timeout: 10000 }
    );
    assert(true, '右クリック→既読で、選んだ2通だけが既読になる(選んでいない1通は未読のまま)');
    // M キー: 選択中がなければ開いている1通。未読→既読、もう一度で未読
    await page.click('#list-items tr:has-text("BulkRead 1")');
    await page.waitForSelector('#preview-pane .mail-header', { timeout: 10000 });
    await page.focus('#list-scroll');
    await page.keyboard.press('m'); // 開いた時点で既読 → すべて既読なので未読に戻る
    let mState76 = null;
    for (let i = 0; i < 40; i++) {
      mState76 = await page.evaluate(() => {
        const r1 = [...document.querySelectorAll('#list-items tr[data-uid]')].find((r) => r.textContent.includes('BulkRead 1'));
        return {
          unread: Boolean(r1 && r1.classList.contains('unread')),
          cls: r1 ? r1.className : '(行なし)',
          seen: r1?._msg?.seen,
          picked: state.selectedMsgs.size,
          busy: mailBulkBusy,
          active: document.activeElement?.tagName,
        };
      });
      if (mState76.unread) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert(
      mState76.unread,
      `M キーで既読⇔未読を切り替えられる(既読のメールは未読に戻る) (実際: ${JSON.stringify(mState76)})`
    );
    await page.keyboard.press('Escape');

    console.log('== 77. 同期データは1通だけ残り、古い分はゴミ箱へ・旧形式も読める ==');
    // 2回同期して、専用フォルダには常に1通、古い分はゴミ箱に移動していること
    await httpJson(APP_PORT, '/api/contacts', {
      method: 'POST',
      body: JSON.stringify({ name: '同期確認 太郎', email: 'sync-check@example.co.jp' }),
    });
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    const trashBefore77 = await imapCheck(async (client) => {
      const lock = await client.getMailboxLock('Trash');
      try {
        return client.mailbox.exists;
      } finally {
        lock.release();
      }
    });
    await httpJson(APP_PORT, '/api/contacts', {
      method: 'POST',
      body: JSON.stringify({ name: '同期確認 次郎', email: 'sync-check2@example.co.jp' }),
    });
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    await new Promise((r) => setTimeout(r, 3500)); // 連絡先追加で予約された自動送信(2秒後)も済ませる
    const sync77 = await imapCheck(async (client) => {
      const lock = await client.getMailboxLock('SimpleSyncMail');
      let inFolder, subjects = [];
      try {
        inFolder = client.mailbox.exists;
        for await (const m of client.fetch('1:*', { envelope: true })) subjects.push(m.envelope.subject);
      } finally {
        lock.release();
      }
      const lock2 = await client.getMailboxLock('Trash');
      let trashAfter;
      try {
        trashAfter = client.mailbox.exists;
      } finally {
        lock2.release();
      }
      return { inFolder, subjects, trashAfter };
    });
    assert(
      sync77.inFolder === 1 && sync77.subjects[0].includes('シンプル同期メール'),
      `専用フォルダの同期データは常に1通(日本語件名) (実際: ${sync77.inFolder}通 / ${sync77.subjects[0]})`
    );
    assert(
      sync77.trashAfter > trashBefore77,
      `古い同期データはゴミ箱へ移動される(Gmailでも残骸が残らない) (ゴミ箱: ${trashBefore77}→${sync77.trashAfter})`
    );
    // 旧形式(英語件名・本文がJSON)の同期データも取り込める
    await imapCheck(async (client) => {
      const legacyDoc = {
        type: 'simple-sync-mail-settings',
        version: 1,
        stamps: { contacts: Date.now() + 1000 },
        contacts: [
          { id: 'legacy-contact-1', name: '旧形式 花子', email: 'legacy@example.co.jp', tags: [], memo: '', updatedAt: Date.now() + 1000 },
        ],
      };
      const body = Buffer.from(JSON.stringify(legacyDoc), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
      await client.append(
        'SimpleSyncMail',
        [
          `From: ${USER}`,
          `To: ${USER}`,
          'Subject: simple-sync-mail-settings-v1',
          `Date: ${new Date(Date.now() + 5000).toUTCString()}`,
          'Content-Type: text/plain; charset=utf-8',
          'Content-Transfer-Encoding: base64',
          '',
          body,
        ].join('\r\n'),
        ['\\Seen']
      );
    });
    const r77 = await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    const contacts77 = await httpJson(APP_PORT, '/api/contacts');
    assert(
      contacts77.some((c) => c.email === 'legacy@example.co.jp'),
      '以前の版が保存した旧形式の同期データも取り込める'
    );
    assert(
      r77.status?.remote?.legacy === true && r77.status.remote.savedAt > 0,
      `古い版のPCが同期していることが分かる (実際: ${JSON.stringify(r77.status?.remote)})`
    );

    // 同期データが変わっていなければ、中身(数百 KB)を取り直さない。各 PC は 1 分ごとに確かめるので、
    // 毎回まるごと取ると台数に比例して通信量が増え、Gmail の IMAP の上限に届くおそれがある
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    const stA = await httpJson(APP_PORT, '/api/sync/status');
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    const stB = await httpJson(APP_PORT, '/api/sync/status');
    assert(stB.docDownloads === stA.docDownloads && stB.docCacheHits > stA.docCacheHits, `同期データが前回と同じなら取り直さない (取得 ${stA.docDownloads}→${stB.docDownloads} 回、省略 ${stA.docCacheHits}→${stB.docCacheHits} 回)`);

    console.log('== 78. 同期の状況が見える・変更がなければ保存し直さない・古い既読も引き継ぐ ==');
    // 変更がないときの同期は、サーバーへ保存し直さない(ゴミ箱に溜まらない)
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    const counts78 = async () =>
      imapCheck(async (client) => {
        const out = {};
        for (const box of ['SimpleSyncMail', 'Trash']) {
          const lock = await client.getMailboxLock(box);
          try {
            out[box] = client.mailbox.exists;
          } finally {
            lock.release();
          }
        }
        return out;
      });
    const before78 = await counts78();
    const r78 = await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    const after78 = await counts78();
    assert(
      after78.SimpleSyncMail === 1 && after78.Trash === before78.Trash && r78.status?.lastPushSkipped === true,
      `変更がなければ同期データを保存し直さない (ゴミ箱: ${before78.Trash}→${after78.Trash}, 省略=${r78.status?.lastPushSkipped})`
    );
    // 同期の状況が取れる(どのPCがいつ保存したか・取り込み時刻)
    const st78 = await httpJson(APP_PORT, '/api/sync/status');
    assert(
      st78.lastPullAt > 0 && st78.pullRunning === false && st78.pullStage === '完了' && st78.remote?.savedBy === os.hostname() && st78.remote.savedAt > 0 && st78.remote.legacy === false && st78.remote.savedVersion === require('../package.json').version && st78.lastPullErrors.length === 0,
      `同期の状況(保存元PC・時刻)が分かる (実際: ${JSON.stringify({ savedBy: st78.remote?.savedBy, errors: st78.lastPullErrors })})`
    );
    await page.click('#settings-btn');
    await page.waitForFunction(() => (document.querySelector('#sync-status')?.textContent || '').includes('同期の状況'), null, { timeout: 10000 });
    const stText = await page.textContent('#sync-status');
    assert(
      stText.includes('サーバー上の同期データ') && stText.includes(os.hostname()),
      `設定画面に同期の状況(保存元PC)が表示される (実際: ${stText.slice(0, 80)})`
    );
    await page.click('#settings-dialog .cancel');
    // 同期機能より前に既読にした分(時刻なし)も、まだ触っていないPCへは引き継がれる
    const popAccA78 = (await httpJson(APP_PORT, '/api/config')).accounts.find((a) => a.email === POP_USER);
    pop3Messages.push({
      uid: 'gmo-legacy-seen-01',
      raw:
        'From: keiri@example-hosp.jp\r\nTo: popuser@example.com\r\n' +
        'Subject: Legacy seen sync\r\nDate: Thu, 24 Sep 2026 09:00:00 +0900\r\n\r\n' +
        'Read before the sync feature existed.',
    });
    const listA78 = await httpJson(APP_PORT, `/api/messages?account=${popAccA78.id}&mailbox=INBOX`);
    const msgA78 = (listA78.messages || []).find((m) => m.subject === 'Legacy seen sync');
    // PC-I にも未読のまま届けておく(同期前に受信済み = 「触っていない」状態)
    const popAccI78 = (await httpJson(3990, '/api/config')).accounts.find((a) => a.email === POP_USER);
    const listI78 = await httpJson(3990, `/api/messages?account=${popAccI78.id}&mailbox=INBOX`);
    assert(
      Boolean(msgA78) && (listI78.messages || []).some((m) => m.subject === 'Legacy seen sync' && m.seen === false),
      'PC-A と PC-I の両方に未読で届く'
    );
    // PC-A 側で「同期機能より前の既読」を再現(時刻なしで既読)
    const idxPath78 = path.join(dataDir, 'pop3', popAccA78.id, 'index.json');
    const idx78 = JSON.parse(fs.readFileSync(idxPath78, 'utf8'));
    idx78[msgA78.uid].seen = true;
    delete idx78[msgA78.uid].flagTs;
    fs.writeFileSync(idxPath78, JSON.stringify(idx78));
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    const rI78 = await httpJson(3990, '/api/sync/now', { method: 'POST' });
    const listI78b = await httpJson(3990, `/api/messages?account=${popAccI78.id}&mailbox=INBOX`);
    const msgI78 = (listI78b.messages || []).find((m) => m.subject === 'Legacy seen sync');
    assert(
      msgI78?.seen === true && (rI78.status?.lastApplied?.pop3 || 0) >= 1,
      `時刻なしの古い既読も、触っていないPCへ引き継がれる (実際: seen=${msgI78?.seen}, 反映=${rI78.status?.lastApplied?.pop3}件)`
    );

    console.log('== 79. POP3のパスワードが拒否されたら受信を休止し、案内を出す ==');
    const popAccA79 = (await httpJson(APP_PORT, '/api/config')).accounts.find((a) => a.email === POP_USER);
    pop3Auth.reject = true;
    pop3Auth.attempts = 0;
    const list79a = await httpJson(APP_PORT, `/api/messages?account=${popAccA79.id}&mailbox=INBOX`);
    assert(
      (list79a.messages || []).length > 0 && pop3Auth.attempts >= 1,
      `拒否されても取り込み済みのメールは表示できる (試行 ${pop3Auth.attempts} 回)`
    );
    await new Promise((r) => setTimeout(r, 1500)); // 初回の失敗で裏の自動診断が1回ログインを試すのを待つ
    const base79 = pop3Auth.attempts;
    await httpJson(APP_PORT, `/api/messages?account=${popAccA79.id}&mailbox=INBOX`);
    assert(
      pop3Auth.attempts === base79,
      `休止中はサーバーに再試行しない(失敗の繰り返しでロックされないように) (試行 ${pop3Auth.attempts} 回)`
    );
    const save79 = await fetch(`http://localhost:${APP_PORT}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: popAccA79.id,
        name: popAccA79.name,
        email: POP_USER,
        user: POP_USER,
        pass: POP_PASS,
        type: 'pop3',
        imap: { host: '127.0.0.1', port: POP3_PORT, secure: false },
        smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
      }),
    }).then((r) => r.json());
    assert(
      /Authentication failed/.test(save79.error || '') && /書き換えません/.test(save79.error || ''),
      `保存時の拒否には「アプリはパスワードを書き換えない・サーバー側を確認」の案内が付く (実際: ${(save79.error || '').slice(0, 60)})`
    );
    await new Promise((r) => setTimeout(r, 3500));
    await httpJson(APP_PORT, `/api/messages?account=${popAccA79.id}&mailbox=INBOX`);
    await new Promise((r) => setTimeout(r, 500));
    assert(pop3Auth.attempts === base79 + 2, `休止が明けたら再試行する(保存時の接続テスト分を含む) (試行 ${pop3Auth.attempts} 回)`);
    pop3Auth.reject = false; // サーバー側が復旧
    await new Promise((r) => setTimeout(r, 3500));
    const list79b = await httpJson(APP_PORT, `/api/messages?account=${popAccA79.id}&mailbox=INBOX`);
    assert(
      (list79b.messages || []).length > 0 && pop3Auth.attempts === base79 + 3,
      `復旧後は通常どおり受信できる (試行 ${pop3Auth.attempts} 回)`
    );

    console.log('== 80. サーバー側で識別子(UIDL)が変わっても二重受信にならない ==');
    const list80 = await httpJson(APP_PORT, `/api/messages?account=${popAccA79.id}&mailbox=INBOX`);
    const total80 = list80.total;
    const seenMsg80 = (list80.messages || []).find((m) => m.subject === 'Pop3 seen sync');
    await httpJson(APP_PORT, `/api/messages/${seenMsg80.uid}/flags?account=${popAccA79.id}&mailbox=INBOX`, {
      method: 'POST',
      body: JSON.stringify({ seen: true, flagged: true }),
    });
    // サーバーのメールボックスが作り直され、全メールの UIDL が変わった状況
    for (const m of pop3Messages) m.uid = m.uid + '-rebuilt';
    pop3Auth.retr = 0;
    pop3Auth.top = 0;
    const list80b = await httpJson(APP_PORT, `/api/messages?account=${popAccA79.id}&mailbox=INBOX`);
    await new Promise((r) => setTimeout(r, 3000)); // 裏の積み残し分も含めて付け替えが終わるのを待つ
    assert(
      pop3Auth.retr === 0 && pop3Auth.top >= total80,
      `識別子の付け替えはヘッダーだけで済ませ、本文を取り直さない (RETR ${pop3Auth.retr} 回 / TOP ${pop3Auth.top} 回)`
    );
    const seenMsg80b = (list80b.messages || []).filter((m) => m.subject === 'Pop3 seen sync');
    assert(
      list80b.total === total80 && seenMsg80b.length === 1,
      `識別子が変わっても同じメールを二重に取り込まない (件数 ${total80}→${list80b.total}、同件名 ${seenMsg80b.length}件)`
    );
    assert(
      seenMsg80b[0]?.seen === true && seenMsg80b[0]?.flagged === true,
      '既読・★は識別子の付け替え後も引き継がれる'
    );
    // 以前の版で二重に取り込んでしまった分(同じメールが既読と未読で2件)も1件に統合される
    const idxPath80 = path.join(dataDir, 'pop3', popAccA79.id, 'index.json');
    const idx80 = JSON.parse(fs.readFileSync(idxPath80, 'utf8'));
    const dupSrcId = Object.keys(idx80).find((id) => idx80[id].subject === 'Pop3 seen sync');
    const dupId = 'duplicate-entry-0001';
    idx80[dupId] = { ...idx80[dupId === dupSrcId ? '' : dupSrcId], uidl: 'old-uidl-gone', seen: false, flagged: false, flagTs: 0 };
    delete idx80[dupId].messageId; // 旧版の項目には Message-ID が記録されていない
    fs.copyFileSync(path.join(dataDir, 'pop3', popAccA79.id, dupSrcId + '.eml'), path.join(dataDir, 'pop3', popAccA79.id, dupId + '.eml'));
    fs.writeFileSync(idxPath80, JSON.stringify(idx80));
    const list80c = await httpJson(APP_PORT, `/api/messages?account=${popAccA79.id}&mailbox=INBOX`);
    const seenMsg80c = (list80c.messages || []).filter((m) => m.subject === 'Pop3 seen sync');
    assert(
      list80c.total === total80 && seenMsg80c.length === 1 && seenMsg80c[0].seen === true,
      `既にある二重取り込みも1件に統合され、既読が残る (件数 ${list80c.total}、同件名 ${seenMsg80c.length}件、seen=${seenMsg80c[0]?.seen})`
    );
    assert(
      !fs.existsSync(path.join(dataDir, 'pop3', popAccA79.id, dupId + '.eml')),
      '統合で消した方のメール本体ファイルも片付く'
    );

    console.log('== 81. 検索: 空白・全角半角の違いや符号化された日本語本文でも見つかる ==');
    state81AccIdCache = (await httpJson(APP_PORT, '/api/config')).accounts.find((a) => a.email === USER)?.id;
    const b64 = (t) => Buffer.from(t, 'utf8').toString('base64');
    pop3Messages.push({
      uid: 'search-jp-01',
      raw:
        'From: =?UTF-8?B?' + b64('救急隊') + '?= <er@example-hosp.jp>\r\nTo: popuser@example.com\r\n' +
        'Subject: =?UTF-8?B?' + b64('佐久医療センター 救急搬送のお願い') + '?=\r\n' +
        'Date: Wed, 21 Oct 2026 09:00:00 +0900\r\nMessage-ID: <search-jp-01@example>\r\n' +
        'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n' +
        b64('本文には受け入れ要請という語があります。'),
    });
    await httpJson(APP_PORT, `/api/messages?account=${popAccA79.id}&mailbox=INBOX`); // 取り込み
    const search = (q) =>
      httpJson(APP_PORT, `/api/messages?account=${popAccA79.id}&mailbox=INBOX&q=${encodeURIComponent(q)}`);
    const r81a = await search('佐久医療センター\u3000救急搬送'); // 全角空白
    assert(
      (r81a.messages || []).some((m) => m.subject.includes('救急搬送')),
      `件名の空白が全角/半角で違っても見つかる (実際 ${r81a.total} 件)`
    );
    const r81b = await search('救急搬送 佐久');
    assert(
      (r81b.messages || []).some((m) => m.subject.includes('救急搬送')),
      `語の順番が違っても(すべての語を含む)見つかる (実際 ${r81b.total} 件)`
    );
    const r81c = await search('受け入れ要請');
    assert(
      (r81c.messages || []).some((m) => m.subject.includes('救急搬送')),
      `base64 で符号化された日本語の本文でも見つかる (実際 ${r81c.total} 件)`
    );
    const r81d = await search('佐久医療センター 存在しない語');
    assert((r81d.messages || []).length === 0, '含まれない語が混ざれば見つからない');
    // IMAP でも語ごとの AND で探す
    await imapCheck(async (client) => {
      await client.append(
        'INBOX',
        `From: er@example-hosp.jp\r\nTo: ${USER}\r\nSubject: Alpha transfer Gamma request\r\n` +
          'Date: Wed, 21 Oct 2026 10:00:00 +0900\r\n\r\nterm search on imap',
        []
      );
    });
    const r81e = await httpJson(APP_PORT, `/api/messages?account=${state81AccId()}&mailbox=INBOX&q=${encodeURIComponent('gamma alpha')}`);
    assert(
      (r81e.messages || []).some((m) => m.subject === 'Alpha transfer Gamma request'),
      `IMAP でも語の順番が違っても見つかる (実際 ${r81e.total} 件)`
    );
    const r81f = await httpJson(APP_PORT, `/api/messages?account=${state81AccId()}&mailbox=INBOX&q=${encodeURIComponent('gamma nothing-here')}`);
    assert((r81f.messages || []).length === 0, 'IMAP でも含まれない語が混ざれば見つからない');

    console.log('== 82. PDF の添付を指定したアプリで開ける(このPCだけの設定) ==');
    // 「アプリ」の代わりに、渡されたファイルの場所を記録するスクリプトを置く
    const recorder = path.join(tmp, 'open-recorder.sh');
    const recordLog = path.join(tmp, 'opened.log');
    fs.writeFileSync(recorder, `#!/bin/sh\necho "$1" >> "${recordLog}"\n`);
    fs.chmodSync(recorder, 0o755);
    const pdfBytes82 = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "utf8");
    await imapCheck(async (client) => {
      await client.append(
        'INBOX',
        `From: er@example-hosp.jp\r\nTo: ${USER}\r\nSubject: Open with app test\r\n` +
          'Date: Thu, 29 Oct 2026 10:00:00 +0900\r\nMIME-Version: 1.0\r\n' +
          'Content-Type: multipart/mixed; boundary="b82"\r\n\r\n' +
          '--b82\r\nContent-Type: text/plain\r\n\r\nsee attachment\r\n' +
          '--b82\r\nContent-Type: application/pdf; name="=?UTF-8?B?' + Buffer.from('議事録 10月.pdf').toString('base64') + '?="\r\n' +
          'Content-Disposition: attachment; filename="=?UTF-8?B?' + Buffer.from('議事録 10月.pdf').toString('base64') + '?="\r\n' +
          'Content-Transfer-Encoding: base64\r\n\r\n' + pdfBytes82.toString('base64') + '\r\n--b82--\r\n',
        []
      );
    });
    const bad82 = await fetch(`http://localhost:${APP_PORT}/api/open-with`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pdf: path.join(tmp, 'no-such-app.exe') }),
    }).then((r) => r.json());
    assert(/見つかりません/.test(bad82.error || ''), '存在しないアプリの場所は保存できない');
    const set82 = await httpJson(APP_PORT, '/api/open-with', { method: 'POST', body: JSON.stringify({ pdf: recorder }) });
    assert(set82.openWith?.pdf === recorder, 'PDF を開くアプリを設定できる');
    const cfg82 = await httpJson(APP_PORT, '/api/config');
    assert(cfg82.openWith?.pdf === recorder && cfg82.localClient === true, '設定は /api/config で画面に伝わる(同じPCからの接続)');
    const list82 = await httpJson(APP_PORT, `/api/messages?account=${state81AccId()}&mailbox=INBOX&q=${encodeURIComponent('Open with app test')}`);
    const msg82 = (list82.messages || [])[0];
    const open82 = await httpJson(APP_PORT, '/api/attachments/open', {
      method: 'POST',
      body: JSON.stringify({ account: state81AccId(), mailbox: 'INBOX', uid: msg82.uid, idx: 0 }),
    });
    await new Promise((r) => setTimeout(r, 800));
    const opened = fs.existsSync(recordLog) ? fs.readFileSync(recordLog, 'utf8').trim().split('\n') : [];
    assert(
      open82.ok === true && opened.length === 1 && opened[0].endsWith('議事録 10月.pdf') && fs.readFileSync(opened[0]).equals(pdfBytes82),
      `添付が一時ファイルに書き出され、指定したアプリに渡される (実際: ${opened[0] || '記録なし'})`
    );
    // 画面: 設定ダイアログに反映され、添付の名前クリックがアプリ起動になる
    await page.click('#settings-btn');
    await page.waitForSelector('#settings-dialog[open]');
    await page.waitForFunction(() => document.querySelector('#open-pdf-mode').value === 'custom', null, { timeout: 10000 }).catch(() => {});
    const mode82 = await page.$eval('#open-pdf-mode', (el) => el.value);
    const path82 = await page.$eval('#open-pdf-path', (el) => el.value);
    assert(mode82 === 'custom' && path82 === recorder, `設定画面に「指定したアプリ」とその場所が表示される (実際: ${mode82} / ${path82})`);
    await page.click('#settings-dialog .cancel');
    // ---- 開くアプリを、この PC に入っているものの一覧から選べる ----
    const linesOf = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean) : []);
    const ow82 = await httpJson(APP_PORT, '/api/open-with');
    assert((ow82.apps?.pdf || []).length === 2 && ow82.apps.pdf[0].name === 'テスト閲覧ソフトA', `PDF を開けるアプリの一覧が画面に伝わる (${(ow82.apps?.pdf || []).map((a) => a.name).join(', ')})`);
    // 今回だけ別のアプリで開く(一覧にあるアプリ)
    const once82 = await httpJson(APP_PORT, '/api/attachments/open', {
      method: 'POST',
      body: JSON.stringify({ account: state81AccId(), mailbox: 'INBOX', uid: msg82.uid, idx: 0, app: fakeViewers[1].path }),
    });
    await new Promise((r) => setTimeout(r, 600));
    assert(once82.ok === true && linesOf(fakeViewers[1].log).length === 1 && linesOf(recordLog).length === 1,
      `今回だけ別のアプリで開ける(いつものアプリは起動しない) (B: ${linesOf(fakeViewers[1].log).length} 回 / いつもの: ${linesOf(recordLog).length} 回)`);
    // 一覧に無いプログラムは、画面から起動できない
    const evil82 = await fetch(`http://localhost:${APP_PORT}/api/attachments/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: state81AccId(), mailbox: 'INBOX', uid: msg82.uid, idx: 0, app: '/bin/sh' }),
    });
    const chooser82 = await fetch(`http://localhost:${APP_PORT}/api/attachments/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: state81AccId(), mailbox: 'INBOX', uid: msg82.uid, idx: 0, app: 'chooser' }),
    });
    assert(evil82.status === 400 && /一覧に無い/.test((await evil82.json()).error || '') && chooser82.status === 400,
      '一覧に無いプログラムは起動できない。アプリを選ぶ画面は Windows 以外では使えないと断る');
    // 設定画面: 一覧から選んで保存できる(場所を入力しなくてよい)
    await page.click('#settings-btn');
    await page.waitForSelector('#settings-dialog[open]');
    await page.waitForFunction(() => document.querySelectorAll('#open-pdf-mode option[data-app]').length === 2, null, { timeout: 10000 }).catch(() => {});
    const opts82 = await page.$$eval('#open-pdf-mode option', (os) => os.map((o) => o.textContent));
    await page.selectOption('#open-pdf-mode', fakeViewers[0].path);
    const pathHidden82 = await page.$eval('#open-pdf-path-label', (el) => el.hidden);
    await page.click('#open-with-save');
    await page.waitForFunction((p) => state.openWith?.pdf === p, fakeViewers[0].path, { timeout: 5000 }).catch(() => {});
    const cfg82c = await httpJson(APP_PORT, '/api/config');
    assert(opts82.includes('テスト閲覧ソフトA で開く') && opts82.includes('テスト閲覧ソフトB で開く') && pathHidden82 && cfg82c.openWith?.pdf === fakeViewers[0].path,
      `設定画面で、一覧からアプリを選んで保存できる (選択肢: ${opts82.join(' / ')})`);
    await page.click('#settings-dialog .cancel');
    await page.click('#settings-btn');
    await page.waitForSelector('#settings-dialog[open]');
    await page.waitForFunction(() => document.querySelectorAll('#open-pdf-mode option[data-app]').length === 2, null, { timeout: 10000 }).catch(() => {});
    const again82 = await page.$eval('#open-pdf-mode', (el) => el.selectedOptions[0].textContent);
    assert(again82 === 'テスト閲覧ソフトA で開く', `開き直すと、選んだアプリが選ばれている (${again82})`);
    await page.click('#settings-dialog .cancel');
    // メールの添付の欄: 「▾ アプリを選んで開く」から、今回だけ別のアプリで開ける・いつものアプリを変えられる
    await page.evaluate((id) => selectAccount(id), state81AccId());
    await page.waitForSelector('#list-items tr:has-text("Open with app test")', { timeout: 10000 });
    await page.click('#list-items tr:has-text("Open with app test")');
    await page.waitForSelector('.attachment-row .att-choose-btn', { timeout: 10000 });
    await page.click('.attachment-row .att-choose-btn');
    await page.waitForSelector('#ctx-menu .ctx-item', { timeout: 5000 });
    const menu82 = await page.$$eval('#ctx-menu .ctx-item', (els) => els.map((e) => e.textContent));
    const bBefore = linesOf(fakeViewers[1].log).length;
    await page.click('#ctx-menu .ctx-item:has-text("テスト閲覧ソフトB で開く")');
    for (let i = 0; i < 20 && linesOf(fakeViewers[1].log).length === bBefore; i++) await page.waitForTimeout(200);
    assert(menu82.includes('テスト閲覧ソフトA で開く') && menu82.includes('Windows の既定のアプリで開く') && menu82.includes('いつも テスト閲覧ソフトB で開くようにする') &&
        !menu82.some((m) => /ほかのアプリを選ぶ/.test(m)) && linesOf(fakeViewers[1].log).length === bBefore + 1,
      `添付の欄の「▾ アプリを選んで開く」から、今回だけ別のアプリで開ける (項目: ${menu82.join(' / ')})`);
    await page.click('.attachment-row .att-choose-btn');
    await page.waitForSelector('#ctx-menu .ctx-item', { timeout: 5000 });
    await page.click('#ctx-menu .ctx-item:has-text("いつも テスト閲覧ソフトB で開くようにする")');
    await page.waitForFunction((p) => state.openWith?.pdf === p, fakeViewers[1].path, { timeout: 5000 }).catch(() => {});
    const bMid = linesOf(fakeViewers[1].log).length;
    await page.click('.attachment-row a:has-text("議事録 10月.pdf")'); // 名前を押すと、いつものアプリで開く
    for (let i = 0; i < 20 && linesOf(fakeViewers[1].log).length === bMid; i++) await page.waitForTimeout(200);
    const cfg82d = await httpJson(APP_PORT, '/api/config');
    assert(cfg82d.openWith?.pdf === fakeViewers[1].path && linesOf(fakeViewers[1].log).length === bMid + 1,
      'その場で「いつも使うアプリ」を変えられ、以後は名前を押すとそのアプリで開く');
    // 設定を戻す(以降のテストに影響しないように)
    await httpJson(APP_PORT, '/api/open-with', { method: 'POST', body: JSON.stringify({ pdf: '' }) });
    const cfg82b = await httpJson(APP_PORT, '/api/config');
    assert(!cfg82b.openWith?.pdf, '空欄にすれば従来どおりダウンロードに戻る');
    await page.evaluate(() => loadOpenWith());

    console.log('== 83. 作成中に差出人を切り替えると署名も入れ替わる ==');
    const accs83 = (await httpJson(APP_PORT, '/api/config')).accounts;
    const accA83 = accs83.find((a) => a.email === USER);
    const accB83 = accs83.find((a) => a.email === 'user2@example.org');
    // 2つ目のアカウントにも署名を付ける
    await httpJson(APP_PORT, '/api/accounts', {
      method: 'POST',
      body: JSON.stringify({
        id: accB83.id,
        name: '別プロバイダ',
        email: accB83.email,
        user: accB83.email,
        imap: { host: '127.0.0.1', port: 3141, secure: false },
        smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
        signature: '△△クリニック\n別名 次郎',
      }),
    });
    await page.evaluate(() => reloadConfig());
    const cw83 = await composeWin(() => page.click('#compose-btn'));
    await cw83.selectOption('#compose-from', accA83.id);
    await cw83.fill('#compose-text', '本文を書きました。\n\n〇〇病院 放射線科\nテスト 太郎');
    await cw83.selectOption('#compose-from', accB83.id);
    let body83 = await cw83.inputValue('#compose-text');
    assert(
      body83.includes('△△クリニック') && !body83.includes('〇〇病院 放射線科') && body83.startsWith('本文を書きました。'),
      `差出人を切り替えると署名が入れ替わる(本文はそのまま) (実際: ${JSON.stringify(body83)})`
    );
    await cw83.selectOption('#compose-from', accA83.id);
    body83 = await cw83.inputValue('#compose-text');
    assert(
      body83.includes('〇〇病院 放射線科') && !body83.includes('△△クリニック') && (body83.match(/テスト 太郎/g) || []).length === 1,
      '戻しても二重にならない'
    );
    // 返信中(引用あり)でも、署名は引用の前で入れ替わる
    await cw83.fill(
      '#compose-text',
      'ご連絡ありがとうございます。\n\n〇〇病院 放射線科\nテスト 太郎\n\n----- 元のメッセージ -----\n> 元の本文'
    );
    await cw83.selectOption('#compose-from', accB83.id);
    body83 = await cw83.inputValue('#compose-text');
    assert(
      body83.indexOf('△△クリニック') !== -1 && body83.indexOf('△△クリニック') < body83.indexOf('----- 元のメッセージ -----') && !body83.includes('〇〇病院'),
      '返信中でも署名は引用の前で入れ替わる'
    );
    // 署名を消してしまっていても、切り替えで新しい署名が入る(引用の前)
    await cw83.fill('#compose-text', 'ご連絡ありがとうございます。\n\n----- 元のメッセージ -----\n> 元の本文');
    await cw83.selectOption('#compose-from', accA83.id);
    body83 = await cw83.inputValue('#compose-text');
    assert(
      body83.indexOf('〇〇病院 放射線科') !== -1 && body83.indexOf('〇〇病院 放射線科') < body83.indexOf('----- 元のメッセージ -----'),
      '署名が無い本文でも、切り替えで新しい署名が引用の前に入る'
    );
    await closeWin(cw83, () => cw83.click('#compose-dialog .cancel'));

    console.log('== 84. Enter キーだけでは送信されない(送信はボタンか Ctrl+Enter) ==');
    const sentBefore84 = smtpReceived.length;
    const cw84 = await composeWin(() => page.click('#compose-btn'));
    await cw84.fill('#compose-to', 'enter-test@example.jp');
    await cw84.keyboard.press('Enter'); // 宛先欄: チップになるだけ
    await cw84.fill('#compose-subject', 'Enter の確認');
    await cw84.keyboard.press('Enter'); // 件名欄
    await cw84.click('#ai-instructions');
    await cw84.keyboard.press('Enter'); // AI の指示欄
    await cw84.waitForTimeout(800);
    const stillOpen84 = await cw84.evaluate(() => document.querySelector('#compose-dialog').open === true);
    assert(
      stillOpen84 && smtpReceived.length === sentBefore84,
      `件名欄や指示欄で Enter を押しても送信されない (送信数 ${sentBefore84}→${smtpReceived.length})`
    );
    await cw84.fill('#compose-text', 'Ctrl+Enter で送ります。');
    await closeWin(cw84, () => cw84.keyboard.press('Control+Enter'));
    await page.waitForTimeout(800);
    assert(
      smtpReceived.length === sentBefore84 + 1 && smtpReceived[smtpReceived.length - 1].to.includes('enter-test@example.jp'),
      `Ctrl+Enter では送信できる (送信数 ${sentBefore84}→${smtpReceived.length})`
    );

    console.log('== 85. IMAP の認証失敗は「Command failed」ではなく原因が分かる文言で伝える ==');
    const pw85 = await fetch(`http://localhost:${APP_PORT}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '認証失敗テスト',
        email: 'authfail@example.com',
        user: 'authfail@example.com',
        pass: 'wrong-password',
        imap: { host: '127.0.0.1', port: IMAP_PORT, secure: false },
        smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
      }),
    }).then((r) => r.json());
    assert(
      /認証に失敗/.test(pw85.error || '') && !/Command failed$/.test(pw85.error || ''),
      `パスワード違いは「認証に失敗」と分かる (実際: ${(pw85.error || '').slice(0, 80)})`
    );

    console.log('== 86. タスクバー専用アイコンのための「アプリとしてインストール」案内 ==');
    const ip = await popupFor(() => page.evaluate(() => window.open('/?install=1', '_blank')));
    await ip.waitForSelector('#pwa-install-banner', { timeout: 10000 });
    const prompted86 = await ip.evaluate(async () => {
      const ev = new Event('beforeinstallprompt');
      ev.prompt = () => { window.__prompted = true; return Promise.resolve(); };
      window.dispatchEvent(ev);
      await new Promise((r) => setTimeout(r, 50));
      const btn = document.querySelector('#pwa-install-now');
      const enabled = !btn.disabled;
      btn.click();
      await new Promise((r) => setTimeout(r, 50));
      window.dispatchEvent(new Event('appinstalled'));
      return { enabled, prompted: Boolean(window.__prompted), done: document.querySelector('#pwa-install-banner .box').textContent.includes('インストールしました') };
    });
    assert(
      prompted86.enabled && prompted86.prompted && prompted86.done,
      `インストール案内から Chrome のインストール確認を出し、完了を知らせる (実際: ${JSON.stringify(prompted86)})`
    );
    await ip.close();
    const man86 = await httpJson(APP_PORT, '/manifest.json');
    assert(man86.id === '/' && man86.display === 'standalone' && man86.icons.length >= 2, 'アプリのマニフェストに id と大きなアイコンがある');

    console.log('== 87. 変更したパスワードが他のPCへ届き、古いパスワードに押し戻されない ==');
    const popA87 = (await httpJson(APP_PORT, '/api/config')).accounts.find((a) => a.email === POP_USER);
    const readPass = (dir) => {
      const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
      return (cfg.accounts.find((a) => a.email === POP_USER) || {}).pass;
    };
    // PC-I 側を先に「自分の方が新しい」状態にしておく(以前はこれで新しいパスワードが届かなかった)
    await httpJson(3990, '/api/sync/now', { method: 'POST' });
    // サーバー(モック)側でパスワードが変わった → PC-A の設定画面で入れ直す(アカウント保存)
    pop3Auth.pass = 'poppass-new';
    const save87 = await httpJson(APP_PORT, '/api/accounts', {
      method: 'POST',
      body: JSON.stringify({
        id: popA87.id,
        name: popA87.name,
        email: POP_USER,
        user: POP_USER,
        pass: 'poppass-new',
        type: 'pop3',
        imap: { host: '127.0.0.1', port: POP3_PORT, secure: false },
        smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
      }),
    });
    assert(save87.ok === true && readPass(dataDir) === 'poppass-new', '設定画面からの入れ直しが保存される');
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    await httpJson(3990, '/api/sync/now', { method: 'POST' });
    assert(readPass(dataDirI) === 'poppass-new', `入れ直したパスワードが他のPCへ届く (PC-I: ${readPass(dataDirI) === 'poppass-new' ? '新' : '旧のまま'})`);
    // 古い方しか知らなかったPCが保存し直しても、新しいパスワードは押し戻されない
    await httpJson(3990, '/api/sync/now', { method: 'POST' });
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    assert(readPass(dataDir) === 'poppass-new' && readPass(dataDirI) === 'poppass-new', '往復しても新しいパスワードのまま');

    console.log('== 87b. 同期アカウントのどれか1つのパスワードが合っていれば、残りのパスワードは自動で届く ==');
    // Google 2 アカウントのうち片方(USER2)のアプリパスワードが変わった状況を模擬する
    const cfgA87b = await httpJson(APP_PORT, '/api/config');
    const u2A = cfgA87b.accounts.find((a) => a.email === 'user2@example.org');
    const readPassOf = (dir, email) => {
      const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
      return (cfg.accounts.find((a) => a.email === email) || {}).pass;
    };
    imapServer2.users['user2@example.org'].password = 'pass2-new'; // サーバー側で変わった
    await httpJson(3990, '/api/sync/now', { method: 'POST' }).catch(() => {}); // PC-I はまだ旧パスワードのまま
    // PC-A で USER2 だけ入れ直す
    const save87b = await httpJson(APP_PORT, '/api/accounts', {
      method: 'POST',
      body: JSON.stringify({
        id: u2A.id,
        name: u2A.name,
        email: 'user2@example.org',
        user: 'user2@example.org',
        pass: 'pass2-new',
        imap: { host: '127.0.0.1', port: 3141, secure: false },
        smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
      }),
    });
    assert(save87b.ok === true, 'PC-A で片方(USER2)の新しいパスワードを保存できる');
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    // 旧パスワードしか知らない PC-I が先に(取り込む前に)保存だけしても、新しい鍵で暗号化された束を壊さない
    await httpJson(3990, '/api/contacts', { method: 'POST', body: JSON.stringify({ name: '束確認', email: 'bundle-check@example.co.jp' }) });
    await new Promise((r) => setTimeout(r, 4000)); // 連絡先追加で予約された自動送信(2秒後)を待つ
    const bundle87b = await imapCheck(async (client) => {
      const lock = await client.getMailboxLock('SimpleSyncMail');
      try {
        const { simpleParser } = require('mailparser');
        const msgs = [];
        for await (const m of client.fetch('1:*', { uid: true, source: true })) msgs.push(m);
        const last = msgs[msgs.length - 1];
        const parsed = await simpleParser(last.source);
        const att = (parsed.attachments || []).find((a) => a.filename === 'settings.json');
        const d87 = JSON.parse(att.content.toString('utf8'));
        return { primary: d87.passwords || {}, variants: d87.passwordVariants || {} };
      } finally {
        lock.release();
      }
    });
    const decrypt87b = (entry, password) => {
      const crypto = require('crypto');
      const key = crypto.scryptSync(String(password), Buffer.from(entry.salt, 'base64'), 32);
      const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(entry.iv, 'base64'));
      d.setAuthTag(Buffer.from(entry.tag, 'base64'));
      return JSON.parse(Buffer.concat([d.update(Buffer.from(entry.data, 'base64')), d.final()]).toString('utf8'));
    };
    let u2BundleOk = false;
    try {
      const list87 = [...(bundle87b.variants['user2@example.org'] || []), bundle87b.primary['user2@example.org']].filter(Boolean);
      u2BundleOk = list87.some((v) => {
        try {
          return Boolean(decrypt87b(v, 'pass2-new'));
        } catch {
          return false;
        }
      });
    } catch {}
    assert(u2BundleOk, '旧パスワードしか知らないPCが保存しても、新しいパスワードで暗号化された束は上書きされない');
    // PC-I: USER2 は旧パスワードで失敗するが、USER 経由で新しいパスワードが届く
    const syncI87b = await httpJson(3990, '/api/sync/now', { method: 'POST' });
    assert(
      readPassOf(dataDirI, 'user2@example.org') === 'pass2-new',
      `もう片方のアカウント経由で新しいパスワードが届く (PC-I の USER2: ${readPassOf(dataDirI, 'user2@example.org') === 'pass2-new' ? '新' : '旧のまま'})`
    );
    const u2OnI87b = (await httpJson(3990, '/api/config')).accounts.find((a) => a.email === 'user2@example.org');
    const listI87b = await httpJson(3990, `/api/messages?account=${u2OnI87b.id}&mailbox=INBOX`);
    assert(Array.isArray(listI87b.messages || listI87b), '届いたパスワードで実際にそのアカウントに接続できる');
    assert(
      (syncI87b.errors || []).some((e) => /自動で届きます/.test(e)) || (syncI87b.errors || []).length === 0,
      `失敗したアカウントの案内は「他のアカウント経由で自動で届く」になっている (実際: ${(syncI87b.errors || []).join(' / ').slice(0, 120) || 'エラーなし'})`
    );
    // 新しいPC(PC-J)に USER2 の新パスワードだけ入れても、残り(USER・POP3)のパスワードが届く
    const dataDirJ = path.join(tmp, 'dataJ');
    fs.mkdirSync(dataDirJ, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'homeJ'), { recursive: true });
    appProcJ = await startApp({ PORT: '3989', DATA_DIR: dataDirJ, HOME: path.join(tmp, 'homeJ'), NO_BROWSER: '1', SYNC_DISABLED: '1' });
    await httpJson(3989, '/api/accounts', {
      method: 'POST',
      body: JSON.stringify({
        name: '別プロバイダ',
        email: 'user2@example.org',
        user: 'user2@example.org',
        pass: 'pass2-new',
        imap: { host: '127.0.0.1', port: 3141, secure: false },
        smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
      }),
    });
    await httpJson(3989, '/api/sync/now', { method: 'POST' });
    const cfgJ = await httpJson(3989, '/api/config');
    const userOnJ = cfgJ.accounts.find((a) => a.email === USER);
    const popOnJ = cfgJ.accounts.find((a) => a.email === POP_USER);
    assert(
      userOnJ?.hasPass === true && popOnJ?.hasPass === true && readPassOf(dataDirJ, USER) === PASS,
      `新しいPCに1つだけ入れれば残りのパスワードも届く (USER: ${userOnJ?.hasPass ? '有' : '無'}, POP3: ${popOnJ?.hasPass ? '有' : '無'})`
    );

    console.log('== 88. 後からアドレス帳に登録した相手は、一覧の「通信相手」が登録名になる ==');
    await imapCheck(async (client) => {
      await client.append(
        'INBOX',
        `From: later@example.org\r\nTo: ${USER}\r\nSubject: Register later test\r\n` +
          `Date: ${new Date(Date.now() + 60000).toUTCString()}\r\n\r\nname shows up after registering`,
        []
      );
    });
    await page.click('.tab[data-view="mail"]');
    await page.evaluate(async () => {
      state.searchQ = '';
      state.unreadOnly = false;
      state.listFilter = { flagged: false, needsReply: false };
      state.ui.sort = { key: 'date', dir: 'desc' };
      await selectAccount(state.accounts[0].id);
    });
    await page.click('#refresh-btn');
    await page.waitForSelector('#list-items tr:has-text("Register later test")', { timeout: 15000 });
    const rowSel88 = '#list-items tr:has-text("Register later test")';
    const corrBefore = await page.$eval(rowSel88, (tr) => tr.textContent);
    assert(corrBefore.includes('later@example.org'), `登録前はアドレスで表示される (実際: ${corrBefore.slice(0, 60)})`);
    await httpJson(APP_PORT, '/api/contacts', {
      method: 'POST',
      body: JSON.stringify({ name: 'あとから 登録', email: 'later@example.org' }),
    });
    await page.evaluate(() => reloadContacts());
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('#list-items tr')].some(
          (tr) => tr.textContent.includes('Register later test') && tr.textContent.includes('あとから 登録')
        ),
      null,
      { timeout: 10000 }
    ).catch(() => {});
    const corrAfter = await page.$eval(rowSel88, (tr) => tr.textContent);
    assert(
      corrAfter.includes('あとから 登録') && !corrAfter.includes('later@example.org'),
      `登録すると一覧が登録名に置き換わる(再読み込み不要) (実際: ${corrAfter.slice(0, 60)})`
    );
    await page.click(rowSel88);
    await page.waitForSelector('#preview-pane .from-name', { timeout: 10000 });
    const headerName = await page.textContent('#preview-pane .from-name');
    assert(headerName.includes('あとから 登録'), `メール表示のヘッダーも登録名になる (実際: ${headerName.trim()})`);

    console.log('== 89. 接続の自動診断: 段階ごとの結果と対処がその場で出る ==');
    const diagBody = (pass, port = IMAP_PORT) => ({
      name: '診断',
      email: USER,
      user: USER,
      pass,
      type: 'imap',
      imap: { host: '127.0.0.1', port, secure: false },
      smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false },
    });
    const dOk = await httpJson(APP_PORT, '/api/accounts/diagnose', { method: 'POST', body: JSON.stringify(diagBody(PASS)) });
    assert(
      dOk.verdict?.severity === 'ok' && dOk.checks.every((c) => c.ok) && dOk.checks.some((c) => /IMAP ログイン/.test(c.name)),
      `正しい設定なら全段階 ✅ (実際: ${dOk.verdict?.title})`
    );
    const dBad = await httpJson(APP_PORT, '/api/accounts/diagnose', { method: 'POST', body: JSON.stringify(diagBody('wrong-pass')) });
    const loginCheck = dBad.checks.find((c) => /IMAP ログイン/.test(c.name));
    assert(
      loginCheck && loginCheck.ok === false && /NO/.test(loginCheck.detail) && dBad.verdict.severity === 'error' && dBad.verdict.steps.length > 0 && /拒否/.test(dBad.verdict.title),
      `パスワード違いはログイン段階で止まり、サーバーの返答と対処が出る (実際: ${loginCheck?.detail} / ${dBad.verdict?.title})`
    );
    const dPort = await httpJson(APP_PORT, '/api/accounts/diagnose', { method: 'POST', body: JSON.stringify(diagBody(PASS, 3999 + 70)) });
    assert(
      /接続できません/.test(dPort.verdict?.title || '') && dPort.checks.some((c) => !c.ok && /接続/.test(c.name)),
      `ポート違いは接続段階で止まる (実際: ${dPort.verdict?.title})`
    );
    // Google 向けの判定(別アカウントで作ったアプリパスワード・通常パスワードの混同)
    const { explainFailure } = require('../lib/diagnose');
    const netV = explainFailure({ recvHost: 'imap.gmail.com', user: 'x@example.com', pass: 'x', connectError: 'ETIMEDOUT' });
    const tlsV = explainFailure({ recvHost: 'imap.gmail.com', user: 'x@example.com', pass: 'x', tlsError: 'handshake failed' });
    const authV = explainFailure({ recvHost: 'imap.gmail.com', user: 'x@example.com', pass: 'x', loginOk: false, loginText: 'NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)' });
    assert(
      netV.kind === 'network' && tlsV.kind === 'network' && authV.kind === 'account',
      '接続・TLS の失敗は「通信の問題(network)」、認証の失敗はアカウントの問題として区別される(全アカウント同時失敗をネットワーク断と見分けるため)'
    );
    const gA = explainFailure({ recvHost: 'imap.gmail.com', user: 'x@example.com', pass: 'abcd efgh ijkl mnop', loginOk: false, loginText: 'NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)' });
    const gB = explainFailure({ recvHost: 'imap.gmail.com', user: 'x@example.com', pass: 'NormalPassword1', loginOk: false, loginText: 'NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)' });
    const gC = explainFailure({ recvHost: 'imap.gmail.com', user: 'x@example.com', pass: 'abcdefghijklmnop', loginOk: false, loginText: 'NO [ALERT] Application-specific password required' });
    assert(
      gA.steps.some((t) => t.includes('別の Google アカウント')) && gB.steps.some((t) => t.includes('英字16文字')) && /アプリパスワードが必要/.test(gC.title),
      'Google の典型的な失敗(別アカウントのアプリパスワード・通常パスワード・アプリパスワード必須)を言い分ける'
    );
    // 画面: 保存に失敗したら自動で診断結果が出る
    await page.click('#settings-btn');
    await page.waitForSelector('#settings-dialog[open]');
    await page.click('#account-list .acc');
    await page.fill('#cfg-pass', 'wrong-pass');
    await page.click('#settings-form button.primary');
    await page.waitForFunction(() => document.querySelector('#diag-result .verdict'), null, { timeout: 60000 });
    const diagText = await page.textContent('#diag-result');
    const diagHasVerdict = await page.$eval('#diag-result .verdict', (el) => el.querySelectorAll('li').length > 0 || /問題は見つかりません/.test(el.textContent));
    assert(
      /診断結果/.test(diagText) && diagHasVerdict,
      `保存に失敗すると設定画面に診断結果と対処が自動で出る (実際: ${diagText.replace(/\s+/g, ' ').slice(0, 120)})`
    );
    await page.click('#settings-dialog .cancel');

    console.log('== 90. 接続できないアカウントは自動で診断され、画面上部に原因と対処が出る ==');
    pop3Auth.reject = true; // サーバー側でパスワードが拒否される状態
    await httpJson(APP_PORT, `/api/messages?account=${popAccA79.id}&mailbox=INBOX`); // 受信に失敗 → 自動診断が走る
    let health90 = null;
    for (let i = 0; i < 40; i++) {
      health90 = await httpJson(APP_PORT, '/api/health');
      const a = health90.accounts.find((x) => x.id === popAccA79.id);
      if (a?.failing && a.diagnosis) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    const popHealth = health90.accounts.find((x) => x.id === popAccA79.id);
    assert(
      popHealth?.failing === true && popHealth.diagnosis?.verdict?.steps?.length > 0 && /拒否/.test(popHealth.diagnosis.verdict.title),
      `受信に失敗したアカウントは自動で診断される (実際: ${popHealth?.diagnosis?.verdict?.title})`
    );
    await page.evaluate(() => refreshHealth());
    await page.waitForFunction(() => !document.querySelector('#health-banner').hidden, null, { timeout: 10000 });
    const bannerText = await page.textContent('#health-banner');
    assert(/に接続できません/.test(bannerText) && /拒否/.test(bannerText), `画面上部に「接続できません」と原因が出る (実際: ${bannerText.replace(/\s+/g, ' ').slice(0, 80)})`);
    await page.click('#health-banner .health-steps-btn');
    const stepsCount = await page.$$eval('#health-banner .health-steps li', (els) => els.length);
    assert(stepsCount > 0, `「対処を見る」で手順が展開される (${stepsCount} 項目)`);
    // 復旧したら案内は消える
    pop3Auth.reject = false;
    await new Promise((r) => setTimeout(r, 3500)); // 認証失敗後の休止(テストでは3秒)が明けるのを待つ
    await httpJson(APP_PORT, `/api/messages?account=${popAccA79.id}&mailbox=INBOX`);
    await page.evaluate(() => refreshHealth());
    await page.waitForFunction(() => document.querySelector('#health-banner').hidden, null, { timeout: 10000 }).catch(() => {});
    const hidden90 = await page.$eval('#health-banner', (el) => el.hidden);
    assert(hidden90 === true, '接続が回復すると案内は自動で消える');

    // バージョン表示(更新の反映確認用)
    const verText = await page.textContent('#app-version');
    const verOnly = verText.split(' ')[0]; // 版の番号だけ(職員用の版では後ろに呼び名が付く)
    const presetFile91 = path.join(__dirname, '..', 'org-presets.json');
    const staffLabel = fs.existsSync(presetFile91) ? JSON.parse(fs.readFileSync(presetFile91, 'utf8'))[0]?.editionLabel || '職員用' : '';
    assert(/^v\d+\.\d+\.\d+/.test(verText) && verText.replace(/^v[\d.]+/, '') === (staffLabel ? ` ${staffLabel}` : ''), `ステータスバーにバージョンが表示される(職員用の版だけ呼び名を添える) (実際: ${verText})`);

    console.log('== 92. 二重送信の防止(同じ画面からの送り直し・同じ内容・送信中) ==');
    const accA92 = (await httpJson(APP_PORT, '/api/config')).accounts.find((a) => a.email === USER);
    const mail92 = { account: accA92.id, to: 'dup@example.org', subject: '二重送信テスト', text: '同じ内容を2回', sendId: 'send-92-a' };
    const before92 = smtpReceived.length;
    const r92a = await httpJson(APP_PORT, '/api/send', { method: 'POST', body: JSON.stringify(mail92) });
    const r92b = await httpJson(APP_PORT, '/api/send', { method: 'POST', body: JSON.stringify(mail92) });
    assert(r92a.ok === true && !r92a.duplicate && r92b.ok === true && r92b.duplicate === true && smtpReceived.length === before92 + 1,
      `同じ画面(sendId)からの送り直しは 1 通しか送られない (SMTP 受信 ${smtpReceived.length - before92} 通)`);
    const r92c = await fetch(`http://localhost:${APP_PORT}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...mail92, sendId: 'send-92-other-window' }),
    });
    const j92c = await r92c.json();
    assert(r92c.status === 409 && /秒前に送信済み/.test(j92c.error) && smtpReceived.length === before92 + 1,
      `別の窓から同じ内容を 2 分以内に送ると止まる (実際: ${r92c.status} ${j92c.error || ''})`);
    const r92d = await httpJson(APP_PORT, '/api/send', { method: 'POST', body: JSON.stringify({ ...mail92, text: '内容が違えば送れる', sendId: 'send-92-b' }) });
    assert(r92d.ok === true && !r92d.duplicate && smtpReceived.length === before92 + 2, '内容が違うメールは普通に送れる');
    // 同時に 2 回来た場合(送信中)も 1 通
    const mail92e = { account: accA92.id, to: 'dup2@example.org', subject: '同時送信', text: '同時に2回', sendId: 'send-92-e' };
    const both = await Promise.all([
      fetch(`http://localhost:${APP_PORT}/api/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(mail92e) }),
      fetch(`http://localhost:${APP_PORT}/api/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(mail92e) }),
    ]);
    const statuses92 = both.map((r) => r.status).sort();
    assert(statuses92.join(',') === '200,409' && smtpReceived.length === before92 + 3, `同時に 2 回押しても 1 通だけ送られる (応答: ${statuses92.join(',')})`);
    const log92 = await httpJson(APP_PORT, '/api/sent-log');
    assert(log92.length >= 3 && log92[0].to === 'dup2@example.org' && !('text' in log92[0]), '送信記録(本文なし)が残り、切り分けに使える');

    console.log('== 90b. 開いている画面を本体が把握し、アイコンの押し直しで二重に開かない ==');
    const pres90 = await httpJson(APP_PORT, '/api/presence');
    assert(pres90.windows >= 1, `開いているメイン画面が数えられている (実際: ${pres90.windows})`);
    await httpJson(APP_PORT, '/api/presence/focus', { method: 'POST' });
    await page.waitForFunction(() => /この画面をそのまま使ってください/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 25000 }).catch(() => {});
    assert(/この画面をそのまま使ってください/.test(await page.textContent('#toast')), 'アイコンの押し直しを、開いている画面に知らせる');

    console.log('== 91. 新しい版があると画面上部に版数つきで案内が出て、「あとで」で閉じられる ==');
    // 監視役(scripts/start.js)が書く mailapp-update.json を本体のフォルダに置いて見せる
    const updPath = path.join(__dirname, '..', 'mailapp-update.json');
    const updBackup = fs.existsSync(updPath) ? fs.readFileSync(updPath) : null;
    try {
      fs.writeFileSync(updPath, JSON.stringify({ available: true, availableVersion: '9.9.9-test', checkedAt: Date.now() }));
      const health91 = await httpJson(APP_PORT, '/api/health');
      assert(
        health91.version === verOnly.slice(1) && health91.update?.availableVersion === '9.9.9-test',
        '/api/health が本体の版と新しい版の情報を返す(画面の読み込み直しと案内に使う)'
      );
      await page.evaluate(() => refreshHealth());
      await page.waitForFunction(() => !document.querySelector('#update-banner').hidden, null, { timeout: 10000 });
      const updText = await page.textContent('#update-banner');
      assert(
        /新しい版 v9\.9\.9-test/.test(updText) && updText.includes(verOnly) && /今すぐ更新して立ち上げ直す/.test(updText),
        `上部に「新しい版 v○」と現在の版、「今すぐ更新」ボタンが出る (実際: ${updText.replace(/\s+/g, ' ').slice(0, 100)})`
      );
      // 右下の版数: 新しい版があるあいだは「いまの版 (クリックで更新)」を赤地に白い字で出す
      const ver91 = await page.$eval('#app-version', (el) => {
        const cs = getComputedStyle(el);
        return { text: el.textContent, bg: cs.backgroundColor, color: cs.color, title: el.title };
      });
      assert(
        ver91.text === `${verText} (クリックで更新)` && ver91.bg === 'rgb(198, 40, 40)' && ver91.color === 'rgb(255, 255, 255)' && /新しい版 v9\.9\.9-test/.test(ver91.title),
        `新しい版があるとき、右下の版数は「いまの版 (クリックで更新)」を赤地に白い字で出す (実際: ${JSON.stringify(ver91).slice(0, 150)})`
      );
      await page.screenshot({ path: path.join(SHOT_DIR, '91-version-update.png') });
      await page.click('#update-banner-later');
      await page.evaluate(() => refreshHealth());
      await new Promise((r) => setTimeout(r, 500));
      assert(await page.$eval('#update-banner', (el) => el.hidden), '「あとで」を押すと同じ版のうちは出てこない');
      assert((await page.textContent('#app-version')) === `${verText} (クリックで更新)`, '「あとで」にしても、右下の版数は「クリックで更新」のまま(あとから押して更新できる)');
      // 設定画面の「同期の状況」にも版数つきで出る
      await page.click('#settings-btn');
      await page.waitForSelector('#settings-dialog[open]');
      await page.waitForFunction(() => /新しい版 v9\.9\.9-test/.test(document.querySelector('#sync-status')?.textContent || ''), null, { timeout: 10000 });
      assert(true, '「同期の状況」にも新しい版の版数が出る');
      await page.click('#settings-dialog .cancel');
      // 新しい版が無い(最新版)ときも「いま更新を確認する」ボタンがあり、1時間ごとの確認を待たずに確かめられる
      fs.writeFileSync(updPath, JSON.stringify({ available: false, availableVersion: '', checkedAt: Date.now() }));
      await page.evaluate(() => refreshHealth());
      const ver91l = await page.$eval('#app-version', (el) => ({ text: el.textContent, bg: getComputedStyle(el).backgroundColor, cls: el.className }));
      assert(ver91l.text === `${verText} (最新版)` && ver91l.bg !== 'rgb(198, 40, 40)' && !/update-available/.test(ver91l.cls), `最新版と確かめられているときは「いまの版 (最新版)」と出す(赤くしない) (実際: ${JSON.stringify(ver91l)})`);
      await page.screenshot({ path: path.join(SHOT_DIR, '91-version-latest.png') });
      // 読み込み直した直後から出る(最初の確認を待たない)
      await page.reload();
      await page.waitForFunction(() => /最新版/.test(document.querySelector('#app-version')?.textContent || ''), null, { timeout: 10000 }).catch(() => {});
      assert((await page.textContent('#app-version')) === `${verText} (最新版)`, '画面を開いた直後から「(最新版)」が出る');
      // 確かめられなかったとき(失敗)は、最新かどうか分からないので版数だけ
      fs.writeFileSync(updPath, JSON.stringify({ available: null, error: 'network', checkedAt: Date.now() }));
      await page.evaluate(() => refreshHealth());
      assert((await page.textContent('#app-version')) === verText, '更新を確かめられなかったときは、版数だけを出す(「最新版」とは出さない)');
      fs.writeFileSync(updPath, JSON.stringify({ available: false, availableVersion: '', checkedAt: Date.now() }));
      await page.evaluate(() => refreshHealth());
      await page.click('#settings-btn');
      await page.waitForSelector('#settings-dialog[open]');
      await page.waitForFunction(() => document.querySelector('#update-check-btn'), null, { timeout: 10000 });
      assert(true, '最新版のときも「同期の状況」に「🔄 いま更新を確認する」ボタンが出る');
      await page.click('#update-check-btn');
      await page.waitForFunction(() => /起動スクリプト/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 10000 }).catch(() => {});
      const toast91 = await page.textContent('#toast');
      assert(/起動スクリプト/.test(toast91), `監視役なしで押すと理由が出る (実際: ${toast91.slice(0, 60)})`);
      await page.click('#settings-dialog .cancel');
      // 右下の版数をクリックしても同じ更新確認ができる(設定を開かなくてよい)
      await page.click('#app-version');
      await page.waitForFunction(() => /起動スクリプト/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 10000 }).catch(() => {});
      const toast91b = await page.textContent('#toast');
      assert(/起動スクリプト/.test(toast91b), '右下の版数をクリックしても更新確認が走る');
      let versionRestored = false;
      try {
        await page.waitForFunction(() => /^v\d/.test(document.querySelector('#app-version')?.textContent || ''), null, { timeout: 5000 });
        versionRestored = true;
      } catch {}
      assert(versionRestored && (await page.textContent('#app-version')) === `${verText} (最新版)`, `確認が終わると右下の表示は「更新しています…」のままにならず版数に戻る (実際: ${await page.textContent('#app-version')})`);
    } finally {
      if (updBackup) fs.writeFileSync(updPath, updBackup);
      else fs.rmSync(updPath, { force: true });
    }

    console.log('== 93. Google でログイン(OAuth): アプリパスワード無しで受信・送信でき、既存の方式と併存する ==');
    const dataDirK = path.join(tmp, 'dataK');
    fs.mkdirSync(dataDirK, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'homeK'), { recursive: true });
    appProcK = await startApp({ PORT: '3987', DATA_DIR: dataDirK, HOME: path.join(tmp, 'homeK'), NO_BROWSER: '1', SYNC_DISABLED: '1' });
    // 既存方式(パスワード)のアカウントも持つ(= 併存。これが共有の鍵にもなる)
    await httpJson(3987, '/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ name: 'テスト 太郎', email: USER, user: USER, pass: PASS, imap: { host: '127.0.0.1', port: IMAP_PORT, secure: false }, smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false } }),
    });
    // OAuth 方式のアカウントを「ログイン待ち」で作る
    const addO = await httpJson(3987, '/api/accounts', {
      method: 'POST',
      body: JSON.stringify({ name: 'Google 太郎', email: OAUTH_USER, user: OAUTH_USER, auth: 'oauth', pass: '', imap: { host: '127.0.0.1', port: IMAP_PORT, secure: false }, smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false } }),
    });
    assert(addO.ok === true && addO.account.auth === 'oauth' && addO.account.hasPass === false, 'OAuth 方式のアカウントをログイン待ちで作れる');
    const oid = addO.account.id;
    const startNoCfg = await fetch(`http://127.0.0.1:3987/api/oauth/google/start?account=${oid}`, { redirect: 'manual' });
    assert(startNoCfg.status === 400 && /クライアント ID/.test(await startNoCfg.text()), 'クライアント設定が無いうちはログインを始められず理由が出る');
    const cfgSave = await httpJson(3987, '/api/oauth/google', { method: 'POST', body: JSON.stringify({ clientId: 'test-client', clientSecret: 'test-secret' }) });
    const cfgGet = await httpJson(3987, '/api/oauth/google');
    assert(cfgSave.ok === true && cfgGet.configured === true && cfgGet.clientId === 'test-client' && !('clientSecret' in cfgGet), 'クライアント ID/シークレットを保存でき、シークレットは画面に返さない');
    // ログインの流れ: 入口 → (Google の許可画面=モック) → 戻り先 → 保存
    const runOauth = async (port, accountId) => {
      const start = await fetch(`http://127.0.0.1:${port}/api/oauth/google/start?account=${accountId}`, { redirect: 'manual' });
      if (start.status !== 302) return { status: start.status, text: await start.text() };
      const authUrl = start.headers.get('location');
      const auth = await fetch(authUrl, { redirect: 'manual' });
      const back = await fetch(auth.headers.get('location'), { redirect: 'manual' });
      return { status: back.status, text: await back.text(), authUrl };
    };
    const flow1 = await runOauth(3987, oid);
    const q = oauthMock.lastAuth || {};
    assert(flow1.status === 200 && /Google でログインできました/.test(flow1.text), `ログインの戻り先で保存され、完了画面が出る (実際: ${flow1.status})`);
    assert(q.login_hint === OAUTH_USER && q.code_challenge_method === 'S256' && /mail\.google\.com/.test(q.scope) && q.access_type === 'offline' && q.prompt === 'consent', 'Google へは正しいアカウントの指定(login_hint)・PKCE・オフライン許可付きで送る');
    const accO = (await httpJson(3987, '/api/config')).accounts.find((a) => a.id === oid);
    assert(accO.auth === 'oauth' && accO.hasPass === true && accO.oauthEmail === OAUTH_USER, 'ログイン後は OAuth で使える状態(更新トークン保存済み)になる');
    const listO = await httpJson(3987, `/api/messages?account=${oid}&mailbox=INBOX`);
    assert(Array.isArray(listO.messages || listO), 'アプリパスワード無しで受信できる(IMAP XOAUTH2)');
    const sentBefore93 = smtpReceived.length;
    const sendO = await httpJson(3987, '/api/send', { method: 'POST', body: JSON.stringify({ account: oid, to: 'oauth-dest@example.org', subject: 'OAuth 送信', text: 'XOAUTH2 で送る', sendId: 'send-93' }) });
    assert(sendO.ok === true && smtpReceived.length === sentBefore93 + 1, 'アプリパスワード無しで送信できる(SMTP XOAUTH2)');
    const diagO = await httpJson(3987, '/api/accounts/diagnose', { method: 'POST', body: JSON.stringify({ id: oid, user: OAUTH_USER, imap: { host: '127.0.0.1', port: IMAP_PORT, secure: false }, smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false } }) });
    assert(diagO.verdict?.severity === 'ok' && diagO.checks.some((c) => /アクセストークン/.test(c.name) && c.ok) && diagO.checks.some((c) => /Google でログイン/.test(c.name) && c.ok), `診断も OAuth で通る (実際: ${diagO.verdict?.title})`);
    // 別の Google アカウントでログインしてしまったら拒否される(アドレスの取り違えを構造的に防ぐ)
    oauthMock.email = 'someone-else@example.com';
    const flow2 = await runOauth(3987, oid);
    oauthMock.email = OAUTH_USER;
    const accO2 = (await httpJson(3987, '/api/config')).accounts.find((a) => a.id === oid);
    assert(flow2.status === 400 && /別の Google アカウント/.test(flow2.text) && /someone-else@example\.com/.test(flow2.text) && accO2.hasPass === true, '別のアカウントでログインすると拒否され、元の状態を壊さない');
    // 共有: PC-K → PC-A に、OAuth のアカウント・更新トークン・クライアント設定が届く
    await httpJson(3987, '/api/sync/now', { method: 'POST' });
    await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
    const accOA = (await httpJson(APP_PORT, '/api/config')).accounts.find((a) => a.email === OAUTH_USER);
    const cfgA = await httpJson(APP_PORT, '/api/oauth/google');
    assert(accOA?.auth === 'oauth' && accOA.hasPass === true && cfgA.configured === true, `OAuth のアカウントと許可(更新トークン)・クライアント設定が他のPCへ届く (実際: ${JSON.stringify({ auth: accOA?.auth, hasPass: accOA?.hasPass, cfg: cfgA.configured })})`);
    const listOA = await httpJson(APP_PORT, `/api/messages?account=${accOA.id}&mailbox=INBOX`);
    assert(Array.isArray(listOA.messages || listOA), '届いた許可で他のPCからも受信できる(各PCでログインし直す必要がない)');
    // 画面: 設定画面に方式が出て、「Google でログインし直す」で許可画面(モック)を経て完了画面が出る
    await page.evaluate(() => reloadConfig()); // 同期で増えたアカウントを画面側にも反映
    await page.click('#settings-btn');
    await page.waitForSelector('#settings-dialog[open]');
    await page.waitForSelector(`#account-list .acc[data-id="${accOA.id}"]`, { timeout: 10000 });
    await page.click(`#account-list .acc[data-id="${accOA.id}"]`);
    await page.waitForFunction(() => document.querySelector('#cfg-auth')?.value === 'oauth', null, { timeout: 5000 }).catch(() => {});
    const authSel = await page.$eval('#cfg-auth', (el) => el.value);
    const oauthStatus = await page.textContent('#oauth-status');
    const passGone = await page.$eval('#cfg-pass-label', (el) => el.hidden && getComputedStyle(el).display === 'none');
    assert(authSel === 'oauth' && /ログイン済み/.test(oauthStatus) && passGone, `設定画面に「Google でログイン済み」と出てパスワード欄は見えなくなる (実際: ${oauthStatus.slice(0, 50)} / 欄が消えた=${passGone})`);
    const popupO = await popupFor(() => page.click('#oauth-login-btn'));
    await popupO.waitForFunction(() => /ログインできました/.test(document.body.textContent), null, { timeout: 15000 }).catch(() => {});
    const popupText = await popupO.evaluate(() => document.body.textContent).catch(() => '');
    assert(/ログインできました/.test(popupText), '画面の「Google でログイン」から許可画面を経て完了画面が出る');
    await popupO.close().catch(() => {});
    // 新しいアカウントを独自ドメインの Google アカウント(Google Workspace)で追加: サーバーの欄を自分で埋めなくても進める。
    // (以前は欄が空だと、画面の外に注意が出るだけで「押しても何も動かない」ように見えた)
    await page.waitForFunction(() => !oauthLoginRunning, null, { timeout: 20000 }).catch(() => {}); // 直前のログインの後始末(画面の更新)が済むのを待つ
    await page.evaluate(() => openSettings(null));
    await page.selectOption('#cfg-auth', 'oauth');
    await page.click('#oauth-login-btn'); // メールアドレスが空
    await page.waitForFunction(() => /メールアドレスを入力してから/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
    assert(/メールアドレスを入力してから/.test(await page.textContent('#toast')) && /メールアドレスを入力してから/.test(await page.textContent('#settings-error')), 'メールアドレスが空のまま押すと、理由が通知にも出る(何も起きないように見えない)');
    await page.fill('#cfg-user', 'support@workspace-example.org');
    await page.locator('#cfg-user').blur();
    assert((await page.inputValue('#cfg-imap-host')) === '', '独自ドメインのアドレスは、ドメインからはサーバーを決められない(欄は空)');
    await page.selectOption('#cfg-auth', 'password');
    await page.selectOption('#cfg-auth', 'oauth');
    const hostsO = await page.evaluate(() => [document.querySelector('#cfg-imap-host').value, document.querySelector('#cfg-imap-port').value, document.querySelector('#cfg-smtp-host').value]);
    assert(hostsO[0] === 'imap.gmail.com' && hostsO[1] === '993' && hostsO[2] === 'smtp.gmail.com', `「Google でログイン」を選ぶと Google のサーバー設定が自動で入る (実際: ${hostsO.join(' / ')})`);
    // 欄を空に戻しても、ボタンを押した時点で補って保存へ進む。保存で断られたら、その理由も通知に出る
    await page.evaluate(() => { document.querySelector('#cfg-imap-host').value = ''; document.querySelector('#cfg-smtp-host').value = ''; });
    let posted93 = null;
    await page.route('**/api/accounts', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      posted93 = JSON.parse(route.request().postData() || '{}');
      await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'テスト用: 保存できません' }) });
    });
    await page.click('#oauth-login-btn');
    await page.waitForFunction(() => /テスト用: 保存できません/.test(document.querySelector('#toast')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
    await page.unroute('**/api/accounts');
    assert(posted93 && posted93.auth === 'oauth' && posted93.imap.host === 'imap.gmail.com' && posted93.smtp.host === 'smtp.gmail.com' && posted93.user === 'support@workspace-example.org',
      `サーバーの欄が空でも、押せば Google の設定を補って保存へ進む (実際: ${posted93?.imap?.host} / ${posted93?.smtp?.host})`);
    assert(/テスト用: 保存できません/.test(await page.textContent('#toast')), '保存で断られたときの理由も通知に出る');
    await page.click('#settings-dialog .cancel');
    // 許可が取り消されたら、原因と「ログインし直す」が案内される
    oauthMock.revoked = true;
    const diagRevoked = await httpJson(3987, '/api/accounts/diagnose', { method: 'POST', body: JSON.stringify({ id: oid, user: OAUTH_USER, imap: { host: '127.0.0.1', port: IMAP_PORT, secure: false }, smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false } }) });
    oauthMock.revoked = false;
    assert(/Google のログインが使えません/.test(diagRevoked.verdict?.title || '') && diagRevoked.verdict.steps.some((t) => /ログインし直して/.test(t)), `許可が取り消されると「ログインし直す」が案内される (実際: ${diagRevoked.verdict?.title})`);
    // パスワード方式に戻せる(戻すとパスワード未設定になる)
    const revert = await httpJson(3987, `/api/accounts/${oid}/auth-method`, { method: 'POST', body: JSON.stringify({ auth: 'password' }) });
    assert(revert.ok === true && revert.account.auth === 'password' && revert.account.hasPass === false, 'パスワード方式に戻せる(戻した後はパスワードの入力待ち)');
    // 既存のパスワード方式のアカウントはそのまま使える(併存)
    const accU = (await httpJson(3987, '/api/config')).accounts.find((a) => a.email === USER);
    const listU = await httpJson(3987, `/api/messages?account=${accU.id}&mailbox=INBOX`);
    assert(accU.auth === 'password' && accU.hasPass === true && Array.isArray(listU.messages || listU), '同じアプリ内でパスワード方式のアカウントは今までどおり使える');

    console.log('== 94. Google でログインした PC が 2 台: 束を壊し合わず、もとの PC を操作しなくても残りのパスワードが自動で届く ==');
    // 別の IMAP サーバー(同期データの置き場を他の節と分ける)。Google ログインのアカウントと、
    // パスワードの Gmail を想定したアカウント
    const U3B = 'u3b@example.net';
    const IMAP3_PORT = 3149;
    imapServer3 = hoodiecrow({
      plugins: ['ID', 'SASL-IR', 'ENABLE', 'IDLE', 'SPECIAL-USE', 'NAMESPACE', 'XOAUTH2'],
      storage: { INBOX: { messages: [] }, '': { separator: '/', folders: { Sent: { 'special-use': '\\Sent' } } } },
      users: {
        [OAUTH3]: { password: 'no-password-login-' + Math.random(), xoauth2: { accessToken: OAUTH3_TOKEN } },
        [U3B]: { password: 'u3b-pass' },
      },
    });
    await new Promise((r) => imapServer3.listen(IMAP3_PORT, '127.0.0.1', () => r()));
    const srv3 = { imap: { host: '127.0.0.1', port: IMAP3_PORT, secure: false }, smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false } };
    const mkPc = async (name, port, extraEnv = {}) => {
      const dir = path.join(tmp, name);
      fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
      return startApp({ PORT: String(port), DATA_DIR: dir, HOME: path.join(dir, 'home'), NO_BROWSER: '1', SYNC_DISABLED: '1', JOIN_REPUBLISH_MS: '1', JOIN_MANUAL_AFTER_MS: '0', JOIN_VERIFY_RETRY_MS: '0', ...extraEnv });
    };
    const login94 = async (port, accountId) => {
      oauthMock.email = OAUTH3;
      const start = await fetch(`http://127.0.0.1:${port}/api/oauth/google/start?account=${accountId}`, { redirect: 'manual' });
      const auth = await fetch(start.headers.get('location'), { redirect: 'manual' });
      const back = await fetch(auth.headers.get('location'), { redirect: 'manual' });
      oauthMock.email = OAUTH_USER;
      return back.status;
    };
    const readDoc94 = async () => {
      const c = new ImapFlow({ host: '127.0.0.1', port: IMAP3_PORT, secure: false, auth: { user: U3B, pass: 'u3b-pass' }, logger: false });
      await c.connect();
      try {
        const lock = await c.getMailboxLock('SimpleSyncMail');
        try {
          const { simpleParser } = require('mailparser');
          const msgs = [];
          for await (const m of c.fetch('1:*', { uid: true, source: true })) msgs.push(m);
          const parsed = await simpleParser(msgs[msgs.length - 1].source);
          return JSON.parse(parsed.attachments.find((a) => a.filename === 'settings.json').content.toString('utf8'));
        } finally {
          lock.release();
        }
      } finally {
        await c.logout().catch(() => {});
      }
    };
    const hasPass94 = async (port, email) => ((await httpJson(port, '/api/config')).accounts.find((a) => a.email === email) || {}).hasPass === true;
    // PC1: Google でログイン(OAUTH3)+ パスワードの Gmail(U3B)+ GMO 相当の POP3。全部使える
    appProcL = await mkPc('pcL', 3985);
    await httpJson(3985, '/api/oauth/google', { method: 'POST', body: JSON.stringify({ clientId: 'test-client', clientSecret: 'test-secret' }) });
    const l1 = await httpJson(3985, '/api/accounts', { method: 'POST', body: JSON.stringify({ name: 'Google 3', email: OAUTH3, user: OAUTH3, auth: 'oauth', pass: '', ...srv3 }) });
    const loginL = await login94(3985, l1.account.id);
    await httpJson(3985, '/api/accounts', { method: 'POST', body: JSON.stringify({ name: 'Gmail B', email: U3B, user: U3B, pass: 'u3b-pass', ...srv3 }) });
    await httpJson(3985, '/api/accounts', { method: 'POST', body: JSON.stringify({ name: '病院', email: POP_USER, user: POP_USER, pass: pop3Auth.pass || POP_PASS, type: 'pop3', imap: { host: '127.0.0.1', port: POP3_PORT, secure: false }, smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false } }) });
    await httpJson(3985, '/api/sync/now', { method: 'POST' });
    assert(loginL === 200 && (await hasPass94(3985, OAUTH3)) && (await hasPass94(3985, U3B)) && (await hasPass94(3985, POP_USER)), 'PC1 は Google でログインしたアカウントを含め全部使える');
    // PC2: Google でログインだけする(更新トークンは PC1 と別のもの)
    appProcM = await mkPc('pcM', 3984);
    await httpJson(3984, '/api/oauth/google', { method: 'POST', body: JSON.stringify({ clientId: 'test-client', clientSecret: 'test-secret' }) });
    const m1 = await httpJson(3984, '/api/accounts', { method: 'POST', body: JSON.stringify({ name: 'Google 3', email: OAUTH3, user: OAUTH3, auth: 'oauth', pass: '', ...srv3 }) });
    const loginM = await login94(3984, m1.account.id);
    const rtL = JSON.parse(fs.readFileSync(path.join(tmp, 'pcL', 'config.json'), 'utf8')).accounts.find((a) => a.email === OAUTH3).pass;
    const rtM = JSON.parse(fs.readFileSync(path.join(tmp, 'pcM', 'config.json'), 'utf8')).accounts.find((a) => a.email === OAUTH3).pass;
    assert(loginM === 200 && rtL && rtM && rtL !== rtM, `2 台目の Google ログインは別の更新トークンになる(実際の Google と同じ) (${rtL} / ${rtM})`);
    await httpJson(3984, '/api/sync/now', { method: 'POST' });
    await new Promise((r) => setTimeout(r, 2500)); // 依頼の送信(予約)を待つ
    assert(!(await hasPass94(3984, U3B)) && !(await hasPass94(3984, POP_USER)), 'PC2 はまだ残りのパスワードを開けない(PC1 の鍵を持たないため)');
    // PC1 がもう一度同期しても、PC2 の束で PC1 の束が壊れていない(以前は上書きし合っていた)
    await httpJson(3985, '/api/sync/now', { method: 'POST' });
    await httpJson(3984, '/api/sync/now', { method: 'POST' });
    const doc94 = await readDoc94();
    const v94 = doc94.passwordVariants?.[OAUTH3] || [];
    assert(v94.length >= 2 && v94.every((v) => v.kid && v.keys), `Google ログインのアカウントの束が PC ごとに別々に残る (束 ${v94.length} 個)`);
    const decrypt94 = (entry, password) => {
      const crypto = require('crypto');
      const key = crypto.scryptSync(String(password), Buffer.from(entry.salt, 'base64'), 32);
      const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(entry.iv, 'base64'));
      d.setAuthTag(Buffer.from(entry.tag, 'base64'));
      return JSON.parse(Buffer.concat([d.update(Buffer.from(entry.data, 'base64')), d.final()]).toString('utf8'));
    };
    const pc1Bundle = v94.map((v) => { try { return decrypt94(v, rtL); } catch { return null; } }).find(Boolean);
    assert(pc1Bundle && pc1Bundle[U3B] && pc1Bundle[POP_USER], 'PC1 の束(全パスワード入り)は壊されずに残っている');
    // PC2 は依頼(Google ログインの証明付き)を置き、PC1 は次の同期で証明を Google に照合して自動で渡す。人の操作は不要
    const hM = await httpJson(3984, '/api/health');
    assert(hM.join?.waiting?.code && hM.join.waiting.missing.includes(U3B) && hM.join.waiting.missing.includes(POP_USER), `PC2 は届いていないパスワードの受け渡しを依頼して待つ (足りない: ${(hM.join?.waiting?.missing || []).join(', ')})`);
    const diagM = hM.join.waiting.diag;
    assert(diagM && diagM.givers.length === 1 && diagM.canProve === true && diagM.proofSent === true && !diagM.oldPeer, `待っている間、どの PC に頼んだか・どこまで進んだかが分かる (実際: ${JSON.stringify(diagM)})`);
    const why94 = await page.evaluate((w) => ({
      sent: joinWaitingReason(w),
      old: joinWaitingReason({ diag: { oldPeer: { host: 'PC-OLD', version: '1.14.54' }, givers: [], canProve: true } }),
      none: joinWaitingReason({ diag: { givers: [], canProve: true } }),
      noProof: joinWaitingReason({ diag: { givers: ['PC-A'], canProve: false } }),
    }), hM.join.waiting);
    assert(/受け渡しを頼みました/.test(why94.sent) && /PC-OLD/.test(why94.old) && /v1\.14\.54/.test(why94.old) && /更新してください/.test(why94.old) && /まだ見つかりません/.test(why94.none) && /自動では受け取れません/.test(why94.noProof) && !/許可/.test(why94.noProof + why94.sent),
      `届かない理由と次にすることを画面に出す(古い版の PC がいる/持っている PC が見つからない/頼んだ) (実際: ${why94.sent})`);
    const docReq = await readDoc94();
    const myReq94 = Object.values(docReq.joinRequests || {})[0];
    assert(myReq94 && Object.keys(myReq94.proofs || {}).length === 1 && !JSON.stringify(myReq94).includes(OAUTH3_TOKEN), '依頼にはログインの証明が付き、証明は PC1 あてに暗号化されている(同期データからは読めない)');
    await httpJson(3985, '/api/sync/now', { method: 'POST' }); // PC1 の定期同期に相当(画面の操作なし)
    const hL = await httpJson(3985, '/api/health');
    assert((hL.join?.requests || []).length === 0, 'PC1 には「許可」を出さずに自動で渡す(証明を Google に照合して本物と確認)');
    const page94 = await browser.newPage();
    page94.on('pageerror', (e) => errors.push(e.message));
    // PC2: 次の同期で受け取り、残りの全部が使えるようになる
    await httpJson(3984, '/api/sync/now', { method: 'POST' });
    assert((await hasPass94(3984, U3B)) && (await hasPass94(3984, POP_USER)), 'PC2 は人の操作なしで残りのパスワード(Gmail・POP3)を受け取る');
    const listM = await httpJson(3984, `/api/messages?account=${(await httpJson(3984, '/api/config')).accounts.find((a) => a.email === U3B).id}&mailbox=INBOX`);
    assert(Array.isArray(listM.messages || listM), '受け取ったパスワードで PC2 から実際に受信できる');
    const rtM2 = JSON.parse(fs.readFileSync(path.join(tmp, 'pcM', 'config.json'), 'utf8')).accounts.find((a) => a.email === OAUTH3).pass;
    assert(rtM2 === rtM, 'PC2 は自分の Google ログイン(更新トークン)をそのまま使い続ける');
    const hM2 = await httpJson(3984, '/api/health');
    assert(!hM2.join?.waiting, 'PC2 の「待っています」は消える');
    // 片付け: 依頼と受け渡しが同期データから消える。PC1 のパスワードは変わらない
    await new Promise((r) => setTimeout(r, 2500));
    await httpJson(3984, '/api/sync/now', { method: 'POST' });
    await httpJson(3985, '/api/sync/now', { method: 'POST' });
    const doc94b = await readDoc94();
    assert(Object.keys(doc94b.joinRequests || {}).length === 0 && Object.keys(doc94b.joinGrants || {}).length === 0, '受け渡しが済むと依頼と受け渡しのデータは同期データから消える');
    const hL2 = await httpJson(3985, '/api/health');
    assert((hL2.join?.requests || []).length === 0 && (await hasPass94(3985, U3B)) && (await hasPass94(3985, OAUTH3)), 'PC1 の「許可」は消え、PC1 はそのまま全部使える');
    // 証明が確かめられない依頼(Google が本物と認めない等)は自動では渡さず、画面の「許可/拒否」に回る
    // (ここでは、別のアプリ向けに発行されたログインの証を持ってきた場合を再現する)
    oauthMock.idTokenAud = 'other-client';
    const appProcN = await mkPc('pcN', 3983);
    await httpJson(3983, '/api/oauth/google', { method: 'POST', body: JSON.stringify({ clientId: 'test-client', clientSecret: 'test-secret' }) });
    const n1 = await httpJson(3983, '/api/accounts', { method: 'POST', body: JSON.stringify({ name: 'Google 3', email: OAUTH3, user: OAUTH3, auth: 'oauth', pass: '', ...srv3 }) });
    await login94(3983, n1.account.id);
    await httpJson(3983, '/api/sync/now', { method: 'POST' });
    await new Promise((r) => setTimeout(r, 2500));
    oauthMock.tokeninfoFail = true;
    await httpJson(3985, '/api/sync/now', { method: 'POST' });
    oauthMock.tokeninfoFail = false;
    const reqN = ((await httpJson(3985, '/api/health')).join?.requests || [])[0];
    await httpJson(3983, '/api/sync/now', { method: 'POST' });
    assert(reqN && !(await hasPass94(3983, U3B)), '証明が確かめられない依頼には自動で渡さない');
    await page94.goto('http://localhost:3985/');
    await page94.waitForFunction(() => document.querySelector('#join-banner .join-deny'), null, { timeout: 15000 });
    const bannerN = await page94.textContent('#join-banner');
    assert(/パスワードの受け取りを求めています/.test(bannerN) && bannerN.includes(reqN.code.slice(0, 3)), `その場合だけ PC1 の画面に「許可/拒否」と確認コードが出る (実際: ${bannerN.replace(/\s+/g, ' ').slice(0, 70)})`);
    await page94.click('#join-banner .join-deny');
    await page94.waitForFunction(() => document.querySelector('#join-banner').hidden, null, { timeout: 10000 }).catch(() => {});
    await httpJson(3983, '/api/sync/now', { method: 'POST' });
    assert(!(await hasPass94(3983, U3B)) && ((await httpJson(3985, '/api/health')).join?.requests || []).length === 0, '「拒否」した依頼には渡されず、その PC の「許可」表示も消える');
    appProcN.kill();
    oauthMock.idTokenAud = 'test-client';
    // 古い(間違った)パスワードを持っている PC も、依頼して正しいものを受け取れる
    const appProcO = await mkPc('pcO', 3982);
    await httpJson(3982, '/api/oauth/google', { method: 'POST', body: JSON.stringify({ clientId: 'test-client', clientSecret: 'test-secret' }) });
    const o1 = await httpJson(3982, '/api/accounts', { method: 'POST', body: JSON.stringify({ name: 'Google 3', email: OAUTH3, user: OAUTH3, auth: 'oauth', pass: '', ...srv3 }) });
    await login94(3982, o1.account.id);
    await httpJson(3982, '/api/sync/now', { method: 'POST' }); // アカウント定義が届く
    const cfgO = JSON.parse(fs.readFileSync(path.join(tmp, 'pcO', 'config.json'), 'utf8'));
    const u3bO = cfgO.accounts.find((a) => a.email === U3B);
    u3bO.pass = 'old-wrong-pass';
    u3bO.passTs = Date.now() + 60 * 1000; // 手元の方が「新しい」ことにしても
    fs.writeFileSync(path.join(tmp, 'pcO', 'config.json'), JSON.stringify(cfgO));
    await httpJson(3982, `/api/messages?account=${u3bO.id}&mailbox=INBOX`).catch(() => {}); // 認証に失敗する
    await httpJson(3982, '/api/sync/now', { method: 'POST' });
    await new Promise((r) => setTimeout(r, 2500));
    await httpJson(3985, '/api/sync/now', { method: 'POST' });
    const docO = await readDoc94();
    const reqO = Object.values(docO.joinRequests || {}).find((r) => r.host && (r.missing || []).includes(U3B) && Object.keys(r.proofs || {}).length);
    assert(Boolean(reqO), '間違ったパスワードで失敗しているアカウントも、受け渡しを頼む対象になる');
    await httpJson(3985, '/api/sync/now', { method: 'POST' }); // PC1 が自動で渡す
    await httpJson(3982, '/api/sync/now', { method: 'POST' });
    const u3bO2 = JSON.parse(fs.readFileSync(path.join(tmp, 'pcO', 'config.json'), 'utf8')).accounts.find((a) => a.email === U3B);
    assert(u3bO2.pass === 'u3b-pass', '受け取った正しいパスワードで、間違ったものが置き換わる');
    appProcO.kill();
    // 自動の受け渡しを知らない古い版の PC(v1.14.54 など)が混ざっていても届く。
    // 古い版は保存のたびに依頼・受け渡し・PC の一覧を同期データから消してしまうので、消されたら出し直す
    const appProcW = await mkPc('pcW', 3980);
    await httpJson(3980, '/api/oauth/google', { method: 'POST', body: JSON.stringify({ clientId: 'test-client', clientSecret: 'test-secret' }) });
    const w1 = await httpJson(3980, '/api/accounts', { method: 'POST', body: JSON.stringify({ name: 'Google 3', email: OAUTH3, user: OAUTH3, auth: 'oauth', pass: '', ...srv3 }) });
    await login94(3980, w1.account.id);
    await httpJson(3980, '/api/sync/now', { method: 'POST' });
    await new Promise((r) => setTimeout(r, 2500));
    await httpJson(3980, '/api/sync/now', { method: 'POST' }); // 依頼(証明付き)を置く
    await new Promise((r) => setTimeout(r, 2500));
    await httpJson(3985, '/api/sync/now', { method: 'POST' }); // PC1 が証明を確かめて渡す
    await new Promise((r) => setTimeout(r, 2500));
    const docW = await readDoc94();
    const reqW = Object.entries(docW.joinRequests || {}).find(([, r]) => (r.missing || []).includes(U3B));
    assert(reqW && docW.joinGrants?.[reqW[0]], '(準備)新しい PC の依頼に PC1 が応え、受け渡しが同期データに載る');
    // 古い版の PC の保存を再現: 知らない項目を落として書き戻す
    const wipedW = { ...docW, savedBy: 'OLD-PC', savedVersion: '1.14.54', savedAt: Date.now() };
    for (const k of ['joinRequests', 'joinGrants', 'devices', 'passwordVariants']) delete wipedW[k];
    {
      const c = new ImapFlow({ host: '127.0.0.1', port: IMAP3_PORT, secure: false, auth: { user: U3B, pass: 'u3b-pass' }, logger: false });
      await c.connect();
      const bodyW = Buffer.from(JSON.stringify(wipedW), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
      await c.append('SimpleSyncMail', [`From: ${U3B}`, `To: ${U3B}`, 'Subject: simple-sync-mail-settings-v1', `Date: ${new Date(Date.now() + 5000).toUTCString()}`, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', bodyW].join('\r\n'), ['\\Seen']);
      await c.logout().catch(() => {});
    }
    await httpJson(3985, '/api/sync/now', { method: 'POST' }); // PC1: 依頼が消えていても、古い版のせいなら渡す分を捨てない
    const cfgL = JSON.parse(fs.readFileSync(path.join(tmp, 'pcL', 'config.json'), 'utf8'));
    assert(cfgL.joinGrantsOut?.[reqW[0]], '古い版の PC に依頼を消されても、渡す側は渡す分を捨てない');
    await httpJson(3980, '/api/sync/now', { method: 'POST' }); // 新しい PC: 依頼が消されたのに気づいて出し直す
    const hW = await httpJson(3980, '/api/health');
    assert(!(await hasPass94(3980, U3B)) && hW.join?.waiting?.diag?.oldPeer?.host === 'OLD-PC' && hW.join.waiting.diag.oldPeer.version === '1.14.54', `待っている PC の画面に、止めている古い PC の名前と版が出る (実際: ${JSON.stringify(hW.join?.waiting?.diag?.oldPeer)})`);
    await new Promise((r) => setTimeout(r, 2500));
    await httpJson(3985, '/api/sync/now', { method: 'POST' }); // PC1: 受け渡しを置き直す
    await new Promise((r) => setTimeout(r, 2500));
    await httpJson(3980, '/api/sync/now', { method: 'POST' });
    assert((await hasPass94(3980, U3B)) && (await hasPass94(3980, POP_USER)), '古い版の PC に消されたあとも、出し直して人の操作なしで届く');
    appProcW.kill();
    // 受け取る PC と渡す PC が同時に動いていなくても届く(家と職場の PC など。人は同時に 2 か所にはいられない)。
    // 渡す PC が動き出したときにはアクセストークン(1 時間有効)は切れているが、Google の署名つきの
    // ID トークンなら、発行から時間がたっていても本物と確かめられる
    {
      const appProcT = await mkPc('pcT', 3979, { JOIN_PROOF_REFRESH_MS: '1' });
      await httpJson(3979, '/api/oauth/google', { method: 'POST', body: JSON.stringify({ clientId: 'test-client', clientSecret: 'test-secret' }) });
      const t1 = await httpJson(3979, '/api/accounts', { method: 'POST', body: JSON.stringify({ name: 'Google 3', email: OAUTH3, user: OAUTH3, auth: 'oauth', pass: '', ...srv3 }) });
      await login94(3979, t1.account.id);
      // 古すぎる証(依頼の有効期間 7 日より前のログイン)は受け入れない
      oauthMock.idTokenAgeMs = 8 * 24 * 3600 * 1000;
      await httpJson(3979, '/api/sync/now', { method: 'POST' });
      await new Promise((r) => setTimeout(r, 2500));
      await httpJson(3979, '/api/sync/now', { method: 'POST' });
      await new Promise((r) => setTimeout(r, 2500));
      oauthMock.tokeninfoFail = true; // アクセストークンは期限切れ
      await httpJson(3985, '/api/sync/now', { method: 'POST' });
      await new Promise((r) => setTimeout(r, 2500));
      const docT0 = await readDoc94();
      const reqT = Object.entries(docT0.joinRequests || {}).find(([, r]) => r.host && (r.missing || []).includes(U3B) && Object.keys(r.proofs || {}).length);
      assert(reqT && !docT0.joinGrants?.[reqT[0]], '8 日前のログインの証では渡さない(古すぎる証は受け入れない)');
      // 3 時間前の証(アクセストークンは切れている)なら、あとから動き出した PC が自動で渡す
      oauthMock.tokeninfoFail = false;
      oauthMock.idTokenAgeMs = 3 * 3600 * 1000;
      await httpJson(3979, '/api/sync/now', { method: 'POST' }); // 証明を作り直す
      await new Promise((r) => setTimeout(r, 2500));
      oauthMock.idTokenAgeMs = 0;
      oauthMock.tokeninfoFail = true; // 渡す PC が動き出したのは 3 時間後。アクセストークンはもう照合できない
      await httpJson(3985, '/api/sync/now', { method: 'POST' });
      await new Promise((r) => setTimeout(r, 2500));
      oauthMock.tokeninfoFail = false;
      const docT1 = await readDoc94();
      assert(docT1.joinGrants?.[reqT[0]]?.auto === true, `アクセストークンが切れたあとでも、署名つきの証で確かめて自動で渡す (実際: ${JSON.stringify(Object.keys(docT1.joinGrants || {}))})`);
      await httpJson(3979, '/api/sync/now', { method: 'POST' });
      assert((await hasPass94(3979, U3B)) && (await hasPass94(3979, POP_USER)), '受け取る PC は、次に動いたときに人の操作なしで受け取る(2 台が同時に動いている必要はない)');
      appProcT.kill();
    }
    // 証明がまだ付いていない依頼には「許可」を出さない(以前は 10 分たつと人に確認を求めていた。
    // PC の間を行き来して確認コードを見比べるのは現実的でないので、証明が付くのを待って自動で渡す)
    {
      const cryptoX = require('crypto');
      const pubX = cryptoX.generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
      const codeX = String(parseInt(cryptoX.createHash('sha256').update(pubX).digest('hex').slice(0, 8), 16) % 1000000).padStart(6, '0');
      const docX = await readDoc94();
      docX.joinRequests = { ...(docX.joinRequests || {}), 'req-no-proof': { host: 'PC-X', pub: pubX, at: Date.now() - 20 * 60 * 1000, code: codeX, missing: [U3B], proofs: {} } };
      docX.savedAt = Date.now();
      const c = new ImapFlow({ host: '127.0.0.1', port: IMAP3_PORT, secure: false, auth: { user: U3B, pass: 'u3b-pass' }, logger: false });
      await c.connect();
      const bodyX = Buffer.from(JSON.stringify(docX), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
      await c.append('SimpleSyncMail', [`From: ${U3B}`, `To: ${U3B}`, 'Subject: simple-sync-mail-settings-v1', `Date: ${new Date(Date.now() + 9000).toUTCString()}`, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', bodyX].join('\r\n'), ['\\Seen']);
      await c.logout().catch(() => {});
      await httpJson(3985, '/api/sync/now', { method: 'POST' });
      const hX = await httpJson(3985, '/api/health');
      const docX2 = await readDoc94();
      assert(!(hX.join?.requests || []).some((r) => r.host === 'PC-X') && !docX2.joinGrants?.['req-no-proof'], '証明の付いていない依頼には、時間がたっても「許可」を出さず、渡しもしない(証明が付くのを待つ)');
    }
    await page94.close();

    console.log('== 98. Gmail のアドレス帳(Google コンタクトの書き出し)を取り込む ==');
    {
      // Google コンタクトの「Google CSV」。メールアドレスは「E-mail N - Value」の列(隣の Label は種類)、
      // 1 人に複数・1 つのセルに「 ::: 」区切りで複数、ラベルは「* myContacts ::: 医師会」のような形
      const googleCsv = [
        'First Name,Middle Name,Last Name,Phonetic First Name,Nickname,Organization Name,Notes,Labels,E-mail 1 - Label,E-mail 1 - Value,E-mail 2 - Label,E-mail 2 - Value,Phone 1 - Label,Phone 1 - Value',
        '太郎,,山田,タロウ,,山田医院,"紹介元, 内科",* myContacts ::: 医師会 ::: 紹介元,* Work,taro.g@gcontacts.example,Home,taro.home@gcontacts.example,Mobile,090-0000-0000',
        'Hanako,,Suzuki,,,,,* myContacts,* ,hanako.g@gcontacts.example ::: hanako2.g@gcontacts.example,,,,',
        ',,,,,○○薬品,,* myContacts ::: 業者,Work,sales.g@gcontacts.example,,,,',
        '電話だけ,,の人,,,,,* myContacts,,,,,Mobile,080-1111-2222',
      ].join('\r\n');
      const before98 = (await httpJson(APP_PORT, '/api/contacts')).length;
      await page.click('#import-btn');
      await page.waitForSelector('#import-dialog[open] #import-google');
      const guide98 = await page.textContent('#import-google');
      assert(/contacts\.google\.com/.test(guide98) && /エクスポート/.test(guide98) && /Google CSV/.test(guide98), '取り込み画面に、Google コンタクトからの書き出し方が出ている');
      await page.click('#import-gcontacts-btn');
      assert(/ファイル.*選んでください/.test(await page.textContent('#import-result')), 'ファイルを選ばずに押すと、選ぶよう案内する');
      await page.setInputFiles('#file-gcontacts', { name: 'contacts.csv', mimeType: 'text/csv', buffer: Buffer.from(googleCsv, 'utf8') });
      await page.click('#import-gcontacts-btn');
      await page.waitForFunction(() => /取り込みました/.test(document.querySelector('#import-result')?.textContent || ''), null, { timeout: 10000 });
      const res98 = await page.textContent('#import-result');
      const all98 = await httpJson(APP_PORT, '/api/contacts');
      const g98 = (e) => all98.find((c) => c.email === e);
      assert(/連絡先 5 件/.test(res98) && all98.length === before98 + 5, `Google CSV から、メールアドレスのある連絡先を全部取り込む(電話だけの人は除く) (実際: ${res98.trim()})`);
      assert(g98('taro.g@gcontacts.example')?.name === '山田 太郎' && g98('taro.home@gcontacts.example')?.name === '山田 太郎', `1 人に複数あるアドレスはそれぞれ取り込み、名前は「姓 名」 (実際: ${g98('taro.g@gcontacts.example')?.name})`);
      assert(g98('hanako.g@gcontacts.example')?.name === 'Hanako Suzuki' && Boolean(g98('hanako2.g@gcontacts.example')), `英字の名前は「名 姓」。1 つの欄に複数並んだアドレスも分けて取り込む (実際: ${g98('hanako.g@gcontacts.example')?.name})`);
      assert(g98('sales.g@gcontacts.example')?.name === '○○薬品', '名前が無い連絡先は、会社名を名前にする');
      const tags98 = g98('taro.g@gcontacts.example')?.tags || [];
      assert(tags98.includes('医師会') && tags98.includes('紹介元') && !tags98.some((t) => /myContacts/.test(t)) && g98('taro.g@gcontacts.example').memo === '紹介元, 内科', `ラベルはグループに、メモはメモに入る(Google の決まりものの「* myContacts」は除く) (実際: ${tags98.join(',')})`);
      // 同じファイルをもう一度取り込んでも増えない。ラベルが増えていれば、グループだけ書き足す
      await page.setInputFiles('#file-gcontacts', { name: 'contacts.csv', mimeType: 'text/csv', buffer: Buffer.from(googleCsv.replace('* myContacts ::: 業者', '* myContacts ::: 業者 ::: 取引先'), 'utf8') });
      await page.click('#import-gcontacts-btn');
      await page.waitForFunction(() => /連絡先 0 件/.test(document.querySelector('#import-result')?.textContent || ''), null, { timeout: 10000 });
      const res98b = await page.textContent('#import-result');
      const all98b = await httpJson(APP_PORT, '/api/contacts');
      assert(all98b.length === before98 + 5 && /すでにあった 1 件/.test(res98b) && all98b.find((c) => c.email === 'sales.g@gcontacts.example').tags.includes('取引先'), `取り込み直しても重複せず、増えたラベルだけ書き足す (実際: ${res98b.trim()})`);
      // vCard(.vcf。iPhone 向けの書き出し)と Outlook CSV も読める
      const vcf = [
        'BEGIN:VCARD', 'VERSION:3.0', 'FN:佐藤 次郎', 'N:佐藤;次郎;;;', 'item1.EMAIL;TYPE=INTERNET:jiro.v@gcontacts.example', 'EMAIL;TYPE=INTERNET;TYPE=HOME:jiro.home.v@gcontacts.example', 'CATEGORIES:myContacts,同窓会', 'NOTE:学会で名刺交換', 'END:VCARD',
        'BEGIN:VCARD', 'VERSION:3.0', 'N:田中;;;;', 'ORG:田中商店;', 'EMAIL;TYPE=INTERNET:tanaka.v@gcontacts.example', 'END:VCARD',
        'BEGIN:VCARD', 'VERSION:2.1', 'N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:=E9=AB=98=E6=A9=8B;=E4=B8=89=E9=83=8E;;;', 'EMAIL;INTERNET:saburo.v@gcontacts.example', 'END:VCARD',
      ].join('\r\n');
      const outlookCsv = 'First Name,Last Name,E-mail Address,E-mail 2 Address,Company\r\n四郎,伊藤,shiro.o@gcontacts.example,shiro2.o@gcontacts.example,伊藤クリニック\r\n';
      await page.setInputFiles('#file-gcontacts', [
        { name: 'contacts.vcf', mimeType: 'text/vcard', buffer: Buffer.from(vcf, 'utf8') },
        { name: 'outlook.csv', mimeType: 'text/csv', buffer: Buffer.from(outlookCsv, 'utf8') },
      ]);
      await page.click('#import-gcontacts-btn');
      await page.waitForFunction(() => /連絡先 6 件/.test(document.querySelector('#import-result')?.textContent || ''), null, { timeout: 10000 }).catch(() => {});
      const all98c = await httpJson(APP_PORT, '/api/contacts');
      const v98 = (e) => all98c.find((c) => c.email === e);
      assert(v98('jiro.v@gcontacts.example')?.name === '佐藤 次郎' && Boolean(v98('jiro.home.v@gcontacts.example')) && v98('jiro.v@gcontacts.example').tags.join() === '同窓会' && v98('jiro.v@gcontacts.example').memo === '学会で名刺交換',
        `vCard(複数人入り)から、名前・複数のアドレス・グループ・メモを取り込む (実際: ${JSON.stringify(v98('jiro.v@gcontacts.example') && { name: v98('jiro.v@gcontacts.example').name, tags: v98('jiro.v@gcontacts.example').tags })})`);
      assert(v98('tanaka.v@gcontacts.example')?.name === '田中' && v98('saburo.v@gcontacts.example')?.name === '高橋 三郎', `vCard の名前は姓・名から組み立て、古い形式(quoted-printable)も読める (実際: ${v98('tanaka.v@gcontacts.example')?.name} / ${v98('saburo.v@gcontacts.example')?.name})`);
      assert(v98('shiro.o@gcontacts.example')?.name === '伊藤 四郎' && Boolean(v98('shiro2.o@gcontacts.example')), `Outlook CSV(E-mail Address / E-mail 2 Address)も読める (実際: ${v98('shiro.o@gcontacts.example')?.name})`);
      await page.click('#import-dialog .cancel');
    }

    console.log('== 99. 以前の版が「すべてのメール」に残した古い同期データを片付ける(Gmail) ==');
    {
      // Gmail と同じ形: フォルダから消したメールが「すべてのメール」に残っている
      const U99 = 'cleanup99@example.com';
      const legacy99 = (n) => ({
        raw: `From: ${U99}\r\nTo: ${U99}\r\nSubject: simple-sync-mail-settings-v1\r\nDate: Sun, 27 Sep 2026 14:3${n}:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n` + JSON.stringify({ type: 'simple-sync-mail-settings', version: 1, contacts: [] }),
      });
      const imapServer99 = hoodiecrow({
        plugins: ['ID', 'SASL-IR', 'ENABLE', 'IDLE', 'SPECIAL-USE', 'NAMESPACE', 'MOVE'],
        storage: {
          INBOX: { messages: [] },
          '': {
            separator: '/',
            folders: {
              Trash: { 'special-use': '\\Trash' },
              'All Mail': {
                'special-use': '\\All',
                messages: [
                  legacy99(0), legacy99(1), legacy99(2),
                  // 似ているが別物: 件名が違う / 差出人が別人 / ふつうのメール。これらは動かさない
                  { raw: `From: ${U99}\r\nTo: ${U99}\r\nSubject: Re: simple-sync-mail-settings-v1\r\nDate: Sun, 27 Sep 2026 15:00:00 +0000\r\n\r\nreply` },
                  { raw: `From: someone@example.org\r\nTo: ${U99}\r\nSubject: simple-sync-mail-settings-v1\r\nDate: Sun, 27 Sep 2026 15:01:00 +0000\r\n\r\nfrom another person` },
                  { raw: `From: friend@example.org\r\nTo: ${U99}\r\nSubject: Lunch\r\nDate: Sun, 27 Sep 2026 15:02:00 +0000\r\n\r\nhello` },
                ],
              },
            },
          },
        },
        users: { [U99]: { password: 'pass99' } },
      });
      await new Promise((r) => imapServer99.listen(3152, '127.0.0.1', () => r()));
      const dir99 = path.join(tmp, 'pc99');
      fs.mkdirSync(path.join(dir99, 'home'), { recursive: true });
      const app99 = await startApp({ PORT: '3975', DATA_DIR: dir99, HOME: path.join(dir99, 'home'), NO_BROWSER: '1', SYNC_DISABLED: '1' });
      await httpJson(3975, '/api/accounts', { method: 'POST', body: JSON.stringify({ name: '片付け', email: U99, user: U99, pass: 'pass99', imap: { host: '127.0.0.1', port: 3152, secure: false }, smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false } }) });
      const count99 = async () => {
        const c = new ImapFlow({ host: '127.0.0.1', port: 3152, secure: false, auth: { user: U99, pass: 'pass99' }, logger: false });
        await c.connect();
        const out = {};
        for (const box of ['All Mail', 'Trash']) {
          const lock = await c.getMailboxLock(box);
          try {
            out[box] = [];
            for await (const msg of c.fetch('1:*', { envelope: true })) out[box].push(`${msg.envelope.from?.[0]?.address}|${msg.envelope.subject}`);
          } catch {
            out[box] = out[box] || [];
          } finally {
            lock.release();
          }
        }
        await c.logout().catch(() => {});
        return out;
      };
      const before99 = await count99();
      await httpJson(3975, '/api/sync/now', { method: 'POST' });
      // (片付けは同期を待たせないよう裏で行う。片付け終わるのを待つ)
      let st99 = {};
      for (let i = 0; i < 40; i++) {
        st99 = await httpJson(3975, '/api/sync/status');
        if ((st99.legacyCleanups || []).some((c) => c.account === U99)) break;
        await page.waitForTimeout(250);
      }
      const after99 = await count99();
      assert(before99['All Mail'].length === 6 && after99['All Mail'].length === 3 && after99.Trash.filter((x) => x === `${U99}|simple-sync-mail-settings-v1`).length === 3,
        `「すべてのメール」に残っていた古い同期データ 3 通をゴミ箱へ移す (すべてのメール ${before99['All Mail'].length}→${after99['All Mail'].length} 通、ゴミ箱 ${after99.Trash.length} 通)`);
      assert(after99['All Mail'].includes(`${U99}|Re: simple-sync-mail-settings-v1`) && after99['All Mail'].includes('someone@example.org|simple-sync-mail-settings-v1') && after99['All Mail'].includes('friend@example.org|Lunch'),
        `似た件名のメール・別の人からの同じ件名のメール・ふつうのメールは動かさない (残り: ${after99['All Mail'].join(' / ')})`);
      assert((st99.legacyCleanups || []).some((c) => c.account === U99 && c.moved === 3), '片付けた件数が「同期の状況」に出る');
      await httpJson(3975, '/api/sync/now', { method: 'POST' });
      const again99 = await count99();
      assert(again99['All Mail'].length === 3, '片付けは 1 回だけ。2 回目以降は何も動かさない');
      app99.kill();
      imapServer99.close();
    }

    console.log('== 96. 情報量(メールの大きさ)で並べ替える ==');
    // 古い日付の大きなメール(添付つき)を入れておく。日付順なら下の方、サイズ順なら先頭に来るはず
    await imapCheck(async (client) => {
      const big = Buffer.alloc(1600 * 1024, 7).toString('base64').replace(/(.{76})/g, '$1\r\n');
      const b96 = 'b96';
      await client.append('INBOX', [
        'From: big@example.org', `To: ${USER}`, 'Subject: Big attachment 96', 'Date: Mon, 01 Jan 2024 09:00:00 +0900',
        'MIME-Version: 1.0', `Content-Type: multipart/mixed; boundary="${b96}"`, '',
        `--${b96}`, 'Content-Type: text/plain; charset=utf-8', '', 'see attached', '',
        `--${b96}`, 'Content-Type: application/octet-stream; name="big.bin"', 'Content-Disposition: attachment; filename="big.bin"', 'Content-Transfer-Encoding: base64', '', big,
        `--${b96}--`, '',
      ].join('\r\n'), ['\\Seen']);
    });
    const accA96 = (await httpJson(APP_PORT, '/api/config')).accounts.find((a) => a.email === USER);
    const bySizeApi = await httpJson(APP_PORT, `/api/messages?account=${accA96.id}&mailbox=INBOX&sort=size&dir=desc`);
    const sizes96 = bySizeApi.messages.map((m) => m.size);
    assert(bySizeApi.messages[0]?.subject === 'Big attachment 96' && sizes96.every((v, i) => i === 0 || sizes96[i - 1] >= v) && sizes96[0] > 2 * 1024 * 1024,
      `サイズの大きい順: フォルダ全体から大きいものが先頭に来る (先頭: ${bySizeApi.messages[0]?.subject} ${sizes96[0]})`);
    const ascApi = await httpJson(APP_PORT, `/api/messages?account=${accA96.id}&mailbox=INBOX&sort=size&dir=asc`);
    const asc96 = ascApi.messages.map((m) => m.size);
    assert(asc96.every((v, i) => i === 0 || asc96[i - 1] <= v) && asc96[0] > 0, '小さい順にも並べられる');
    const popAcc96 = (await httpJson(APP_PORT, '/api/config')).accounts.find((a) => a.email === POP_USER);
    const pop96 = await httpJson(APP_PORT, `/api/messages?account=${popAcc96.id}&mailbox=INBOX&sort=size&dir=desc`);
    const popSizes = pop96.messages.map((m) => m.size);
    assert(popSizes.length > 0 && popSizes.every((v, i) => v > 0 && (i === 0 || popSizes[i - 1] >= v)), `POP3 のアカウントもサイズで並べられる (${popSizes.slice(0, 3).join(', ')})`);
    const uni96 = await httpJson(APP_PORT, '/api/unified?sort=size&dir=desc');
    assert(uni96.messages[0]?.subject === 'Big attachment 96', `すべての受信トレイでもサイズ順に並ぶ (先頭: ${uni96.messages[0]?.subject})`);
    // 画面: 「サイズ」の見出しを押すと大きい順、もう一度で小さい順。サイズが表示される
    await page.evaluate(() => selectAccount(state.accounts.find((a) => a.email === 'testuser@example.com').id));
    await page.waitForSelector('#list-items tr[data-uid]', { timeout: 10000 });
    await page.click('#th-size');
    await page.waitForFunction(() => /Big attachment 96/.test(document.querySelector('#list-items tr[data-uid]')?.textContent || ''), null, { timeout: 10000 });
    const firstRow96 = await page.textContent('#list-items tr[data-uid]');
    assert(/Big attachment 96/.test(firstRow96) && /MB|KB/.test(firstRow96) && (await page.textContent('#th-size')).includes('▼'), `画面で「サイズ」を押すと大きい順になり、大きさが表示される (先頭行: ${firstRow96.replace(/\s+/g, ' ').slice(0, 60)})`);
    await page.click('#th-size');
    await page.waitForFunction(() => !/Big attachment 96/.test(document.querySelector('#list-items tr[data-uid]')?.textContent || ''), null, { timeout: 10000 });
    assert((await page.textContent('#th-size')).includes('▲'), 'もう一度押すと小さい順');
    await page.click('#th-date'); // 日付順に戻す
    await page.waitForFunction(() => (document.querySelector('#th-date')?.textContent || '').match(/[▲▼]/), null, { timeout: 10000 });

    console.log('== 97. 病院のメールのかんたん設定: アドレスの頭の部分とパスワードだけで使える ==');
    // 病院の設定(org-presets.json)と説明書は職員用のブランチ(staff)にだけある。メインには無く、ボタンも出ない
    const cfg97 = await httpJson(APP_PORT, '/api/config');
    const presetFile97 = path.join(__dirname, '..', 'org-presets.json');
    const manualFile97 = path.join(__dirname, '..', 'docs', 'staff-manual.pdf');
    if (fs.existsSync(presetFile97)) {
      const file97 = JSON.parse(fs.readFileSync(presetFile97, 'utf8'));
      const def97 = (cfg97.orgPresets || [])[0];
      assert((cfg97.orgPresets || []).length === file97.length && def97?.domain === file97[0].domain && def97.imap.host === file97[0].imap.host && def97.imap.port === file97[0].imap.port && def97.smtp.host === file97[0].smtp.host && def97.smtp.port === file97[0].smtp.port,
        `職員用: org-presets.json の設定がそのまま使われる (実際: ${def97?.domain} ${def97?.imap?.host}:${def97?.imap?.port} / ${def97?.smtp?.host}:${def97?.smtp?.port})`);
      assert(fs.existsSync(manualFile97) && cfg97.orgManual === true, '職員用: 説明書(PDF)が同梱されている');
    } else {
      assert((cfg97.orgPresets || []).length === 0 && !cfg97.orgManual, 'メイン: 病院の設定は入っておらず、かんたん設定は出ない');
      assert(!(await page.$('.org-setup-btn')) && !(await page.$('#account-list .acc-org-add')), 'メイン: 画面にも病院のメール用のボタンは無い');
    }
    // 何も設定していない新しい PC。テストではドメイン example.com をモックのサーバーに向ける
    const dir97 = path.join(tmp, 'pcStaff');
    fs.mkdirSync(path.join(dir97, 'home'), { recursive: true });
    // 病院のメールサーバーが IMAP にも対応している想定(受信は POP3 のまま、PC 間の同期の置き場にだけ IMAP を使う)
    const IMAP97_PORT = 3151;
    const imapServer97 = hoodiecrow({
      plugins: ['ID', 'SASL-IR', 'ENABLE', 'IDLE', 'SPECIAL-USE', 'NAMESPACE'],
      storage: { INBOX: { messages: [] }, '': { separator: '/', folders: {} } },
      users: { [POP_USER]: { password: pop3Auth.pass || POP_PASS } },
    });
    await new Promise((r) => imapServer97.listen(IMAP97_PORT, '127.0.0.1', () => r()));
    const env97 = {
      NO_BROWSER: '1', SYNC_DISABLED: '1',
      ORG_PRESETS_JSON: JSON.stringify([{ id: 't', domain: 'example.com', label: '病院のメール', type: 'pop3', imap: { host: '127.0.0.1', port: POP3_PORT, secure: false }, smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false }, syncImap: [{ host: '127.0.0.1', port: IMAP97_PORT, secure: false }] }]),
    };
    const appStaff = await startApp({ PORT: '3981', DATA_DIR: dir97, HOME: path.join(dir97, 'home'), ...env97 });
    const page97 = await browser.newPage();
    page97.on('pageerror', (e) => errors.push(e.message));
    await page97.goto('http://localhost:3981/');
    await page97.waitForSelector('#welcome-dialog[open] .org-setup-btn', { timeout: 15000 });
    const btn97 = await page97.textContent('#welcome-dialog .org-setup-btn');
    assert(/病院のメール/.test(btn97) && btn97.includes('@example.com'), `最初の画面に病院のメール用のボタンが出る (実際: ${btn97})`);
    await page97.click('#welcome-dialog .org-setup-btn');
    await page97.waitForSelector('#org-dialog[open]');
    assert((await page97.textContent('#org-domain')) === '@example.com' && !(await page97.$('#org-dialog #cfg-imap-host')), '入力するのは頭の部分・パスワード(とお名前)だけで、サーバーの欄は無い');
    // 間違ったパスワード: やさしい言葉で案内する
    await page97.fill('#org-local', 'popuser');
    await page97.fill('#org-pass', 'wrong-password');
    await page97.click('#org-submit');
    await page97.waitForFunction(() => /違うようです/.test(document.querySelector('#org-error')?.textContent || ''), null, { timeout: 30000 });
    assert(!(await page97.$eval('#org-error-detail', (el) => el.hidden)) && (await page97.$('#org-dialog[open]')), 'パスワード違いは分かりやすい言葉で知らせ、入れ直せる(くわしい内容も見られる)');
    // 別のドメインのアドレスを入れたら止める
    await page97.fill('#org-local', 'someone@gmail.com');
    await page97.click('#org-submit');
    await page97.waitForFunction(() => /だけ設定できます/.test(document.querySelector('#org-error')?.textContent || ''), null, { timeout: 5000 });
    assert(true, 'ほかのドメインのアドレスは受け付けない');
    await new Promise((r) => setTimeout(r, 3500)); // 認証失敗後の休止(テストでは3秒)が明けるのを待つ
    // 全角・大文字・空白まじり、アドレス全体を入れてしまっても通る
    await page97.fill('#org-local', ' ＰＯＰuser@example.com ');
    await page97.fill('#org-pass', pop3Auth.pass || POP_PASS);
    await page97.fill('#org-name', '山田 太郎');
    await page97.click('#org-submit');
    await page97.waitForFunction(() => !document.querySelector('#org-dialog[open]'), null, { timeout: 30000 });
    await page97.waitForSelector('#list-items tr[data-uid]', { timeout: 30000 });
    const acc97 = (await httpJson(3981, '/api/config')).accounts[0];
    assert(acc97.email === POP_USER && acc97.name === '山田 太郎' && acc97.type === 'pop3' && acc97.hasPass && acc97.imap.port === POP3_PORT && acc97.smtp.port === SMTP_PORT,
      `頭の部分とパスワードだけでアカウントができ、サーバー設定は自動で入る (実際: ${acc97.email} ${acc97.type})`);
    const rows97 = await page97.$$eval('#list-items tr[data-uid]', (els) => els.length);
    assert(rows97 > 0, `設定するとそのままメールが受信されて一覧に出る (${rows97} 通)`);
    const sent97 = smtpReceived.length;
    const send97 = await httpJson(3981, '/api/send', { method: 'POST', body: JSON.stringify({ account: acc97.id, to: 'dest97@example.org', subject: '職員からの送信', text: '送信テスト', sendId: 'send-97' }) });
    assert(send97.ok && smtpReceived.length === sent97 + 1 && /山田/.test(require('libmime').decodeWords(smtpReceived[smtpReceived.length - 1].raw.match(/^From: .*$/m)[0])), '自動で入った設定で送信でき、差出人にお名前が付く');
    const manual97 = await fetch('http://localhost:3981/staff-manual.pdf');
    const manualHead = Buffer.from(await manual97.arrayBuffer()).subarray(0, 5).toString();
    await page97.click('#settings-btn');
    await page97.waitForSelector('#settings-dialog[open] #account-list .new-acc');
    const list97 = await page97.$eval('#account-list', (el) => ({ manual: el.querySelector('a.acc-manual')?.getAttribute('href') || null, orgAdd: !!el.querySelector('.acc-org-add') }));
    assert(!list97.orgAdd, '設定済みなら設定画面に「かんたん追加」は出さない');
    if (fs.existsSync(manualFile97)) {
      assert(manual97.status === 200 && manualHead === '%PDF-' && list97.manual === '/staff-manual.pdf', '職員用: 設定後も設定画面から説明書(PDF)を開ける');
    } else {
      assert(manual97.status === 404 && list97.manual === null, 'メイン: 説明書が無い版では説明書へのリンクを出さない');
    }
    await page97.close();
    // 職員が 2 台の PC で同じ病院のアドレスを使う: 病院のアカウントだけで PC 間の同期ができる
    // (受信は POP3 のまま。同じサーバーの IMAP を同期の置き場に使う。Gmail などは要らない)
    await httpJson(3981, '/api/sync/now', { method: 'POST' });
    const stS1 = await httpJson(3981, '/api/sync/status');
    assert(stS1.pop3Sync?.[0]?.ok === true && stS1.pop3Sync[0].port === IMAP97_PORT && (stS1.syncVia || []).includes(POP_USER), `POP3 のアカウントでも、サーバーが IMAP に対応していれば同期の置き場に使う (実際: ${JSON.stringify(stS1.pop3Sync)})`);
    const accS1 = (await httpJson(3981, '/api/config')).accounts[0];
    const listS1 = await httpJson(3981, `/api/messages?account=${accS1.id}&mailbox=INBOX`);
    const msgS1 = (listS1.messages || []).find((m) => m.seen === false);
    await httpJson(3981, `/api/messages/${msgS1.uid}/flags?account=${accS1.id}&mailbox=INBOX`, { method: 'POST', body: JSON.stringify({ seen: true, flagged: true }) });
    await httpJson(3981, '/api/contacts', { method: 'POST', body: JSON.stringify({ name: '職員用 連絡先', email: 'staff-contact@example.org' }) });
    await new Promise((r) => setTimeout(r, 2500));
    await httpJson(3981, '/api/sync/now', { method: 'POST' });
    const dir97b = path.join(tmp, 'pcStaff2');
    fs.mkdirSync(path.join(dir97b, 'home'), { recursive: true });
    const appStaff2 = await startApp({ PORT: '3978', DATA_DIR: dir97b, HOME: path.join(dir97b, 'home'), ...env97 });
    const preset97 = (await httpJson(3978, '/api/config')).orgPresets[0];
    const accS2 = (await httpJson(3978, '/api/accounts', { method: 'POST', body: JSON.stringify({ name: '山田 太郎', email: POP_USER, user: POP_USER, pass: pop3Auth.pass || POP_PASS, type: preset97.type, imap: preset97.imap, smtp: preset97.smtp }) })).account;
    await httpJson(3978, '/api/sync/now', { method: 'POST' }); // 先に同期(1 台目の既読・アドレス帳が届く)
    const listS2 = await httpJson(3978, `/api/messages?account=${accS2.id}&mailbox=INBOX`);
    await httpJson(3978, '/api/sync/now', { method: 'POST' });
    const listS2b = await httpJson(3978, `/api/messages?account=${accS2.id}&mailbox=INBOX`);
    const msgS2 = (listS2b.messages || listS2.messages || []).find((m) => m.subject === msgS1.subject && m.date === msgS1.date);
    const contactsS2 = await httpJson(3978, '/api/contacts');
    assert(msgS2 && msgS2.seen === true && msgS2.flagged === true, `1 台目で付けた既読と★が、同じ病院のアカウントの 2 台目に届く (実際: ${JSON.stringify(msgS2 && { seen: msgS2.seen, flagged: msgS2.flagged })})`);
    assert(contactsS2.some((c) => c.email === 'staff-contact@example.org'), '1 台目で登録したアドレス帳も 2 台目に届く');
    const healthS1 = await httpJson(3981, '/api/health');
    assert(!(healthS1.accounts || []).some((a) => a.failing), '同期に IMAP を使っても、メール(POP3)の接続状態の表示は変わらない');
    appStaff2.kill();
    imapServer97.close();
    appStaff.kill();

    console.log('== 95. アプリの更新用トークン(全PC共通)と、更新できない理由の案内 ==');
    const badTok = await fetch('http://localhost:3985/api/update-token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'github_pat_bad' }) });
    assert(badTok.status === 400 && /読めません/.test((await badTok.json()).error), '読めないトークンは保存しない(理由を出す)');
    const goodTok = await httpJson(3985, '/api/update-token', { method: 'POST', body: JSON.stringify({ token: 'github_pat_good' }) });
    assert(goodTok.ok && goodTok.configured, '読めるトークンは保存できる');
    await new Promise((r) => setTimeout(r, 2500));
    await httpJson(3985, '/api/sync/now', { method: 'POST' });
    await httpJson(3984, '/api/sync/now', { method: 'POST' });
    const tokM = JSON.parse(fs.readFileSync(path.join(tmp, 'pcM', 'config.json'), 'utf8')).updateToken;
    assert(tokM === 'github_pat_good' && (await httpJson(3984, '/api/update-token')).configured, '1 台で保存したトークンは他の PC にも届く(パスワードと同じく暗号化して)');
    const doc95 = await readDoc94();
    assert(!JSON.stringify(doc95).includes('github_pat_good'), '同期データにトークンがそのまま載らない');
    // 更新できない理由: インストーラーの古い版(.git なし)と、非公開で読めない場合を、何をすればよいかの形で出す
    const updPath95 = path.join(__dirname, '..', 'mailapp-update.json');
    const updBackup95 = fs.existsSync(updPath95) ? fs.readFileSync(updPath95) : null;
    try {
      fs.writeFileSync(updPath95, JSON.stringify({ startup: { at: Date.now(), result: 'disabled', version: '1.14.54' }, available: null, error: 'fatal: could not read Username for \'https://github.com\': terminal prompts disabled', checkedAt: Date.now() }));
      await page.click('#settings-btn');
      await page.waitForSelector('#settings-dialog[open]');
      await page.waitForFunction(() => /インストーラー/.test(document.querySelector('#sync-status')?.textContent || ''), null, { timeout: 10000 }).catch(() => {});
      const st95 = await page.textContent('#sync-status');
      assert(/インストーラーを 1 回だけ入れ直して/.test(st95) && /GitHub から更新を取る権限がありません/.test(st95) && !/NO_UPDATE/.test(st95), `更新できない理由が対処の形で出る (実際: ${st95.replace(/\s+/g, ' ').slice(0, 120)})`);
      const tokRow = await page.$('#update-token-row');
      assert(Boolean(tokRow), '設定画面に「アプリの更新」(トークンの入力欄)がある');
      await page.click('#settings-dialog .cancel');
    } finally {
      if (updBackup95) fs.writeFileSync(updPath95, updBackup95);
      else fs.rmSync(updPath95, { force: true });
    }

    // ---- 100. 二重に開いたメインの窓は、新しい側が自分で閉じる ----
    // (起動する側の確認をすり抜けて二つ目の窓が開いても、画面の側で片付ける)
    console.log('== 100. 二重に開いたメインの窓は、新しい側が自分で閉じる ==');
    {
      const count100 = async () => (await httpJson(APP_PORT, '/api/presence')).windows;
      const before100 = await count100();
      // 同じブラウザの中に、メインの窓をもう一つ開く
      const openSame = async (url) => {
        const [p] = await Promise.all([page.waitForEvent('popup'), page.evaluate((u) => void window.open(u, '_blank'), url)]);
        return p;
      };
      const dupErrors = [];
      const origin100 = await page.evaluate(() => location.origin); // (アドレスが違うと別のアプリ扱いになる。実際の窓はいつも同じアドレスで開く)
      const dup = await openSame(`${origin100}/`);
      dup.on('pageerror', (e) => dupErrors.push(e.message));
      const closed100 = dup.isClosed() ? Promise.resolve(true) : new Promise((r) => dup.on('close', () => r(true)));
      const didClose = await Promise.race([closed100, new Promise((r) => setTimeout(() => r(false), 8000))]);
      // 自分で閉じられない画面(ふつうのタブなど)では、案内を出して数に入らない
      const notice = didClose ? false : await dup.$('#duplicate-notice').then(Boolean).catch(() => false);
      assert(didClose || notice, `二つ目のメインの窓は自分で閉じる(閉じられない画面では案内を出す) (閉じた: ${didClose} / 案内: ${notice})`);
      await page.waitForFunction(() => [...document.querySelectorAll('.toast, #toast')].some((t) => /二重に開いた窓を閉じました/.test(t.textContent)), null, { timeout: 5000 }).catch(() => {});
      const toast100 = await page.evaluate(() => /二重に開いた窓を閉じました/.test(document.body.textContent));
      assert(toast100, '先に開いていた窓に「二重に開いた窓を閉じました」と出る');
      await page.waitForTimeout(800);
      assert((await count100()) === before100, `開いている画面の数は増えない (前: ${before100} / 後: ${await count100()})`);
      // (閉じる窓が送る記録は、閉じた後に届くことがある。少し待って確かめる)
      let logged100 = false;
      for (let i = 0; i < 20 && !logged100; i++) {
        const st100 = await httpJson(APP_PORT, '/api/sync/status');
        logged100 = (st100.windowLog || []).some((l) => /二重に開いた窓が自分で閉じた/.test(l));
        if (!logged100) await page.waitForTimeout(250);
      }
      assert(logged100, '二重に開いた窓を閉じたことが記録に残る');
      if (!didClose) await dup.close().catch(() => {});
      assert(dupErrors.length === 0, `二つ目の窓で JS エラーなし (${dupErrors.join(' / ') || 'なし'})`);
      // 先に開いていた窓はそのまま使える(閉じない・案内も出ない)
      assert(!page.isClosed() && !(await page.$('#duplicate-notice')), '先に開いていた窓はそのまま使える');
      // 別ウィンドウ(作成・メッセージ)は対象外: 開いても閉じられない
      const sa = await openSame(`${origin100}/?standalone=compose`);
      await page.waitForTimeout(1500);
      assert(!sa.isClosed() && !(await sa.$('#duplicate-notice')), '作成などの別ウィンドウは、二重の窓として閉じられない');
      await sa.close().catch(() => {});
      // 自分で閉じられない画面(ふつうのブラウザのタブなど)では、案内を出し、開いている画面の数には入れない。
      // 「それでもこの窓を使う」で使い続けられる(使えなくなることはない)
      const blocked = await openSame('about:blank');
      await blocked.addInitScript(() => {
        window.close = () => {};
      });
      await blocked.goto(`${origin100}/`);
      await blocked.waitForSelector('#duplicate-notice[open]', { timeout: 8000 }).catch(() => {});
      const notice100 = await blocked.$('#duplicate-notice[open]').then(Boolean);
      await page.waitForTimeout(500);
      assert(notice100 && (await count100()) === before100, `閉じられない画面では案内を出し、開いている画面の数に入れない (案内: ${notice100} / 数: ${await count100()})`);
      await blocked.click('#duplicate-keep');
      await page.waitForTimeout(800);
      assert(!(await blocked.$('#duplicate-notice')) && (await count100()) === before100 + 1, `「それでもこの窓を使う」で使い続けられる (数: ${await count100()})`);
      await blocked.close().catch(() => {});
      await page.waitForTimeout(500);
      // 画面を読み込み直しても(更新のあとの読み込み直し)、自分を二重と見誤らない
      await page.reload();
      await page.waitForSelector('#folder-pane, #folders, .folder', { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(1500);
      assert(!page.isClosed() && !(await page.$('#duplicate-notice')), '読み込み直しても、自分を二重の窓と見誤らない');
    }

    // ---- 101. メールサーバーの応答が遅くても、一覧は待たせない / 同期のたびに鍵を計算し直さない ----
    console.log('== 101. メールサーバーの応答が遅くても一覧は待たせない / 同期のたびに鍵を計算し直さない ==');
    {
      const pop101 = (await httpJson(APP_PORT, '/api/config')).accounts.find((a) => a.email === POP_USER);
      const listUrl = `/api/messages?account=${pop101.id}&mailbox=INBOX`;
      const cachedList = async () => {
        const t = Date.now();
        const r = await httpJson(APP_PORT, listUrl, { cached: true });
        return { ...r, ms: Date.now() - t };
      };
      pop3Auth.reject = false;
      await httpJson(APP_PORT, listUrl); // 「受信」相当: メールサーバーへ見に行く
      const a0 = pop3Auth.attempts;
      const c1 = await cachedList();
      const c2 = await cachedList();
      assert(c1.refreshing === false && c2.refreshing === false && pop3Auth.attempts === a0 && c1.messages.length > 0,
        `新着を見に行ったばかりなら、一覧のたびにメールサーバーへ接続しない (接続: ${pop3Auth.attempts - a0} 回)`);
      // メールサーバーの応答が遅い(1.5 秒)ところへ新着が届く
      pop3Auth.delayMs = 1500;
      pop3Messages.push({
        uid: 'gmo-cache-first-01',
        raw: 'From: jimu@example-hosp.jp\r\nTo: popuser@example.com\r\nSubject: Pop3 cache first\r\nDate: Tue, 08 Dec 2026 10:00:00 +0900\r\n\r\nbody',
      });
      await page.waitForTimeout(2300); // 「見に行ったばかり」の時間が過ぎる
      const c3 = await cachedList();
      assert(c3.ms < 700 && c3.refreshing === true && !c3.messages.some((m) => m.subject === 'Pop3 cache first'),
        `メールサーバーの応答が遅くても、一覧は取り込み済みのメールですぐ返る(新着は裏で確かめる) (${c3.ms}ms / 確認中: ${c3.refreshing})`);
      let got101 = false;
      let worst101 = 0;
      for (let i = 0; i < 20 && !got101; i++) {
        await page.waitForTimeout(400);
        const c = await cachedList();
        worst101 = Math.max(worst101, c.ms);
        got101 = c.messages.some((m) => m.subject === 'Pop3 cache first');
      }
      assert(got101 && worst101 < 700, `裏で確かめた新着は、「受信」を押さなくても次の一覧に出る (一覧の待ち 最大 ${worst101}ms)`);
      assert(pop3Auth.attempts === a0 + 1, `そのあいだ、メールサーバーへの接続は 1 回だけ (実際: ${pop3Auth.attempts - a0} 回)`);
      // 「受信」ボタン(メールサーバーの応答を待つ)は従来どおり待ち、時間のかかった処理として記録される
      await page.waitForTimeout(2300);
      const t101 = Date.now();
      await httpJson(APP_PORT, listUrl);
      const forcedMs = Date.now() - t101;
      const st101 = await httpJson(APP_PORT, '/api/sync/status');
      const slow101 = (st101.slow || []).filter((x) => x.kind === 'request' && /GET \/api\/messages .*POP3 INBOX/.test(x.what));
      assert(forcedMs >= 1400 && slow101.length > 0 && slow101[slow101.length - 1].ms >= 1400,
        `「受信」はメールサーバーの応答を待つ。時間のかかった処理は記録に残る (${forcedMs}ms / 記録: ${slow101.map((x) => `${x.what} ${x.ms}ms`).slice(-1)[0] || 'なし'})`);
      // 画面でも: フォルダを開くと取り込み済みの一覧がすぐ出て、新着は少しして自動で出る(「受信」を押さない)
      pop3Messages.push({
        uid: 'gmo-cache-first-02',
        raw: 'From: jimu@example-hosp.jp\r\nTo: popuser@example.com\r\nSubject: Pop3 follow up\r\nDate: Tue, 08 Dec 2026 11:00:00 +0900\r\n\r\nbody',
      });
      await page.waitForTimeout(2300);
      await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach((d) => d.close()));
      const tUi = Date.now();
      await page.evaluate(async (id) => {
        await selectAccount(id);
      }, pop101.id);
      await page.waitForFunction(() => [...document.querySelectorAll('#list-items tr')].some((tr) => /Pop3 cache first/.test(tr.textContent)), null, { timeout: 5000 }).catch(() => {});
      const shownMs = Date.now() - tUi;
      const info101 = await page.textContent('#page-info');
      await page.waitForFunction(() => [...document.querySelectorAll('#list-items tr')].some((tr) => /Pop3 follow up/.test(tr.textContent)), null, { timeout: 15000 }).catch(() => {});
      const follow101 = await page.evaluate(() => [...document.querySelectorAll('#list-items tr')].some((tr) => /Pop3 follow up/.test(tr.textContent)));
      assert(shownMs < 1400 && follow101, `画面でも、一覧はすぐ出て(${shownMs}ms)、新着は「受信」を押さなくても少しして自動で出る (途中の表示: ${info101})`);
      pop3Auth.delayMs = 0;
      // 設定画面の「同期の状況」に、時間のかかった処理が出る
      await page.click('#settings-btn');
      await page.waitForSelector('#settings-dialog[open]');
      await page.waitForFunction(() => /時間のかかった処理/.test(document.querySelector('#sync-status')?.textContent || ''), null, { timeout: 10000 }).catch(() => {});
      const ss101 = await page.textContent('#sync-status');
      assert(/🐢 時間のかかった処理/.test(ss101) && /秒: GET \/api\/messages/.test(ss101), '設定画面の「同期の状況」に、時間のかかった処理が出る');
      await page.click('#settings-dialog .cancel');

      // 同期のたびに、暗号の鍵を計算し直さない(同じパスワード・同じ塩なら覚えておいたものを使う)
      await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
      const k1 = (await httpJson(APP_PORT, '/api/sync/status')).keyDerivations;
      await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
      await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
      const k2 = (await httpJson(APP_PORT, '/api/sync/status')).keyDerivations;
      assert(k2.computed === k1.computed && k1.calls > k1.computed,
        `同期を繰り返しても、暗号の鍵は計算し直さない (頼まれた回数 ${k1.calls}→${k2.calls} / 実際に計算した回数 ${k1.computed}→${k2.computed})`);
    }

    // ---- 102. アカウント名をもう一度押すと、フォルダの並びを畳める ----
    console.log('== 102. アカウント名をもう一度押すと、フォルダの並びを畳める ==');
    {
      await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach((d) => d.close()));
      const row102 = '#folder-pane .account-row:has-text("テスト 太郎")';
      // そのアカウントのフォルダが並んでいるか(次のアカウントの行までのあいだに .folder があるか)
      const folders102 = () =>
        page.evaluate(() => {
          const rows = [...document.querySelectorAll('#folder-pane > *')];
          const i = rows.findIndex((r) => r.classList.contains('account-row') && /テスト 太郎/.test(r.textContent));
          let n = 0;
          for (let k = i + 1; k < rows.length && !rows[k].classList.contains('account-row'); k++) if (rows[k].classList.contains('folder')) n++;
          return { n, twisty: rows[i].querySelector('.twisty').textContent.trim() };
        });
      await openAccount(page, 'テスト 太郎');
      await page.waitForFunction(() => document.querySelectorAll('#list-items tr[data-uid], #list-items tr').length > 0);
      const f0 = await folders102();
      const list0 = await page.$$eval('#list-items tr', (trs) => trs.length);
      await page.click(row102); // いま見ている受信トレイのアカウント名を押す → 畳む
      await page.waitForTimeout(300);
      const f1 = await folders102();
      const list1 = await page.$$eval('#list-items tr', (trs) => trs.length);
      assert(f0.n > 0 && f0.twisty === '▾' && f1.n === 0 && f1.twisty === '▸' && list1 === list0,
        `広がっているアカウント名をもう一度押すと、フォルダの並びが畳まれる(一覧はそのまま) (フォルダ ${f0.n}→${f1.n} / 印 ${f0.twisty}→${f1.twisty})`);
      await page.click(row102); // もう一度押す → 広げる
      await page.waitForTimeout(300);
      const f2 = await folders102();
      assert(f2.n === f0.n && f2.twisty === '▾', `もう一度押すと広がる (フォルダ ${f2.n})`);
      // ほかのフォルダを見ているときにアカウント名を押すと、従来どおり受信トレイへ戻る(畳まない)
      const other102 = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('#folder-pane > *')];
        const i = rows.findIndex((r) => r.classList.contains('account-row') && /テスト 太郎/.test(r.textContent));
        for (let k = i + 1; k < rows.length && !rows[k].classList.contains('account-row'); k++) {
          if (rows[k].classList.contains('folder') && rows[k].title !== 'INBOX') {
            rows[k].click();
            return rows[k].title;
          }
        }
        return '';
      });
      await page.waitForFunction(() => state.mailbox !== 'INBOX', null, { timeout: 5000 }).catch(() => {});
      await page.click(row102);
      await page.waitForFunction(() => state.mailbox === 'INBOX', null, { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(300);
      const f3 = await folders102();
      const box3 = await page.evaluate(() => state.mailbox);
      assert(Boolean(other102) && box3 === 'INBOX' && f3.n === f0.n, `ほかのフォルダ(${other102})を見ているときに押すと、受信トレイへ戻る(畳まない) (フォルダ ${f3.n})`);
      // 別のアカウントへ移っても、畳んだ・広げた状態はそのアカウントごとに保たれる
      await page.click(row102); // 畳む
      await page.waitForTimeout(200);
      await page.click('#folder-pane .account-row:has-text("GMOテスト")');
      await page.waitForFunction(() => state.accounts.find((a) => a.id === state.accountId)?.name === 'GMOテスト', null, { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(500);
      const f4 = await folders102();
      assert(f4.n === 0, `畳んだアカウントは、ほかのアカウントを開いても畳んだまま (フォルダ ${f4.n})`);
      await page.click(row102); // 別のアカウントから戻る → 受信トレイを開いて広げる
      await page.waitForFunction(() => state.accounts.find((a) => a.id === state.accountId)?.name !== 'GMOテスト', null, { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(500);
      const f5 = await folders102();
      assert(f5.n === f0.n, `畳んだアカウントの名前を押して戻ると、受信トレイを開いて広がる (フォルダ ${f5.n})`);
    }

    // ---- 103. IMAP のメールは、控えと先読みですぐ開ける / 未読の数を何度も数えに行かない ----
    console.log('== 103. IMAP のメールは控えと先読みですぐ開ける / 未読の数を何度も数えに行かない ==');
    {
      // メールサーバーとのやり取り 1 回ごとに 0.25 秒かかる回線を再現する(中継)
      let cmds103 = 0;
      const slowProxy = net.createServer((client) => {
        const up = net.connect(IMAP_PORT, '127.0.0.1');
        let q = Promise.resolve();
        client.on('data', (d) => {
          cmds103++;
          q = q.then(() => new Promise((r) => setTimeout(() => (up.write(d), r()), 250)));
        });
        up.on('data', (d) => client.write(d));
        up.on('end', () => client.end());
        client.on('end', () => up.end());
        client.on('error', () => {});
        up.on('error', () => {});
      });
      await new Promise((r) => slowProxy.listen(3959, '127.0.0.1', r));
      const dir103 = path.join(tmp, 'data103');
      fs.mkdirSync(dir103, { recursive: true });
      const app103 = await startApp({ PORT: '3958', DATA_DIR: dir103, HOME: dir103, NO_BROWSER: '1', SYNC_DISABLED: '1', IMAP_PREFETCH: '2', UNREAD_TTL_MS: '20000', SLOW_REQUEST_MS: '500' });
      try {
        const timed = async (p, opts) => {
          const t = Date.now();
          const r = await httpJson(3958, p, opts);
          return { r, ms: Date.now() - t };
        };
        const flagOf = (uid) =>
          imapCheck(async (client) => {
            const lock = await client.getMailboxLock('INBOX');
            try {
              const m = await client.fetchOne(String(uid), { flags: true }, { uid: true });
              return m.flags.has('\\Seen');
            } finally {
              lock.release();
            }
          });
        const add103 = await httpJson(3958, '/api/accounts', {
          method: 'POST',
          body: JSON.stringify({ name: '遅い回線', email: USER, user: USER, pass: PASS, imap: { host: '127.0.0.1', port: 3959, secure: false }, smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false } }),
        });
        const id103 = add103.account.id;
        const list103 = await httpJson(3958, `/api/messages?account=${id103}&mailbox=INBOX`);
        const uids = list103.messages.map((m) => m.uid);
        const [u0, u1] = uids;
        const uOld = uids[Math.min(uids.length - 1, 5)];
        // 新しい 2 通を未読に戻しておく(別の PC から)
        await imapCheck(async (client) => {
          const lock = await client.getMailboxLock('INBOX');
          try {
            await client.messageFlagsRemove(`${u0},${u1}`, ['\\Seen'], { uid: true });
          } finally {
            lock.release();
          }
        });
        // 一覧に出た新しい 2 通の本文が、開く前に裏で取り込まれる(先読み)
        const bodyDir = path.join(dir103, 'cache', 'body');
        const cachedFiles = () => {
          try {
            return fs.readdirSync(bodyDir).flatMap((a) => fs.readdirSync(path.join(bodyDir, a)));
          } catch {
            return [];
          }
        };
        for (let i = 0; i < 60 && cachedFiles().length < 2; i++) await page.waitForTimeout(300);
        const pre = cachedFiles();
        assert(uids.length >= 4 && pre.length === 2 && pre.some((f) => f.endsWith(`-${u0}.json`)) && pre.some((f) => f.endsWith(`-${u1}.json`)),
          `一覧に出た新しいメールの本文が、開く前に裏で取り込まれる(先読み) (控え: ${pre.length} 通)`);
        await page.waitForTimeout(600);
        // 未読の数: 数えたばかりなら、もう一度メールサーバーへ数えに行かない
        // (裏の処理(古い同期データの片付け・待ち受け(IDLE)の合図など)が落ち着くまで待ってから数える)
        const quiet103 = async () => {
          for (let last = -1, i = 0; last !== cmds103 && i < 20; i++) {
            last = cmds103;
            await page.waitForTimeout(1000);
          }
        };
        const n1 = await timed('/api/unread-counts');
        await quiet103();
        const cmdsA = cmds103;
        const n2 = await timed('/api/unread-counts');
        assert(n1.r[id103] >= 2 && n2.r[id103] === n1.r[id103] && n2.ms < 150 && cmds103 === cmdsA,
          `未読の数は、数えたばかりならメールサーバーへ数えに行かない (${n1.ms}ms → ${n2.ms}ms / やり取り ${cmds103 - cmdsA} 回)`);
        // 未読の数を数えているあいだも、メールを開く処理は待たされない(数えるのは同期用の接続で行う)。
        // 数えるのに時間がかかるときは、前に数えた数を返して切り上げる(画面は少しして聞き直す)
        await page.waitForTimeout(800);
        await httpJson(3958, '/api/sync/now', { method: 'POST' }); // (未読の数の覚えを捨てる操作の代わり)
        // (先読みしていないメールを開く。同じ接続で数えていれば、数え終わるまで開く処理が待たされる)
        const uMid = uids[2];
        const slowCount = timed('/api/unread-counts?detail=1');
        await page.waitForTimeout(50);
        const openWhileCounting = await timed(`/api/messages/${uMid}?account=${id103}&mailbox=INBOX`);
        const sc = await slowCount;
        assert(sc.ms > 600 && openWhileCounting.ms < 1600 && sc.r.counts && sc.r.counts[id103] >= 1 && Array.isArray(sc.r.pending),
          `未読の数を数えているあいだも、メールを開く処理は待たされない (開く ${openWhileCounting.ms}ms / 数える ${sc.ms}ms)`);
        // 先読み済みのメールは、メールサーバーを待たずに開ける
        const nBefore = (await httpJson(3958, '/api/unread-counts'))[id103]; // (いまの未読の数)
        await quiet103();
        const cmdsB = cmds103;
        const o0 = await timed(`/api/messages/${u0}?account=${id103}&mailbox=INBOX`);
        assert(o0.ms < 200 && o0.r.uid === u0 && Boolean(o0.r.subject) && (o0.r.text || o0.r.html) !== undefined && cmds103 === cmdsB,
          `先読み済みのメールは、メールサーバーを待たずに開ける (${o0.ms}ms / 開くまでのやり取り ${cmds103 - cmdsB} 回)`);
        // 開いたメールは裏で既読になり(他の PC にも反映)、未読の数も 1 つ減る
        const n3 = await httpJson(3958, '/api/unread-counts');
        const seen0 = await flagOf(u0);
        assert(seen0 === true && n3[id103] === nBefore - 1, `控えから開いたメールも既読になり、未読の数が 1 つ減る (既読: ${seen0} / 未読 ${nBefore}→${n3[id103]})`);
        // 先読みしていないメールは、従来どおりメールサーバーから取る(今回の版でやり取りは減らしている)。2 回目からはすぐ開く
        const o1 = await timed(`/api/messages/${uOld}?account=${id103}&mailbox=INBOX`);
        const o2 = await timed(`/api/messages/${uOld}?account=${id103}&mailbox=INBOX`);
        assert(o1.ms >= 450 && o2.ms < 200 && o2.r.subject === o1.r.subject && o2.r.text === o1.r.text && o2.r.html === o1.r.html,
          `初めて開くメールはメールサーバーから取り、2 回目からはすぐ開く(中身は同じ) (${o1.ms}ms → ${o2.ms}ms)`);
        // 同期(「受信」や画面に戻ったときに動く): 同じ同期データを、取り込みと送信で 2 度読みに行かない
        await httpJson(3958, '/api/sync/now', { method: 'POST' }); // 1 回目(同期データを作る)
        await httpJson(3958, '/api/sync/now', { method: 'POST' }); // 2 回目(この PC の登録などが落ち着く)
        await page.waitForTimeout(9000); // 読んだばかりの写しの期限が切れるのを待つ
        await quiet103();
        const cmdsS = cmds103;
        const s1 = await timed('/api/sync/now', { method: 'POST' });
        const used1 = cmds103 - cmdsS;
        // 同時に 3 回頼まれても、同期は 1 回だけ動かして結果を分け合う
        // (ほかの PC 役のアプリが同じ同期データを書いた直後に当たると、その取り込みの分だけ増える。
        //  それはここで確かめたいことではないので、落ち着いたところで測り直す)
        let three = [];
        let used3 = Infinity;
        for (let attempt = 0; attempt < 3 && used3 > used1 + 1; attempt++) {
          await page.waitForTimeout(9000);
          await quiet103();
          const cmdsT = cmds103;
          three = await Promise.all([1, 2, 3].map(() => timed('/api/sync/now', { method: 'POST' })));
          used3 = cmds103 - cmdsT;
        }
        assert(s1.r.ok === true && used1 <= 7 && three.every((x) => x.r.ok === true) && used3 <= used1 + 1,
          `変更が無いときの同期は、同期データを 1 度だけ読む。同時に何度頼まれても 1 回分で済む (やり取り ${used1} 回・${s1.ms}ms / 同時 3 回で ${used3} 回)`);
        // 「要返信」ビュー: 要返信のメールが 1 通も無いとき、2 回目からは最新 200 件の印を 1 通ずつ見に行かない
        await quiet103();
        const cmdsN1 = cmds103;
        const nr1 = await timed('/api/smart/needsReply');
        await quiet103();
        const used1n = cmds103 - cmdsN1;
        const cmdsN2 = cmds103;
        const nr2 = await timed('/api/smart/needsReply');
        await quiet103();
        const used2n = cmds103 - cmdsN2;
        assert(Array.isArray(nr1.r.messages) && Array.isArray(nr2.r.messages) && nr2.r.messages.length === nr1.r.messages.length && nr2.ms < nr1.ms - 300,
          `「要返信」が 0 件のとき、2 回目からは最新 200 件を見に行かない (やり取り ${used1n}→${used2n} 回 / ${nr1.ms}→${nr2.ms}ms)`);
        // 時間のかかった同期は、内訳(読み込み・反映・送信)が「同期の状況」に残る
        await page.waitForTimeout(600);
        const st103 = await httpJson(3958, '/api/sync/status');
        const det103 = (st103.slow || []).filter((x) => x.kind === 'sync');
        const lastDet = det103[det103.length - 1]?.what || '';
        assert(/読み込み [\d.]+ 秒.*反映 [\d.]+ 秒.*送信 [\d.]+ 秒\(書き込み \d+ 件/.test(lastDet) && Array.isArray(st103.lastPushTimings) && st103.lastPushTimings.length >= 1,
          `時間のかかった同期は、内訳が「同期の状況」に残る (${lastDet})`);
        // PC を起動した直後(まだメールサーバーにつながっていないうち)でも、控えのあるメールはすぐ開ける
        app103.kill();
        await page.waitForTimeout(500);
        const app103b = await startApp({ PORT: '3958', DATA_DIR: dir103, HOME: dir103, NO_BROWSER: '1', SYNC_DISABLED: '1', IMAP_PREFETCH: '2', UNREAD_TTL_MS: '20000' });
        try {
          const cold = await timed(`/api/messages/${u0}?account=${id103}&mailbox=INBOX`);
          assert(cold.ms < 200 && cold.r.subject === o0.r.subject && cold.r.text === o0.r.text,
            `PC を起動した直後でも、控えのあるメールはメールサーバーを待たずに開ける (${cold.ms}ms)`);
          // アカウントを消すと、本文の控えも消える
          await httpJson(3958, `/api/accounts/${id103}`, { method: 'DELETE' });
          assert(cachedFiles().length === 0, 'アカウントを消すと、本文の控えも消える');
        } finally {
          app103b.kill();
        }
      } finally {
        app103.kill();
        slowProxy.close();
      }
    }

    // ---- 104. 前回開いたままだった別ウィンドウ(ブラウザが開き直したもの)は、自分で閉じる ----
    console.log('== 104. 前回開いたままだった別ウィンドウは自分で閉じる / 表示できないメールの窓はわけを出す ==');
    {
      const origin104 = await page.evaluate(() => location.origin);
      const acc104 = await page.evaluate(() => state.accounts.find((a) => a.hasPass && a.type !== 'pop3').id);
      const list104 = await httpJson(APP_PORT, `/api/messages?account=${acc104}&mailbox=INBOX`);
      const uid104 = list104.messages[0].uid;
      const bootNow = (await httpJson(APP_PORT, '/api/config')).bootId;
      const msgUrl = (acc, boot) => `${origin104}/?standalone=msg&account=${acc}&mailbox=INBOX&uid=${uid104}${boot === undefined ? '' : `&boot=${boot}`}`;
      const openFromMain = async (url) => {
        const [p] = await Promise.all([page.waitForEvent('popup'), page.evaluate((u) => void window.open(u, '_blank', 'width=900,height=700'), url)]);
        await p.waitForLoadState('domcontentloaded').catch(() => {});
        return p;
      };
      // メールの画面から開いた窓(本体の印が同じ・開いた画面とつながっている)は、ふつうにメールを表示する
      const fresh = await openFromMain(msgUrl(acc104, bootNow));
      await fresh.waitForSelector('#tab-content .mail-header h2', { timeout: 10000 }).catch(() => {});
      const freshOk = (await fresh.$('#tab-content .mail-header h2')) && !(await fresh.$('#leftover-notice'));
      assert(Boolean(bootNow) && freshOk, 'メールの画面から開いた別ウィンドウは、ふつうにメールを表示する');
      await fresh.close();
      // 前回の残りもの(本体の印が違い、開いた画面ともつながっていない = ブラウザが開き直した窓)は、自分で閉じる
      for (const boot of ['oldboot', undefined]) {
        // (開いた画面とのつながり(opener)を持たない窓 = ブラウザが前回の窓を開き直したときと同じ状態)
        const [left] = await Promise.all([page.waitForEvent('popup'), page.evaluate((u) => void window.open(u, '_blank', 'noopener'), msgUrl(acc104, boot))]);
        const closed = left.isClosed() ? Promise.resolve(true) : new Promise((r) => left.on('close', () => r(true)));
        const didClose = await Promise.race([closed, new Promise((r) => setTimeout(() => r(false), 4000))]);
        const notice = didClose ? false : await left.$('#leftover-notice').then(Boolean).catch(() => false);
        const text = notice ? await left.textContent('#leftover-notice') : '';
        assert(didClose || (notice && /前回開いたまま/.test(text) && !/アカウントが見つかりません/.test(text)),
          `前回開いたままだった別ウィンドウ(${boot ? '前の本体の印' : '印なし = 以前の版で開いた窓'})は、自分で閉じる(閉じられなければわけを出す) (閉じた: ${didClose} / 案内: ${notice})`);
        if (!didClose) await left.close().catch(() => {});
      }
      // 開いたあとで、アカウントやメールが無くなっていたとき: エラーではなく、わけと「閉じる」を出す
      const gone = await openFromMain(msgUrl('00000000-0000-0000-0000-000000000000', bootNow));
      await gone.waitForSelector('#leftover-notice', { timeout: 10000 }).catch(() => {});
      const goneText = (await gone.$('#leftover-notice')) ? await gone.textContent('#leftover-notice') : '';
      assert(/もう表示できません/.test(goneText) && /設定し直した/.test(goneText) && (await gone.$('#leftover-close')) && (await gone.$('#leftover-main')),
        `表示できないメールの窓は、わけと「閉じる」「メールの画面を開く」を出す (${goneText.replace(/\s+/g, ' ').slice(0, 80)})`);
      await gone.close().catch(() => {});
    }

    // ---- 105. 一覧の読み込みを待つあいだに選んだメールは、読み込みが終わっても選んだまま ----
    console.log('== 105. 一覧の読み込みを待つあいだに選んだメールは、選んだまま ==');
    {
      await openAccount(page, 'テスト 太郎');
      await page.waitForSelector('#list-items tr[data-uid]', { timeout: 10000 });
      // 一覧の読み込みに時間がかかる状況を作る(読み込みの応答を 2 秒遅らせる)
      await page.route('**/api/messages?*', async (route) => {
        await new Promise((r) => setTimeout(r, 2000));
        await route.continue();
      });
      const loading = page.evaluate(() => loadMessages());
      await page.waitForTimeout(300);
      await page.check('#mail-sel-all'); // 読み込みを待つあいだに「すべて選択」
      const pickedBefore = await page.evaluate(() => state.selectedMsgs.size);
      await loading;
      await page.unroute('**/api/messages?*');
      const after = await page.evaluate(() => ({ n: state.selectedMsgs.size, all: state.loadedMessages.length, bar: !document.querySelector('#mail-bulkbar').hidden, box: document.querySelector('#mail-sel-all').checked }));
      assert(pickedBefore > 0 && after.n === after.all && after.n > 0 && after.bar && after.box,
        `一覧の読み込みを待つあいだに選んだメールは、読み込みが終わっても選んだまま (${pickedBefore} → ${after.n}/${after.all} 件)`);
      await page.click('#mail-bulk-clear');
    }

    // ---- 106. IMAP の一覧は、少し前に取ったものをすぐ出し、最新は裏で取り直す / 時間の内訳を記録に残す ----
    console.log('== 106. IMAP の一覧は直前の結果をすぐ出し、最新は裏で取り直す / 一覧の時間の内訳を残す ==');
    {
      // メールサーバーとのやり取り 1 回ごとに 0.2 秒かかる回線(中継)
      const slowProxy106 = net.createServer((client) => {
        const up = net.connect(IMAP_PORT, '127.0.0.1');
        let q = Promise.resolve();
        client.on('data', (d) => {
          q = q.then(() => new Promise((r) => setTimeout(() => (up.write(d), r()), 200)));
        });
        up.on('data', (d) => client.write(d));
        up.on('end', () => client.end());
        client.on('end', () => up.end());
        client.on('error', () => {});
        up.on('error', () => {});
      });
      await new Promise((r) => slowProxy106.listen(3972, '127.0.0.1', r));
      const dir106 = path.join(tmp, 'data106');
      fs.mkdirSync(dir106, { recursive: true });
      const app106 = await startApp({ PORT: '3971', DATA_DIR: dir106, HOME: dir106, NO_BROWSER: '1', SYNC_DISABLED: '1', IMAP_LIST_CACHE: '1', IMAP_LIST_FRESH_MS: '1500', SLOW_REQUEST_MS: '300' });
      try {
        const timed = async (p, opts) => {
          const t = Date.now();
          const r = await httpJson(3971, p, opts);
          return { r, ms: Date.now() - t };
        };
        const add106 = await httpJson(3971, '/api/accounts', {
          method: 'POST',
          body: JSON.stringify({ name: '遅い回線2', email: USER, user: USER, pass: PASS, imap: { host: '127.0.0.1', port: 3972, secure: false }, smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false } }),
        });
        const id106 = add106.account.id;
        const listUrl = `/api/messages?account=${id106}&mailbox=INBOX`;
        // いちばん新しいメールを未読にしておく(別の PC から)
        const first = await httpJson(3971, listUrl);
        const u0 = first.messages[0].uid;
        await imapCheck(async (client) => {
          const lock = await client.getMailboxLock('INBOX');
          try {
            await client.messageFlagsRemove(String(u0), ['\\Seen'], { uid: true });
          } finally {
            lock.release();
          }
        });
        const forced = await timed(listUrl); // (「受信」と同じ: メールサーバーへ問い合わせて待つ)
        const c1 = await timed(listUrl, { cached: true });
        assert(forced.ms >= 300 && c1.ms < 200 && c1.r.refreshing === false && c1.r.messages.length === forced.r.messages.length && c1.r.messages[0].seen === false,
          `少し前に取ったばかりの一覧は、メールサーバーを待たずにすぐ出る (${forced.ms}ms → ${c1.ms}ms)`);
        // 時間のかかった一覧は、「接続・フォルダを開く・一覧の取得」の内訳が記録に残る
        const st106 = await httpJson(3971, '/api/sync/status');
        const slow106 = (st106.slow || []).filter((x) => x.kind === 'request' && /GET \/api\/messages/.test(x.what));
        const lastSlow = slow106[slow106.length - 1]?.what || '';
        assert(/接続 [\d.]+ 秒 \/ フォルダを開く [\d.]+ 秒 \/ 一覧の取得 [\d.]+ 秒/.test(lastSlow), `時間のかかった一覧は、内訳が記録に残る (${lastSlow})`);
        // メールを開いて既読にすると、覚えた一覧でも既読になる(一覧に戻って未読に見えない)
        await httpJson(3971, `/api/messages/${u0}?account=${id106}&mailbox=INBOX`);
        const c2 = await timed(listUrl, { cached: true });
        assert(c2.ms < 200 && c2.r.messages.find((m) => m.uid === u0)?.seen === true, `開いたメールは、すぐ出す一覧でも既読になっている (${c2.ms}ms)`);
        // しばらくたってから届いたメール: まず覚えた一覧をすぐ出し(新着を確認中)、裏で取り直したあとは新着も出る
        await imapCheck(async (client) => {
          await client.append('INBOX', ['From: someone@example.com', `To: ${USER}`, 'Subject: 106 new arrival', 'Content-Type: text/plain; charset=utf-8', '', 'hello'].join('\r\n'));
        });
        await page.waitForTimeout(1700); // (取ってから時間がたった)
        const c3 = await timed(listUrl, { cached: true });
        assert(c3.ms < 200 && c3.r.refreshing === true && !c3.r.messages.some((m) => m.subject === '106 new arrival'),
          `時間がたった一覧も、まずすぐ出し、新着は裏で確かめる (${c3.ms}ms / 確認中: ${c3.r.refreshing})`);
        let c4 = null;
        for (let i = 0; i < 40; i++) {
          await page.waitForTimeout(300);
          c4 = await timed(listUrl, { cached: true });
          if (!c4.r.refreshing) break;
        }
        assert(c4 && c4.r.refreshing === false && c4.r.messages.some((m) => m.subject === '106 new arrival') && c4.r.total === c3.r.total + 1,
          `裏で取り直したあとは、新着も一覧に出る (${c3.r.total} → ${c4?.r.total} 通)`);
        // この PC で操作(★を付けるなど)したあとは、覚えた一覧を使わずに問い合わせ直す
        const u1 = c4.r.messages.find((m) => !m.flagged).uid;
        await httpJson(3971, `/api/messages/${u1}/flags?account=${id106}&mailbox=INBOX`, { method: 'POST', body: JSON.stringify({ flagged: true }) });
        const c5 = await timed(listUrl, { cached: true });
        assert(c5.r.refreshing === false && c5.r.messages.find((m) => m.uid === u1)?.flagged === true && c5.ms >= 300,
          `この PC で操作したあとは、問い合わせ直した一覧を出す (★: ${c5.r.messages.find((m) => m.uid === u1)?.flagged} / ${c5.ms}ms)`);
        // 「すべての受信トレイ」も同じように、少し前の結果をすぐ出す
        await timed(`/api/unified?limit=50`);
        const u2 = await timed(`/api/unified?limit=50`, { cached: true });
        assert(u2.ms < 200 && u2.r.messages.some((m) => m.subject === '106 new arrival'), `「すべての受信トレイ」も、少し前の結果をすぐ出す (${u2.ms}ms)`);
      } finally {
        app106.kill();
        slowProxy106.close();
      }
    }

    console.log('== 107. Hotmail / Outlook.com: 「Microsoft でログイン」でパスワード無しに受信・送信できる ==');
    {
      const dir107 = path.join(tmp, 'data107');
      fs.mkdirSync(dir107, { recursive: true });
      const app107 = await startApp({ PORT: '3969', DATA_DIR: dir107, HOME: dir107, NO_BROWSER: '1', SYNC_DISABLED: '1', MS_RT_PROMOTE_MS: '600000' });
      let app107c = null; // (途中で設定を変えて立ち上げ直した本体)
      try {
        const srv = { imap: { host: '127.0.0.1', port: IMAP_PORT, secure: false }, smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false } };
        const cfgM = await httpJson(3969, '/api/oauth/microsoft');
        assert(cfgM.configured === true && cfgM.builtIn === true && cfgM.redirectUri === 'http://localhost:3969/api/oauth/microsoft/callback',
          `Microsoft は組み込みの登録で最初から使え、戻り先は localhost (実際: ${JSON.stringify(cfgM)})`);
        const badId = await fetch('http://127.0.0.1:3969/api/oauth/microsoft', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientId: 'not-a-guid' }) });
        assert(badId.status === 400, '形の違うクライアント ID は保存しない');
        const addM = await httpJson(3969, '/api/accounts', { method: 'POST', body: JSON.stringify({ name: 'Hotmail 花子', email: MS_USER, user: MS_USER, auth: 'oauth', oauthProvider: 'microsoft', pass: '', ...srv }) });
        assert(addM.ok === true && addM.account.auth === 'oauth' && addM.account.oauthProvider === 'microsoft' && addM.account.hasPass === false, 'Microsoft でログインするアカウントをログイン待ちで作れる');
        const mid = addM.account.id;
        const runMs = async () => {
          const start = await fetch(`http://127.0.0.1:3969/api/oauth/microsoft/start?account=${mid}`, { redirect: 'manual' });
          if (start.status !== 302) return { status: start.status, text: await start.text() };
          const auth = await fetch(start.headers.get('location'), { redirect: 'manual' });
          const back = await fetch(auth.headers.get('location'), { redirect: 'manual' });
          return { status: back.status, text: await back.text() };
        };
        const f1 = await runMs();
        const qa = msMock.lastAuth || {};
        assert(f1.status === 200 && /Microsoft でログインできました/.test(f1.text), `許可の後、戻り先(localhost)で保存されて完了画面が出る (実際: ${f1.status} ${f1.text.slice(0, 80)})`);
        assert(qa.client_id === process.env.MS_OAUTH_CLIENT_ID && qa.login_hint === MS_USER && qa.code_challenge_method === 'S256' && /offline_access/.test(qa.scope) && /IMAP\.AccessAsUser\.All/.test(qa.scope) && /SMTP\.Send/.test(qa.scope) && qa.redirect_uri === 'http://localhost:3969/api/oauth/microsoft/callback',
          'Microsoft へは正しいアカウントの指定・PKCE・IMAP/SMTP とオフラインのスコープ付きで送る');
        assert(msMock.lastTokenReq && !('client_secret' in msMock.lastTokenReq), 'シークレットは送らない(パブリック クライアント)');
        const accM = (await httpJson(3969, '/api/config')).accounts.find((a) => a.id === mid);
        assert(accM.auth === 'oauth' && accM.hasPass === true && accM.oauthEmail === MS_USER && accM.oauthProvider === 'microsoft', 'ログイン後は Microsoft の OAuth で使える状態になる');
        const listM = await httpJson(3969, `/api/messages?account=${mid}&mailbox=INBOX`);
        assert(Array.isArray(listM.messages), `パスワード無しで受信できる(IMAP XOAUTH2) (実際: ${listM.error || ''})`);
        const sentBefore = smtpReceived.length;
        const sendM = await httpJson(3969, '/api/send', { method: 'POST', body: JSON.stringify({ account: mid, to: 'ms-dest@example.org', subject: 'Hotmail 送信', text: 'XOAUTH2 で送る', sendId: 'send-107' }) });
        assert(sendM.ok === true && smtpReceived.length === sentBefore + 1, `パスワード無しで送信できる(SMTP XOAUTH2) (実際: ${sendM.error || ''})`);
        // 更新トークンは使うたびに新しくなる。次の更新には、直前に受け取った新しい方を使う
        // (接続は使い回されるので、毎回トークンを取り直す診断で確かめる。アクセストークンは 1 秒で切れる)
        const used0 = msMock.refreshUsed.length;
        for (let i = 0; i < 2; i++) {
          await new Promise((r) => setTimeout(r, 1200));
          await httpJson(3969, '/api/accounts/diagnose', { method: 'POST', body: JSON.stringify({ id: mid, user: MS_USER, ...srv }) });
        }
        const usedNow = msMock.refreshUsed.slice(used0);
        const nums = usedNow.map((t) => Number(t.split('-')[1]));
        assert(usedNow.length >= 2 && nums[1] > nums[0], `新しく受け取った更新トークンを次から使う (実際: ${usedNow.join(', ')})`);
        const onDisk = JSON.parse(fs.readFileSync(path.join(dir107, 'config.json'), 'utf8')).accounts.find((a) => a.id === mid);
        assert(onDisk.oauthRt?.rt && onDisk.oauthRt.base === onDisk.pass, '新しい更新トークンはこの PC に覚えておく(鍵そのものは週 1 回入れ替える)');
        const diagM = await httpJson(3969, '/api/accounts/diagnose', { method: 'POST', body: JSON.stringify({ id: mid, user: MS_USER, ...srv }) });
        assert(diagM.verdict?.severity === 'ok' && diagM.checks.some((c) => /Microsoft のアクセストークン/.test(c.name) && c.ok) && diagM.checks.some((c) => /Microsoft でログイン/.test(c.name) && c.ok),
          `診断も Microsoft の OAuth で通る (実際: ${diagM.verdict?.title})`);
        // 鍵(pass)が古くなったら(ここでは 1 秒)、新しい更新トークンを鍵そのものに入れ替えて、前の鍵も覚えておく
        // (最初の更新トークンは 90 日で切れるので、他の PC へ配る鍵も新しく保つ)
        {
          app107.kill();
          await new Promise((r) => setTimeout(r, 500));
          const app107b = await startApp({ PORT: '3969', DATA_DIR: dir107, HOME: dir107, NO_BROWSER: '1', SYNC_DISABLED: '1', MS_RT_PROMOTE_MS: '1000' });
          try {
            const before = JSON.parse(fs.readFileSync(path.join(dir107, 'config.json'), 'utf8')).accounts.find((a) => a.id === mid);
            await new Promise((r) => setTimeout(r, 1200));
            await httpJson(3969, '/api/accounts/diagnose', { method: 'POST', body: JSON.stringify({ id: mid, user: MS_USER, ...srv }) });
            const after = JSON.parse(fs.readFileSync(path.join(dir107, 'config.json'), 'utf8')).accounts.find((a) => a.id === mid);
            assert(after.pass !== before.pass && msMock.issued.has(after.pass) && after.passTs > before.passTs && !after.oauthRt && (after.prevSecrets || []).some((x) => x.secret === before.pass),
              `鍵が古くなったら新しい更新トークンに入れ替え、前の鍵も覚えておく (前: ${before.pass} → 後: ${after.pass})`);
            const listAfter = await httpJson(3969, `/api/messages?account=${mid}&mailbox=INBOX`);
            assert(Array.isArray(listAfter.messages), '入れ替えた後も受信できる');
          } finally {
            app107b.kill();
            await new Promise((r) => setTimeout(r, 500));
          }
          app107c = await startApp({ PORT: '3969', DATA_DIR: dir107, HOME: dir107, NO_BROWSER: '1', SYNC_DISABLED: '1', MS_RT_PROMOTE_MS: '600000' });
        }
        // 別の Microsoft アカウントでログインしたら拒否(元の状態は壊さない)
        msMock.email = 'other@outlook-example.com';
        const f2 = await runMs();
        msMock.email = MS_USER;
        assert(f2.status === 400 && /別の Microsoft アカウント/.test(f2.text) && /other@outlook-example\.com/.test(f2.text), '別のアカウントでログインすると拒否される');
        // 許可の画面で断ったら、わけと次にすることが出る
        msMock.deny = true;
        const f3 = await runMs();
        msMock.deny = false;
        assert(f3.status === 400 && /access_denied/.test(f3.text) && /はい\(許可\)/.test(f3.text), '許可を断ったときは、もう一度ログインして許可するよう案内する');
        // 許可が取り消されたら、「Microsoft でログインし直す」が案内される
        msMock.revoked = true;
        await new Promise((r) => setTimeout(r, 1200));
        const diagR = await httpJson(3969, '/api/accounts/diagnose', { method: 'POST', body: JSON.stringify({ id: mid, user: MS_USER, ...srv }) });
        msMock.revoked = false;
        assert(/Microsoft のログインが使えません/.test(diagR.verdict?.title || '') && diagR.verdict.steps.some((t) => /Microsoft でログイン/.test(t)), `許可が取り消されると Microsoft でのログインし直しが案内される (実際: ${diagR.verdict?.title})`);
        // パスワードで入れようとしたとき(Microsoft のサーバー)は、パスワードが廃止されていることを案内する
        const { explainFailure } = require(path.join(ROOT, 'lib/diagnose.js'));
        const ex = explainFailure({ recvHost: 'outlook.office365.com', user: 'a@hotmail.com', pass: 'x', loginText: 'NO AUTHENTICATE failed.', loginOk: false, type: 'imap', auth: 'password' });
        assert(/パスワードでは接続できません/.test(ex.title) && ex.steps.some((t) => /Microsoft でログイン/.test(t)), `Hotmail をパスワードで設定しようとすると、Microsoft でログインするよう案内する (実際: ${ex.title})`);
      } finally {
        app107.kill();
        if (app107c) app107c.kill();
      }
      // 画面: Hotmail のアドレスを入れるだけで、サーバーと「Microsoft でログイン」が自動で選ばれる
      await page.evaluate(() => openSettings(null));
      await page.fill('#cfg-user', 'someone@hotmail.co.jp');
      await page.locator('#cfg-user').blur();
      await page.waitForFunction(() => document.querySelector('#cfg-imap-host').value === 'outlook.office365.com', null, { timeout: 5000 }).catch(() => {});
      const ui107 = await page.evaluate(() => ({
        imap: document.querySelector('#cfg-imap-host').value,
        smtp: `${document.querySelector('#cfg-smtp-host').value}:${document.querySelector('#cfg-smtp-port').value}`,
        auth: document.querySelector('#cfg-auth').value,
        btn: document.querySelector('#oauth-login-btn').textContent,
        passHidden: document.querySelector('#cfg-pass-label').hidden,
        msShown: !document.querySelector('#ms-client-details').hidden,
        googleHidden: document.querySelector('#oauth-client-details').hidden,
        msStatus: document.querySelector('#ms-client-status').textContent,
      }));
      assert(ui107.imap === 'outlook.office365.com' && ui107.smtp === 'smtp.office365.com:587' && ui107.auth === 'oauth' && /Microsoft でログイン/.test(ui107.btn) && ui107.passHidden,
        `Hotmail のアドレスで、サーバーと「Microsoft でログイン」が自動で入り、パスワード欄は出ない (実際: ${JSON.stringify(ui107)})`);
      assert(ui107.msShown && ui107.googleHidden && /組み込み/.test(ui107.msStatus), 'Google 用の設定欄は出さず、Microsoft は組み込みの登録を使うと出る');
      // Gmail のアドレスに直すと、Google のサーバーと元の方式(パスワード)に戻る。そこで OAuth を選べば Google になる
      await page.fill('#cfg-user', 'someone@gmail.com');
      await page.locator('#cfg-user').blur();
      await page.waitForFunction(() => document.querySelector('#cfg-imap-host').value === 'imap.gmail.com', null, { timeout: 5000 }).catch(() => {});
      assert((await page.inputValue('#cfg-imap-host')) === 'imap.gmail.com' && (await page.inputValue('#cfg-auth')) === 'password' && !(await page.$eval('#cfg-pass-label', (el) => el.hidden)),
        'Gmail のアドレスに直すと Google のサーバーに変わり、自動で切り替えた方式はパスワードに戻る');
      await page.selectOption('#cfg-auth', 'oauth');
      assert(/Google でログイン/.test(await page.textContent('#oauth-login-btn')) && !(await page.$eval('#oauth-client-details', (el) => el.hidden)), 'Gmail で OAuth を選ぶと「Google でログイン」になる');
      await page.click('#settings-dialog .cancel');
    }

    console.log('== 108. 危険なメールの見分け: なりすまし・偽のリンク・危険な添付を知らせ、開く前に確かめる ==');
    {
      // 外部の画像(開いたことが相手に伝わる仕掛け)の代わり: 読み込まれた回数を数える
      let trackHits = 0;
      const tracker = http.createServer((req, res) => {
        trackHits++;
        res.writeHead(200, { 'Content-Type': 'image/gif' });
        res.end(Buffer.from('R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==', 'base64'));
      });
      await new Promise((r) => tracker.listen(3967, '127.0.0.1', r));
      try {
        const acc108 = (await httpJson(APP_PORT, '/api/config')).accounts.find((a) => a.email === USER);
        const b64 = (buf) => Buffer.from(buf).toString('base64');
        const { buildZip } = require(path.join(ROOT, 'lib/zip.js'));
        const att = (name, type, buf) => [
          '--b108',
          `Content-Type: ${type}; name="=?UTF-8?B?${b64(name)}?="`,
          'Content-Transfer-Encoding: base64',
          `Content-Disposition: attachment; filename="=?UTF-8?B?${b64(name)}?="`,
          '',
          b64(buf),
        ];
        const htmlA =
          '<html><head><title>x</title></head><body><p>お客様の口座を確認してください</p>' +
          '<p><a id="fake" href="https://evil.example/login">https://www.bank-example.co.jp/login</a></p>' +
          '<p><a id="js" href="javascript:alert(1)">こちら</a></p>' +
          '<img src="http://127.0.0.1:3967/track.gif" width="1" height="1">' +
          '<form><input type="password" name="pw"></form></body></html>';
        await imapCheck(async (client) => {
          // A: 表示名に別のアドレス・返信先がフリーメール・表示と行き先の違うリンク・パスワードの入力欄・外部の画像
          await client.append('INBOX', [
            'From: "support@bank-example.co.jp" <x9@evil.example>',
            `To: ${USER}`,
            'Reply-To: helper.bank@gmail.com',
            'Authentication-Results: mx.test.example; spf=fail smtp.mailfrom=evil.example; dkim=none; dmarc=fail header.from=evil.example',
            'Authentication-Results: forged.example; dmarc=pass',
            'Subject: 108 phishing',
            'MIME-Version: 1.0',
            'Content-Type: multipart/alternative; boundary="a108"',
            '',
            '--a108',
            'Content-Type: text/plain; charset=utf-8',
            '',
            'お客様の口座を確認してください https://203.0.113.9/login',
            '--a108',
            'Content-Type: text/html; charset=utf-8',
            '',
            htmlA,
            '--a108--',
            '',
          ].join('\r\n'));
          // B: 危険な添付(文書に見せかけたプログラム・中にスクリプトの入った ZIP・中身がプログラムの「PDF」)と、ふつうの PDF
          await client.append('INBOX', [
            'From: Keiri <keiri@partner-example.co.jp>',
            `To: ${USER}`,
            'Subject: 108 attachments',
            'MIME-Version: 1.0',
            'Content-Type: multipart/mixed; boundary="b108"',
            '',
            '--b108',
            'Content-Type: text/plain; charset=utf-8',
            '',
            '請求書を送ります',
            ...att('請求書.pdf.exe', 'application/octet-stream', Buffer.from('MZ\x90\x00dummy')),
            ...att('資料.zip', 'application/zip', buildZip([{ name: 'readme.txt', data: Buffer.from('x') }, { name: 'invoice.js', data: Buffer.from('WScript.Echo(1)') }])),
            ...att('disguised.pdf', 'application/pdf', Buffer.from('MZ\x90\x00\x03\x00\x00\x00not a pdf')),
            ...att('議事録.pdf', 'application/pdf', Buffer.from('%PDF-1.4\n%%EOF\n')),
            '--b108--',
            '',
          ].join('\r\n'));
          // C: 問題のないメール(表示と行き先は同じ組織。受信サーバーの確認も通っている)
          await client.append('INBOX', [
            'From: Taro <taro@partner-example.co.jp>',
            `To: ${USER}`,
            'Authentication-Results: mx.test.example; spf=pass; dkim=pass; dmarc=pass',
            'Subject: 108 clean',
            'MIME-Version: 1.0',
            'Content-Type: text/html; charset=utf-8',
            '',
            '<html><body><p><a id="ok" href="https://shop.partner-example.co.jp/x">https://www.partner-example.co.jp/x</a></p></body></html>',
          ].join('\r\n'));
          // E: 配信サービス経由のお知らせ(表示は店の URL、行き先は配信サービス。正しいメールでもよくある形)
          await client.append('INBOX', [
            'From: Shop News <news@shop-example.com>',
            `To: ${USER}`,
            'Authentication-Results: mx.test.example; spf=pass; dkim=pass; dmarc=pass',
            'Subject: 108 newsletter',
            'MIME-Version: 1.0',
            'Content-Type: text/html; charset=utf-8',
            '',
            '<html><body><p>新商品のお知らせ <a id="trk" href="https://click.mailer-example.net/c/123">https://www.shop-example.com/new</a> <a id="plain" href="https://click.mailer-example.net/c/456">詳しくはこちら</a></p></body></html>',
          ].join('\r\n'));
          // D: 自分たちと同じドメインを名乗り、受信サーバーが確認できていないメール
          await client.append('INBOX', [
            `From: Jimucho <boss@${USER.split('@')[1]}>`,
            `To: ${USER}`,
            'Authentication-Results: mx.test.example; spf=softfail smtp.mailfrom=evil.example; dkim=none',
            'Subject: 108 own domain',
            'Content-Type: text/plain; charset=utf-8',
            '',
            '至急、振込をお願いします',
          ].join('\r\n'));
        });
        const list108 = await httpJson(APP_PORT, `/api/messages?account=${acc108.id}&mailbox=INBOX`);
        const uidOf = (subj) => list108.messages.find((m) => m.subject === subj)?.uid;
        const msgA = await httpJson(APP_PORT, `/api/messages/${uidOf('108 phishing')}?account=${acc108.id}&mailbox=INBOX`);
        assert(/helper\.bank@gmail\.com/.test(msgA.replyTo || '') && /^mx\.test\.example;/.test(msgA.authResults || '') && !/forged/.test(msgA.authResults || ''),
          `本体は返信先と、いちばん上の「差出人の確認の結果」だけを画面へ渡す (実際: ${msgA.replyTo} / ${String(msgA.authResults).slice(0, 40)})`);

        // 画面: 確認の窓(askDialog)と、新しいタブ(window.open)を記録に置き換える(本物の確認の窓は E の中で試す)
        await page.evaluate(() => {
          window.__c108 = { confirms: [], opens: [], answer: false, origAsk: window.askDialog, origOpen: window.open, origAlways: state.ui.alwaysHtml };
          window.__c108.fake = async (o) => (window.__c108.confirms.push([o.title, ...(o.lines || []), ...(o.reasons || [])].join('\n')), { ok: window.__c108.answer, checked: false });
          window.askDialog = window.__c108.fake;
          window.open = (u) => (window.__c108.opens.push(String(u)), null);
          state.ui.alwaysHtml = true; // 「常にHTMLで表示」にしてあっても、注意の出るメールは文字から見せる
        });
        const c108 = () => page.evaluate(() => ({ confirms: window.__c108.confirms.slice(), opens: window.__c108.opens.slice() }));
        const answer = (v) => page.evaluate((x) => { window.__c108.answer = x; window.__c108.confirms.length = 0; window.__c108.opens.length = 0; }, v);
        await page.evaluate((id) => selectAccount(id), acc108.id);
        const openBySubject = async (subj) => {
          await page.waitForSelector(`#list-items tr:has-text("${subj}")`, { timeout: 15000 });
          await page.click(`#list-items tr:has-text("${subj}")`);
          await page.waitForFunction((t) => document.querySelector('#preview-pane .mail-header h2')?.textContent === t, subj, { timeout: 15000 });
        };

        // ---- A: なりすまし + 偽のリンク ----
        await openBySubject('108 phishing');
        const bannerA = await page.evaluate(() => ({
          cls: document.querySelector('#preview-pane .mail-risk').className,
          text: document.querySelector('#preview-pane .mail-risk').textContent,
          textFirst: Boolean(document.querySelector('#preview-pane .show-html-btn')) && !document.querySelector('#preview-pane .mail-body iframe'),
          alwaysHidden: document.querySelector('#preview-pane .always-html')?.closest('label')?.hidden,
        }));
        assert(/risk-danger/.test(bannerA.cls) && /危険な可能性が高い/.test(bannerA.text), `なりすましのメールを開くと、いちばん上に「危険」の帯が出る (実際: ${bannerA.cls})`);
        assert(/support@bank-example\.co\.jp/.test(bannerA.text) && /x9@evil\.example/.test(bannerA.text), '表示名に書かれたアドレスと、実際のアドレスの違いを示す');
        assert(/helper\.bank@gmail\.com/.test(bannerA.text), '返信がフリーメールに届くことを示す');
        assert(/表示は「www\.bank-example\.co\.jp」/.test(bannerA.text) && /evil\.example/.test(bannerA.text), '表示と行き先の違うリンクがあることを示す');
        assert(/パスワードを入力させる欄/.test(bannerA.text), 'パスワードの入力欄があることを示す');
        assert(bannerA.textFirst && bannerA.alwaysHidden === true, '「常にHTMLで表示」でも、注意の出るメールはまず文字だけで見せる');
        await page.screenshot({ path: path.join(SHOT_DIR, '108-risk-banner.png') });
        // 文字だけの表示のリンク(名前のない接続先): 確かめてから開く。「いいえ」なら開かない
        await answer(false);
        await page.click('#preview-pane .text-fallback a');
        let rec = await c108();
        assert(rec.confirms.length === 1 && /行き先: 203\.0\.113\.9/.test(rec.confirms[0]) && rec.opens.length === 0, `リンクを押すと本当の行き先を見せて確かめ、「いいえ」なら開かない (実際: ${rec.confirms[0]?.slice(0, 60)})`);
        // HTML で表示: 外部の画像は読み込まない
        trackHits = 0;
        await page.click('#preview-pane .show-html-btn');
        await page.waitForSelector('#preview-pane .mail-body iframe');
        const frameA = page.frameLocator('#preview-pane .mail-body iframe');
        await frameA.locator('#fake').waitFor({ timeout: 10000 });
        await page.waitForTimeout(700);
        const htmlState = await page.evaluate(() => ({
          bar: Boolean(document.querySelector('#preview-pane .remote-blocked')),
          title: document.querySelector('#preview-pane .mail-body iframe').contentDocument.querySelector('#fake').title,
        }));
        assert(htmlState.bar && trackHits === 0, `注意の出るメールを HTML で表示しても、外部の画像は読み込まない (読み込み: ${trackHits} 回)`);
        assert(htmlState.title === '行き先: https://evil.example/login', `リンクにマウスを乗せると本当の行き先が出る (実際: ${htmlState.title})`);
        await answer(false);
        await frameA.locator('#fake').click();
        rec = await c108();
        assert(rec.confirms.length === 1 && /行き先: evil\.example/.test(rec.confirms[0]) && /メールの表示: www\.bank-example\.co\.jp/.test(rec.confirms[0]) && rec.opens.length === 0,
          `偽のリンクは、表示と行き先の両方を見せて確かめる。「いいえ」なら開かない (実際: ${rec.confirms[0]?.replace(/\n/g, ' / ').slice(0, 90)})`);
        await answer(true);
        await frameA.locator('#fake').click();
        rec = await c108();
        assert(rec.confirms.length === 1 && rec.opens.length === 1 && rec.opens[0] === 'https://evil.example/login', '「はい」と答えたときだけ開く');
        await answer(true);
        await frameA.locator('#js').click();
        rec = await c108();
        assert(rec.opens.length === 0 && /Web ページではない/.test(await page.textContent('#toast')), 'Web ページではないリンク(javascript: など)は開かない');
        await page.click('#preview-pane .load-remote-btn');
        for (let i = 0; i < 30 && trackHits === 0; i++) await page.waitForTimeout(100);
        assert(trackHits >= 1 && !(await page.$('#preview-pane .remote-blocked')), `「画像を読み込む」を押したときだけ、外部の画像を読み込む (読み込み: ${trackHits} 回)`);

        // ---- B: 危険な添付 ----
        await openBySubject('108 attachments');
        const attB = await page.evaluate(() =>
          [...document.querySelectorAll('#preview-pane .attachment-row')].map((r) => ({
            name: r.querySelector('a:not(.zip-all)')?.textContent || 'zip-all',
            mark: r.querySelector('.att-risk')?.className || '',
            tip: r.querySelector('.att-risk')?.title || '',
          }))
        );
        const rowOf = (n) => attB.find((x) => x.name === n) || {};
        const bannerB = await page.textContent('#preview-pane .mail-risk');
        assert(/risk-danger/.test(rowOf('請求書.pdf.exe').mark) && /文書に見せかけたプログラム/.test(rowOf('請求書.pdf.exe').tip) && !rowOf('議事録.pdf').mark && !rowOf('資料.zip').mark,
          `文書に見せかけたプログラムの添付に「危険」の印が付き、ふつうの PDF には付かない (実際: ${JSON.stringify(attB.map((x) => [x.name, x.mark]))})`);
        assert(/危険な可能性が高い/.test(bannerB) && /請求書\.pdf\.exe/.test(bannerB), '危険な添付のあるメールにも「危険」の帯が出る');
        await page.screenshot({ path: path.join(SHOT_DIR, '108-risk-attachments.png') });
        const clickAtt = async (name) => {
          await page.evaluate((n) => {
            const row = [...document.querySelectorAll('#preview-pane .attachment-row')].find((r) => r.querySelector('a:not(.zip-all)')?.textContent === n);
            (row.querySelector('.att-save') || row.querySelector('a')).click();
          }, name);
        };
        const statusOf = (name) => page.evaluate((n) => [...document.querySelectorAll('#preview-pane .attachment-row')].find((r) => r.querySelector('a:not(.zip-all)')?.textContent === n).querySelector('.att-status').textContent, name);
        await answer(false);
        await clickAtt('請求書.pdf.exe');
        await page.waitForTimeout(300);
        rec = await c108();
        assert(rec.confirms.length === 1 && /危険な可能性が高いファイル/.test(rec.confirms[0]) && /保存をやめました/.test(await statusOf('請求書.pdf.exe')), 'プログラムの添付は、保存の前に確かめる。「いいえ」なら保存しない');
        await answer(false);
        await clickAtt('資料.zip');
        await page.waitForFunction((n) => /保存をやめました/.test([...document.querySelectorAll('#preview-pane .attachment-row')].find((r) => r.querySelector('a:not(.zip-all)')?.textContent === n)?.querySelector('.att-status').textContent || ''), '資料.zip', { timeout: 15000 }).catch(() => {});
        rec = await c108();
        assert(rec.confirms.length === 1 && /プログラム\(invoice\.js\)/.test(rec.confirms[0]) && /保存をやめました/.test(await statusOf('資料.zip')), `ZIP の中にプログラムがあれば、受け取った後に確かめる (実際: ${rec.confirms[0]?.replace(/\n/g, ' / ').slice(0, 90)})`);
        await answer(false);
        await clickAtt('disguised.pdf');
        await page.waitForFunction((n) => /保存をやめました/.test([...document.querySelectorAll('#preview-pane .attachment-row')].find((r) => r.querySelector('a:not(.zip-all)')?.textContent === n)?.querySelector('.att-status').textContent || ''), 'disguised.pdf', { timeout: 15000 }).catch(() => {});
        rec = await c108();
        assert(rec.confirms.length === 1 && /中身が Windows のプログラム/.test(rec.confirms[0]), `名前は PDF でも中身がプログラムなら、受け取った後に確かめる (実際: ${rec.confirms[0]?.replace(/\n/g, ' / ').slice(0, 90)})`);
        await answer(false);
        await clickAtt('議事録.pdf');
        await page.waitForFunction((n) => /保存しました/.test([...document.querySelectorAll('#preview-pane .attachment-row')].find((r) => r.querySelector('a:not(.zip-all)')?.textContent === n)?.querySelector('.att-status').textContent || ''), '議事録.pdf', { timeout: 15000 }).catch(() => {});
        rec = await c108();
        assert(rec.confirms.length === 0 && /保存しました/.test(await statusOf('議事録.pdf')), 'ふつうの PDF は、何も聞かずに保存する');
        await answer(false);
        await page.click('#preview-pane .zip-all');
        await page.waitForTimeout(300);
        rec = await c108();
        assert(rec.confirms.length === 1 && /請求書\.pdf\.exe/.test(rec.confirms[0]), 'まとめて保存するときも、危険な添付があれば先に確かめる');

        // ---- C: 問題のないメール ----
        await openBySubject('108 clean');
        const cleanC = await page.evaluate(() => ({
          banner: document.querySelector('#preview-pane .mail-risk').textContent,
          shown: getComputedStyle(document.querySelector('#preview-pane .mail-risk')).display,
          iframe: Boolean(document.querySelector('#preview-pane .mail-body iframe')),
          blocked: Boolean(document.querySelector('#preview-pane .remote-blocked')),
        }));
        assert(cleanC.banner === '' && cleanC.shown === 'none' && cleanC.iframe && !cleanC.blocked, `問題のないメールには帯を出さず、これまでどおり HTML で表示する (実際: ${JSON.stringify(cleanC)})`);
        await answer(false);
        await page.frameLocator('#preview-pane .mail-body iframe').locator('#ok').click();
        rec = await c108();
        assert(rec.confirms.length === 0 && rec.opens[0] === 'https://shop.partner-example.co.jp/x', '同じ組織へのリンクは、何も聞かずに開く');

        // ---- E: 注意(黄色)だけのメールは、よく知っている相手なら「今後は出さない」にできる ----
        await openBySubject('108 newsletter');
        const warnE = await page.evaluate(() => ({ cls: document.querySelector('#preview-pane .mail-risk').className, btn: document.querySelector('#preview-pane .risk-trust-btn')?.textContent || '', textFirst: Boolean(document.querySelector('#preview-pane .show-html-btn')) }));
        assert(/risk-warn/.test(warnE.cls) && /news@shop-example\.com からのメールでは/.test(warnE.btn) && warnE.textFirst, `表示と行き先の違うリンクだけのメールは「注意」。相手を指定して出さないようにするボタンが付く (実際: ${warnE.cls} / ${warnE.btn})`);
        // 本物の確認の窓: 「開く」「開かない」と書いたボタンで選ぶ
        await page.evaluate(() => { window.askDialog = window.__c108.origAsk; });
        await answer(false);
        await page.click('#preview-pane .show-html-btn');
        const plainE = page.frameLocator('#preview-pane .mail-body iframe').locator('#plain');
        await plainE.click();
        await page.waitForSelector('#ask-dialog[open]');
        const askE = await page.evaluate(() => ({
          buttons: [...document.querySelectorAll('#ask-dialog .dialog-actions button')].map((b) => b.textContent),
          focus: document.activeElement?.id,
          text: document.querySelector('#ask-dialog').innerText,
          check: document.querySelector('#ask-check-row').checkVisibility(),
        }));
        assert(askE.buttons.join(',') === '開かない,開く' && askE.focus === 'ask-no', `リンクの確認は「開く」「開かない」のボタンで選ぶ。はじめは「開かない」が選ばれている (実際: ${askE.buttons} / ${askE.focus})`);
        assert(/行き先: click\.mailer-example\.net/.test(askE.text) && /表示は「www\.shop-example\.com」/.test(askE.text) && askE.check && /news@shop-example\.com/.test(askE.text), `行き先と、注意が出ている理由を見せる。この相手では今後出さないことも選べる (実際: ${askE.text.replace(/\n+/g, ' / ')})`);
        await page.screenshot({ path: path.join(SHOT_DIR, '108-ask-link.png') });
        await page.keyboard.press('Escape');
        await page.waitForSelector('#ask-dialog:not([open])', { state: 'attached' });
        await plainE.click();
        await page.click('#ask-no');
        await page.waitForTimeout(100);
        assert((await c108()).opens.length === 0, '「開かない」と Esc では開かない');
        await plainE.click();
        await page.click('#ask-yes');
        await page.waitForTimeout(100);
        rec = await c108();
        assert(rec.opens.join() === 'https://click.mailer-example.net/c/456' && (await page.$('#preview-pane .risk-trust-btn')), '「開く」を押すと開く(チェックを入れなければ、注意はそのまま)');
        await plainE.click();
        await page.check('#ask-check');
        await page.click('#ask-yes');
        await page.waitForTimeout(100);
        await plainE.click();
        await page.waitForTimeout(100);
        const trustedE = await page.evaluate(() => ({ open: document.querySelector('#ask-dialog').open, banner: document.querySelector('#preview-pane .mail-risk').textContent, trusted: (state.ui.riskTrusted || []).join(',') }));
        rec = await c108();
        assert(!trustedE.open && trustedE.banner === '' && trustedE.trusted === 'news@shop-example.com' && rec.opens.length === 3, `「今後は出さない」にチェックして開くと、帯が消え、次からは確かめずに開く (実際: ${JSON.stringify(trustedE)} / ${rec.opens.length} 回)`);
        // 元に戻して、帯のボタンからも試す
        await page.evaluate(() => { state.ui.riskTrusted = []; saveUi(); window.askDialog = window.__c108.fake; });
        await openBySubject('108 clean');
        await openBySubject('108 newsletter');
        await page.waitForSelector('#preview-pane .risk-trust-btn', { timeout: 5000 });
        await answer(true);
        await page.click('#preview-pane .risk-trust-btn');
        await page.waitForFunction(() => document.querySelector('#preview-pane .mail-risk')?.textContent === '', null, { timeout: 5000 }).catch(() => {});
        const afterE = await page.evaluate(() => ({ banner: document.querySelector('#preview-pane .mail-risk').textContent, iframe: Boolean(document.querySelector('#preview-pane .mail-body iframe')), saved: (JSON.parse(localStorage.getItem('mailapp-ui') || '{}').riskTrusted || []).join(',') || (state.ui.riskTrusted || []).join(',') }));
        assert(afterE.banner === '' && afterE.iframe && /news@shop-example\.com/.test(afterE.saved), `押すと帯が消え、ふだんどおり HTML で表示される。設定はこの PC に残る (実際: ${JSON.stringify(afterE)})`);
        await answer(false);
        await page.frameLocator('#preview-pane .mail-body iframe').locator('#trk').click();
        rec = await c108();
        assert(rec.confirms.length === 1 && /メールの表示: www\.shop-example\.com/.test(rec.confirms[0]) && rec.opens.length === 0, '出さないようにした相手でも、表示と行き先の違うリンクは、押したときに行き先を確かめる');
        // 危険(赤)は、出さないようにした相手でも出る
        await page.evaluate(() => { state.ui.riskTrusted = [...(state.ui.riskTrusted || []), 'x9@evil.example']; });
        await openBySubject('108 phishing');
        assert(/risk-danger/.test(await page.evaluate(() => document.querySelector('#preview-pane .mail-risk').className)) && !(await page.$('#preview-pane .risk-trust-btn')), '「危険」の帯は、出さないようにした相手でも出る(出さないボタンも付かない)');
        await page.evaluate(() => { state.ui.riskTrusted = []; saveUi(); });

        // ---- D: 自分たちのドメインを名乗るメール ----
        await openBySubject('108 own domain');
        const bannerD = await page.evaluate(() => ({ cls: document.querySelector('#preview-pane .mail-risk').className, text: document.querySelector('#preview-pane .mail-risk').textContent }));
        assert(/risk-danger/.test(bannerD.cls) && /自分たちと同じドメイン/.test(bannerD.text), `自分たちのドメインを名乗り、受信サーバーが確認できていないメールは「危険」 (実際: ${bannerD.text.slice(0, 60)})`);
      } finally {
        await page.evaluate(() => {
          if (!window.__c108) return;
          window.askDialog = window.__c108.origAsk;
          window.open = window.__c108.origOpen;
          state.ui.alwaysHtml = window.__c108.origAlways;
        }).catch(() => {});
        tracker.close();
      }
    }

    console.log('== 109. 宛先の多いメール: メールサーバーの人数の上限に合わせて分けて送り、送れなかった宛先は知らせる ==');
    {
      const acc109 = (await httpJson(APP_PORT, '/api/config')).accounts.find((a) => a.email === USER);
      const addrs = (n, p) => Array.from({ length: n }, (_, i) => `${p}${i + 1}@group-example.org`);
      const post109 = async (body) => {
        const r = await fetch(`http://127.0.0.1:${APP_PORT}/api/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account: acc109.id, text: '本文', ...body }) });
        return { status: r.status, body: await r.json() };
      };
      const midOf = (raw) => (raw.match(/^Message-ID:\s*(.*)$/im) || [])[1] || '';
      try {
        // (1) 25 人あて。サーバーは 1 回に 6 人までしか受け付けない(超えた分は「多すぎる」と断る)
        smtpCtl.limit = 6;
        let before = smtpReceived.length;
        const to25 = addrs(25, 'm');
        const r1 = await post109({ to: to25.join(', '), subject: '109 group', sendId: 'send-109-1' });
        let got = smtpReceived.slice(before);
        let all = got.flatMap((x) => x.to);
        assert(r1.status === 200 && r1.body.ok === true && r1.body.failed.length === 0 && r1.body.sent === 25 && r1.body.total === 25,
          `25 人あてのメールが、上限 6 人のサーバーでも全員に送れる (実際: ${JSON.stringify({ s: r1.status, sent: r1.body.sent, failed: r1.body.failed?.length, e: r1.body.error })})`);
        assert(to25.every((a) => all.includes(a)) && all.length === 25 && new Set(all).size === 25, `全員に 1 通ずつ届く(重ねて届かない) (届いた: ${all.length} / 回数: ${got.length} [${got.map((x) => x.to.length).join(',')}])`);
        assert(got.length >= 5 && got.every((x) => x.to.length <= 6) && new Set(got.map((x) => midOf(x.raw))).size === 1 && midOf(got[0].raw) !== '',
          '同じ 1 通(同じ Message-ID)を、宛先を分けて渡している');
        assert(got.every((x) => /^To: /im.test(x.raw) && to25.every((a) => x.raw.replace(/\r\n[ \t]+/g, ' ').includes(a))), 'どの回のメールにも、宛先の全員が To に書かれている(受け取った人には、全員あての 1 通に見える)');
        // 次からは、覚えた人数で最初から分ける(断られてからやり直さない)
        before = smtpReceived.length;
        const r1b = await post109({ to: addrs(13, 'n').join(', '), subject: '109 group 2', sendId: 'send-109-1b' });
        got = smtpReceived.slice(before);
        assert(r1b.body.failed.length === 0 && got.map((x) => x.to.length).join(',') === '6,6,1', `サーバーが受け付けた人数を覚え、次からはその人数で分ける (実際: [${got.map((x) => x.to.length).join(',')}])`);
        // 控え(送信済み)は 1 通だけ
        const sentBox = await httpJson(APP_PORT, `/api/messages?account=${acc109.id}&mailbox=Sent`);
        assert(sentBox.messages.filter((m) => m.subject === '109 group').length === 1, '送信済みの控えは 1 通だけ');

        // (2) To・CC・BCC をまたいで分ける。BCC の人のアドレスは、だれのメールにも書かれない
        before = smtpReceived.length;
        const bcc = addrs(8, 'hidden');
        const r2 = await post109({ to: addrs(4, 't').join(', '), cc: addrs(3, 'c').join(', '), bcc: bcc.join(', '), subject: '109 bcc', sendId: 'send-109-2' });
        got = smtpReceived.slice(before);
        all = got.flatMap((x) => x.to);
        assert(r2.body.failed.length === 0 && all.length === 15 && bcc.every((a) => all.includes(a)) && got.every((x) => !/hidden\d+@/.test(x.raw) && !/^Bcc:/im.test(x.raw)),
          `BCC の人にも届き、そのアドレスはメールのどこにも書かれない (届いた: ${all.length})`);
        // BCC だけでも送れる(受け取った人どうしにアドレスが見えない送り方)
        before = smtpReceived.length;
        const r2b = await post109({ bcc: addrs(7, 'only').join(', '), subject: '109 bcc only', sendId: 'send-109-2b' });
        got = smtpReceived.slice(before);
        assert(r2b.status === 200 && r2b.body.sent === 7 && got.flatMap((x) => x.to).length === 7 && got.every((x) => !/only\d+@/.test(x.raw)), `宛先が BCC だけでも送れる (実際: ${JSON.stringify(r2b.body).slice(0, 80)})`);
        const r2c = await post109({ subject: '109 none', sendId: 'send-109-2c' });
        assert(r2c.status === 400, '宛先が 1 つも無ければ送らない');

        // (3) 存在しないアドレスが混じっている: ほかの人には送り、送れなかった人を理由つきで返す
        smtpCtl.limit = 0;
        smtpCtl.bad = new Set(['gone1@group-example.org', 'gone2@group-example.org']);
        before = smtpReceived.length;
        const r3 = await post109({ to: ['ok1@group-example.org', 'gone1@group-example.org', 'ok2@group-example.org'].join(', '), cc: 'gone2@group-example.org', subject: '109 partial', sendId: 'send-109-3' });
        all = smtpReceived.slice(before).flatMap((x) => x.to);
        assert(r3.status === 200 && r3.body.sent === 2 && r3.body.total === 4 && r3.body.failed.map((f) => f.address).sort().join(',') === 'gone1@group-example.org,gone2@group-example.org' && /存在しない/.test(r3.body.failed[0].reason),
          `存在しないアドレスが混じっていても、ほかの人には送り、送れなかった人を理由つきで返す (実際: ${JSON.stringify(r3.body).slice(0, 160)})`);
        assert(all.sort().join(',') === 'ok1@group-example.org,ok2@group-example.org', '送れる人にだけ届いている');
        // 全員に送れないときは失敗として返す(送信済みにも残さない)
        const r4 = await post109({ to: 'gone1@group-example.org', subject: '109 all bad', sendId: 'send-109-4' });
        const sentBox4 = await httpJson(APP_PORT, `/api/messages?account=${acc109.id}&mailbox=Sent`);
        assert(r4.status >= 400 && /どの宛先にも送れませんでした/.test(r4.body.error || '') && /gone1@group-example\.org/.test(r4.body.error) && !sentBox4.messages.some((m) => m.subject === '109 all bad'),
          `1 人にも送れなければ失敗として知らせ、送信済みにも残さない (実際: ${r4.status} ${String(r4.body.error).slice(0, 60)})`);

        // (4) 画面: 一部に送れなかったら、作成画面は閉じず、宛先を「送れなかった人だけ」にして知らせる
        const cw109 = await composeWin(() => page.click('#compose-btn'));
        await cw109.evaluate(() => {
          toSuggest.setValue('ok3@group-example.org, gone1@group-example.org');
          ccSuggest.setValue('ok4@group-example.org');
          bccSuggest.setValue('gone2@group-example.org');
          document.querySelector('#compose-bcc-self').checked = false; // (自分への控えは、人数に入れない)
        });
        await cw109.fill('#compose-subject', '109 screen');
        await cw109.fill('#compose-text', '画面から送る');
        before = smtpReceived.length;
        await cw109.click('#compose-form button.primary');
        await cw109.waitForFunction(() => /には送れていません/.test(document.querySelector('#compose-error').textContent), null, { timeout: 15000 }).catch(() => {});
        const scr = await cw109.evaluate(() => ({
          open: document.querySelector('#compose-dialog').open,
          err: document.querySelector('#compose-error').textContent,
          to: toSuggest.getValue(),
          cc: ccSuggest.getValue(),
          bcc: bccSuggest.getValue(),
          btn: document.querySelector('#compose-form button.primary').disabled,
        }));
        assert(scr.open && /4 人中 2 人には送りました/.test(scr.err) && /gone1@group-example\.org/.test(scr.err) && /gone2@group-example\.org/.test(scr.err) && /存在しない/.test(scr.err),
          `一部に送れなかったら、作成画面を閉じずに、だれに送れなかったかと理由を出す (実際: ${scr.err.replace(/\n/g, ' / ').slice(0, 110)})`);
        assert(/gone1@/.test(scr.to) && !/ok3@/.test(scr.to) && scr.cc === '' && /gone2@/.test(scr.bcc) && scr.btn === false,
          `宛先は、送れなかった人だけに置き換わる(To・CC・BCC の区別はそのまま) (実際: ${JSON.stringify({ to: scr.to, cc: scr.cc, bcc: scr.bcc })})`);
        // アドレスを直して送り直すと、その人たちにだけ届く(すでに送れた人には重ねて届かない)
        smtpCtl.bad = new Set();
        before = smtpReceived.length;
        await closeWin(cw109, () => cw109.click('#compose-form button.primary'));
        all = smtpReceived.slice(before).flatMap((x) => x.to).filter((a) => a !== USER);
        assert(all.sort().join(',') === 'gone1@group-example.org,gone2@group-example.org', `送り直すと、送れなかった人にだけ届く (実際: ${all.join(',')})`);
      } finally {
        smtpCtl.limit = 0;
        smtpCtl.bad = new Set();
      }
    }

    console.log('== 110. 下書きフォルダの下書き: HTML だけでも本文が入り、編集して保存すると下書きそのものが書き換わる ==');
    {
      const acc110 = (await httpJson(APP_PORT, '/api/config')).accounts.find((a) => a.email === USER);
      const post110 = async (url, body) => (await fetch(`http://127.0.0.1:${APP_PORT}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
      // 下書きフォルダの中身を、別の PC から見た形で読む
      const draftsOnServer = () =>
        imapCheck(async (client) => {
          const out = { drafts: [], trash: [] };
          for (const [box, key] of [['Drafts', 'drafts'], ['Trash', 'trash']]) {
            const lock = await client.getMailboxLock(box);
            try {
              if (!client.mailbox.exists) continue;
              for await (const m of client.fetch('1:*', { uid: true, flags: true, source: true })) {
                const parsed = await simpleParser(m.source);
                out[key].push({ uid: m.uid, flags: [...m.flags], subject: parsed.subject || '', text: parsed.text || '', bcc: parsed.bcc?.text || '', inReplyTo: parsed.inReplyTo || '', att: (parsed.attachments || []).map((a) => a.filename) });
              }
            } finally {
              lock.release();
            }
          }
          return out;
        });
      const openDrafts110 = async (subject) => {
        await page.evaluate(async (id) => {
          await selectAccount(id); // フォルダ構成と一覧をサーバーから取り直す
        }, acc110.id);
        await page.waitForSelector('#folder-pane .folder[title="Drafts"]', { timeout: 10000 });
        await page.click('#folder-pane .folder[title="Drafts"]');
        await page.waitForSelector(`#list-items tr:has-text("${subject}")`, { timeout: 10000 });
        await page.click(`#list-items tr:has-text("${subject}")`);
        await page.waitForSelector('#edit-draft-btn', { timeout: 10000 });
      };
      const draftHead = (subject, extra = []) => [`From: ${USER}`, 'To: draft110@example.co.jp', `Subject: ${subject}`, `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0', ...extra];
      await imapCheck(async (client) => {
        // (1) HTML だけで書かれた、返信の下書き(BCC・添付つき)。Outlook や一部のスマホのメールアプリが作る形
        await client.append(
          'Drafts',
          [
            ...draftHead('Draft110 reply', ['Bcc: hidden110@example.co.jp', 'In-Reply-To: <orig110@example.co.jp>', 'References: <orig110@example.co.jp>']),
            'Content-Type: multipart/mixed; boundary="b110"',
            '',
            '--b110',
            'Content-Type: text/html; charset=utf-8',
            '',
            '<html><head><style>p{color:red}</style></head><body><div>Hello HTML draft</div><div><br></div><div>second paragraph</div></body></html>',
            '--b110',
            'Content-Type: text/plain; name="memo110.txt"',
            'Content-Disposition: attachment; filename="memo110.txt"',
            'Content-Transfer-Encoding: base64',
            '',
            Buffer.from('memo 110').toString('base64'),
            '--b110--',
          ].join('\r\n'),
          ['\\Draft']
        );
        // (2) HTML だけの受信メール
        await client.append(
          'INBOX',
          ['From: htmlonly110@example.co.jp', `To: ${USER}`, 'Subject: HtmlOnly110', `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8', '', '<p>First para</p><ul><li>item A</li><li>item B</li></ul><script>bad()</script>'].join('\r\n')
        );
      });

      // HTML だけのメールに返信すると、引用に本文が入る(以前は空だった)
      await page.evaluate(async (id) => {
        await selectAccount(id);
      }, acc110.id);
      await page.waitForSelector('#list-items tr:has-text("HtmlOnly110")', { timeout: 10000 });
      await page.click('#list-items tr:has-text("HtmlOnly110")');
      await page.waitForSelector('#reply-btn', { timeout: 10000 });
      const rw110 = await composeWin(() => page.click('#reply-btn'));
      const quoted110 = await rw110.inputValue('#compose-text');
      assert(/First para/.test(quoted110) && /・item A\n・item B/.test(quoted110) && !/bad\(\)|<p>/.test(quoted110), `HTML だけのメールに返信すると、引用に本文が文字で入る (実際: ${JSON.stringify(quoted110.slice(-80))})`);
      await rw110.close();

      // HTML だけの下書きを開くと、本文・BCC が作成画面に入る
      await openDrafts110('Draft110 reply');
      const cw110 = await composeWin(() => page.click('#edit-draft-btn'));
      const opened110 = { text: await cw110.inputValue('#compose-text'), bcc: await cw110.evaluate(() => composeFieldValue('#compose-bcc')) };
      assert(/^Hello HTML draft\n\nsecond paragraph$/.test(opened110.text.trim()) && /hidden110@example\.co\.jp/.test(opened110.bcc), `HTML だけの下書きを開くと、本文と BCC が作成画面に入る (実際: ${JSON.stringify(opened110)})`);

      // 編集して「下書き保存」→ 下書きフォルダの下書きそのものが書き換わる(このアプリの中だけに残らない)
      await cw110.fill('#compose-text', 'EDITED 110 body\nline two');
      await closeWin(cw110, () => cw110.click('#compose-save-draft'));
      let srv110 = await draftsOnServer();
      for (let i = 0; i < 20 && !srv110.drafts.some((d) => /EDITED 110/.test(d.text)); i++) {
        await new Promise((r) => setTimeout(r, 300));
        srv110 = await draftsOnServer();
      }
      const mine110 = srv110.drafts.filter((d) => d.subject === 'Draft110 reply');
      assert(mine110.length === 1 && /EDITED 110 body\nline two/.test(mine110[0].text) && mine110[0].flags.includes('\\Draft'), `下書きフォルダの下書きが、編集した本文に書き換わる(1 通のまま) (実際: ${JSON.stringify(mine110.map((d) => d.text))})`);
      assert(
        JSON.stringify(mine110[0]?.att) === '["memo110.txt"]' && /hidden110@example\.co\.jp/.test(mine110[0]?.bcc || '') && mine110[0]?.inReplyTo === '<orig110@example.co.jp>',
        `書き換えても、元の添付・BCC・「どのメールへの返信か」は引き継がれる (実際: ${JSON.stringify({ att: mine110[0]?.att, bcc: mine110[0]?.bcc, irt: mine110[0]?.inReplyTo })})`
      );
      assert(!srv110.drafts.some((d) => /Hello HTML draft/.test(d.text)), `古い版は下書きフォルダから片付けられる (ゴミ箱: ${JSON.stringify(srv110.trash.map((d) => d.subject).slice(-4))})`);
      const local110 = (await httpJson(APP_PORT, '/api/drafts')).filter((d) => d.subject === 'Draft110 reply');
      assert(local110.length === 0, `このアプリの中の下書きに、同じ下書きの写しを残さない (実際: ${local110.length} 件)`);

      // メインの画面: 下書きフォルダの一覧と表示が新しい本文になり、もう一度開いても編集後の本文
      await page.waitForFunction(() => !document.querySelector('#edit-draft-btn'), null, { timeout: 10000 }).catch(() => {});
      assert(!(await page.$('#edit-draft-btn')), '書き換えのあと、古い下書きを表示したままにしない(古いほうを開き直せない)');
      await openDrafts110('Draft110 reply');
      const shown110 = await page.textContent('#preview-pane .mail-body');
      const cw110b = await composeWin(() => page.click('#edit-draft-btn'));
      const reopened110 = await cw110b.inputValue('#compose-text');
      assert(/EDITED 110 body/.test(shown110) && /^EDITED 110 body\nline two/.test(reopened110), `下書きフォルダで見ても、もう一度開いても、編集後の本文になっている (実際: ${JSON.stringify(reopened110.slice(0, 40))})`);
      // 「閉じる」で閉じたときも書き換わる
      await cw110b.fill('#compose-text', 'EDITED 110 twice');
      await closeWin(cw110b, () => cw110b.click('#compose-dialog .cancel'));
      for (let i = 0; i < 20; i++) {
        srv110 = await draftsOnServer();
        if (srv110.drafts.some((d) => /EDITED 110 twice/.test(d.text))) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      assert(srv110.drafts.filter((d) => d.subject === 'Draft110 reply').length === 1 && srv110.drafts.some((d) => /EDITED 110 twice/.test(d.text)), '「閉じる」で閉じたときも、下書きフォルダの下書きが書き換わる');
      // 開いて送ると、編集後の本文・元の添付・BCC で送られ、下書きは消える
      await new Promise((r) => setTimeout(r, 600));
      await openDrafts110('Draft110 reply');
      const cw110c = await composeWin(() => page.click('#edit-draft-btn'));
      await cw110c.evaluate(() => {
        document.querySelector('#compose-bcc-self').checked = false;
      });
      const before110 = smtpReceived.length;
      await closeWin(cw110c, () => cw110c.click('#compose-form button.primary'));
      for (let i = 0; i < 40 && smtpReceived.length === before110; i++) await new Promise((r) => setTimeout(r, 250));
      const sent110 = smtpReceived.length > before110 ? await simpleParser(smtpReceived[smtpReceived.length - 1].raw) : null;
      const rcpt110 = smtpReceived.slice(before110).flatMap((x) => x.to);
      assert(
        sent110 && /EDITED 110 twice/.test(sent110.text) && JSON.stringify((sent110.attachments || []).map((a) => a.filename)) === '["memo110.txt"]' && rcpt110.includes('hidden110@example.co.jp') && rcpt110.includes('draft110@example.co.jp'),
        `下書きから送ると、編集後の本文・元の添付・BCC の宛先で送られる (実際: ${JSON.stringify({ text: sent110?.text?.slice(0, 30), rcpt: rcpt110 })})`
      );
      for (let i = 0; i < 20; i++) {
        srv110 = await draftsOnServer();
        if (!srv110.drafts.some((d) => d.subject === 'Draft110 reply')) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      assert(!srv110.drafts.some((d) => d.subject === 'Draft110 reply'), '送ったあと、下書きフォルダに下書きが残らない');

      // 書き換えられないとき(元の下書きがもう無い など): 内容を失わず、このアプリの中の下書きに残す
      const fb110 = await post110('/api/server-draft', { account: acc110.id, mailbox: 'Drafts', uid: 987654, to: 'x110@example.org', subject: 'Fallback110', text: 'kept text 110' });
      const fbList110 = (await httpJson(APP_PORT, '/api/drafts')).filter((d) => d.subject === 'Fallback110');
      assert(fb110.ok === false && fb110.savedLocal === true && fbList110.length === 1 && fbList110[0].text === 'kept text 110' && fbList110[0].serverDraft?.uid === 987654, `下書きフォルダを書き換えられないときは、このアプリの中の下書きに残す(内容を失わない) (実際: ${JSON.stringify(fb110).slice(0, 120)})`);
      // その続きを開くと、元の下書きがもう無いことを知らせ、つながりを外す(送信が失敗しないように)
      await page.evaluate(() => refreshBadges());
      await page.evaluate(() => openDraftsDialog());
      await page.waitForSelector('#drafts-dialog[open]', { timeout: 5000 });
      const cw110d = await composeWin(() => page.click('#drafts-items tr:has-text("Fallback110") .draft-open'));
      await cw110d.waitForFunction(() => state.serverDraft === null, null, { timeout: 10000 }).catch(() => {});
      const dead110 = await cw110d.evaluate(() => ({ link: state.serverDraft, fwd: state.forwardFrom, text: document.querySelector('#compose-text').value, toast: document.querySelector('#toast')?.textContent || '' }));
      assert(dead110.link === null && dead110.fwd === null && dead110.text === 'kept text 110' && /メールサーバーにもうありません/.test(dead110.toast), `元の下書きがもう無い続きを開くと、そのことを知らせて、ふつうのメールとして送れるようにする (実際: ${JSON.stringify(dead110).slice(0, 160)})`);
      await cw110d.evaluate(() => {
        document.querySelector('#compose-bcc-self').checked = false;
      });
      const before110d = smtpReceived.length;
      await closeWin(cw110d, () => cw110d.click('#compose-form button.primary'));
      for (let i = 0; i < 40 && smtpReceived.length === before110d; i++) await new Promise((r) => setTimeout(r, 250));
      assert(smtpReceived.length === before110d + 1 && /kept text 110/.test(smtpReceived[smtpReceived.length - 1].raw), '元の下書きが無くなっていても、残した内容は送れる');

      // 編集の続きがこのアプリの中に残っている下書き(書き換えの前に窓が不意に閉じた など)は、下書きフォルダから開いても続きが開く
      await imapCheck((client) => client.append('Drafts', [...draftHead('Draft110 resume'), 'Content-Type: text/plain; charset=utf-8', '', 'OLD server body 110'].join('\r\n'), ['\\Draft']));
      const resumeUid110 = (await draftsOnServer()).drafts.find((d) => d.subject === 'Draft110 resume')?.uid;
      await post110('/api/drafts', { account: acc110.id, to: 'draft110@example.co.jp', subject: 'Draft110 resume', text: 'LOCAL continuation 110', serverDraft: { account: acc110.id, mailbox: 'Drafts', uid: resumeUid110 } });
      await page.evaluate(() => refreshBadges());
      await openDrafts110('Draft110 resume');
      const cw110e = await composeWin(() => page.click('#edit-draft-btn'));
      const resumed110 = await cw110e.inputValue('#compose-text');
      assert(resumed110 === 'LOCAL continuation 110', `編集の続きが残っている下書きは、下書きフォルダから開いても古い本文ではなく続きが開く (実際: ${JSON.stringify(resumed110.slice(0, 40))})`);
      await cw110e.evaluate(() => {
        document.querySelector('#compose-bcc-self').checked = false;
      });
      const before110e = smtpReceived.length;
      await closeWin(cw110e, () => cw110e.click('#compose-form button.primary'));
      for (let i = 0; i < 40 && smtpReceived.length === before110e; i++) await new Promise((r) => setTimeout(r, 250));
      let left110 = { server: true, local: true };
      for (let i = 0; i < 20; i++) {
        left110 = {
          server: (await draftsOnServer()).drafts.some((d) => d.subject === 'Draft110 resume'),
          local: (await httpJson(APP_PORT, '/api/drafts')).some((d) => d.subject === 'Draft110 resume'),
        };
        if (!left110.server && !left110.local) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      assert(/LOCAL continuation 110/.test(smtpReceived[smtpReceived.length - 1]?.raw || '') && !left110.server && !left110.local, `続きを送ると、下書きフォルダの下書きも、アプリの中の続きも片付く (実際: ${JSON.stringify(left110)})`);
    }

    console.log('== 111. 返信のつながり・転送の下書き・送信の失敗・ほかのサイトからの操作・途中で切れたファイル ==');
    {
      const cfg111 = (await httpJson(APP_PORT, '/api/config')).accounts;
      const acc111 = cfg111.find((a) => a.email === USER);
      const post111 = async (url, body) => {
        const r = await fetch(`http://127.0.0.1:${APP_PORT}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
      };
      const lastSent = async (before) => {
        for (let i = 0; i < 40 && smtpReceived.length === before; i++) await new Promise((r) => setTimeout(r, 250));
        return smtpReceived.length > before ? simpleParser(smtpReceived[smtpReceived.length - 1].raw) : null;
      };
      const refsOf = (m) => [].concat(m?.references || []).join(' ');
      const noSelfCopy = (w) => w.evaluate(() => { document.querySelector('#compose-bcc-self').checked = false; });

      // (1) 返信は、元のメールと同じ会話としてつながる
      await imapCheck((client) =>
        client.append('INBOX', [
          'From: thread111@example.co.jp', `To: ${USER}`, 'Subject: Thread111', `Date: ${new Date().toUTCString()}`,
          'Message-ID: <second111@example.co.jp>', 'In-Reply-To: <first111@example.co.jp>', 'References: <first111@example.co.jp>',
          'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b111"', '',
          '--b111', 'Content-Type: text/plain; charset=utf-8', '', 'thread body',
          '--b111', 'Content-Type: text/plain; name="fwd111.txt"', 'Content-Disposition: attachment; filename="fwd111.txt"', 'Content-Transfer-Encoding: base64', '', Buffer.from('fwd 111').toString('base64'), '--b111--',
        ].join('\r\n'))
      );
      const open111 = async () => {
        await page.evaluate(async (id) => { await selectAccount(id); }, acc111.id);
        await page.waitForSelector('#list-items tr:has-text("Thread111")', { timeout: 10000 });
        await page.click('#list-items tr:has-text("Thread111")');
        await page.waitForFunction(() => /thread body/.test(document.querySelector('#preview-pane .mail-body')?.textContent || ''), null, { timeout: 10000 });
      };
      await open111();
      const cw111 = await composeWin(() => page.click('#reply-btn'));
      await noSelfCopy(cw111);
      let before = smtpReceived.length;
      await closeWin(cw111, () => cw111.click('#compose-form button.primary'));
      let m111 = await lastSent(before);
      assert(m111?.inReplyTo === '<second111@example.co.jp>' && refsOf(m111) === '<first111@example.co.jp> <second111@example.co.jp>',
        `返信に「どのメールへの返信か」が付き、相手側で同じ会話にまとまる (実際: ${JSON.stringify({ irt: m111?.inReplyTo, refs: refsOf(m111) })})`);

      // 書きかけを下書きに残して、開き直して送っても、つながりは残る
      const cw111b = await composeWin(() => page.click('#reply-btn'));
      await cw111b.fill('#compose-subject', 'Re: Thread111 draft');
      await cw111b.setInputFiles('#compose-files', { name: 'picked111.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
      await closeWin(cw111b, () => cw111b.click('#compose-save-draft'));
      const openLocal111 = async (subject) => {
        await page.evaluate(() => refreshBadges());
        await page.evaluate(() => openDraftsDialog());
        await page.waitForSelector('#drafts-dialog[open]', { timeout: 5000 });
        return composeWin(() => page.click(`#drafts-items tr:has-text("${subject}") .draft-open`));
      };
      const cw111c = await openLocal111('Re: Thread111 draft');
      const toast111 = await cw111c.evaluate(() => document.querySelector('#toast')?.textContent || '');
      assert(/picked111\.txt/.test(toast111) && /付け直して/.test(toast111), `ファイルを付けていた下書きを開くと、付け直すように知らせる (実際: ${toast111.slice(0, 60)})`);
      await noSelfCopy(cw111c);
      before = smtpReceived.length;
      await closeWin(cw111c, () => cw111c.click('#compose-form button.primary'));
      m111 = await lastSent(before);
      assert(m111?.inReplyTo === '<second111@example.co.jp>', `返信の書きかけを下書きから送っても、つながりが残る (実際: ${m111?.inReplyTo})`);

      // 前の版の控えのように番号が分からないときは、メールサーバーに聞いて付ける
      const uid111 = (await httpJson(APP_PORT, `/api/messages?account=${acc111.id}&mailbox=INBOX&refresh=1`)).messages.find((m) => m.subject === 'Thread111').uid;
      before = smtpReceived.length;
      await post111('/api/send', { account: acc111.id, to: 'a111@example.org', subject: '111 lookup', text: 'x', sendId: '111-lookup', replyOf: { account: acc111.id, mailbox: 'INBOX', uid: uid111 } });
      m111 = await lastSent(before);
      assert(m111?.inReplyTo === '<second111@example.co.jp>' && refsOf(m111).startsWith('<first111@'), `番号が控えに無いときは、メールサーバーに聞いて付ける (実際: ${m111?.inReplyTo})`);

      // (2) 転送の書きかけを下書きに残しても、元の添付が抜けない
      await open111();
      const cw111d = await composeWin(() => page.click('#forward-btn'));
      await cw111d.evaluate(() => toSuggest.setValue('fwd111@example.org'));
      await closeWin(cw111d, () => cw111d.click('#compose-save-draft'));
      const cw111e = await openLocal111('Fwd: Thread111');
      await noSelfCopy(cw111e);
      before = smtpReceived.length;
      await closeWin(cw111e, () => cw111e.click('#compose-form button.primary'));
      m111 = await lastSent(before);
      assert(JSON.stringify((m111?.attachments || []).map((a) => a.filename)) === '["fwd111.txt"]' && !m111?.inReplyTo, `転送の書きかけを下書きから送っても、元の添付が付く (実際: ${JSON.stringify((m111?.attachments || []).map((a) => a.filename))})`);

      // (3) 下書きフォルダの下書き: 差出人を変えて保存すると、その差出人で残る。保存が重なっても、後の内容が残る
      const other111 = cfg111.find((a) => a.id !== acc111.id && a.email && a.email !== USER);
      const drafts111 = () => imapCheck(async (client) => {
        const out = [];
        const lock = await client.getMailboxLock('Drafts');
        try {
          if (client.mailbox.exists) for await (const m of client.fetch('1:*', { uid: true, source: true })) {
            const p = await simpleParser(m.source);
            if (/111 server draft/.test(p.subject || '')) out.push({ uid: m.uid, from: p.from?.value?.[0]?.address || '', text: (p.text || '').trim() });
          }
        } finally { lock.release(); }
        return out;
      });
      await imapCheck((client) => client.append('Drafts', [`From: ${USER}`, 'To: d111@example.co.jp', 'Subject: 111 server draft', 'MIME-Version: 1.0', 'Content-Type: text/plain', '', 'v0'].join('\r\n'), ['\\Draft']));
      const base111 = { account: acc111.id, mailbox: 'Drafts', uid: (await drafts111())[0].uid, to: 'd111@example.co.jp', subject: '111 server draft' };
      const both111 = await Promise.all([post111('/api/server-draft', { ...base111, text: 'v1' }), post111('/api/server-draft', { ...base111, text: 'v2 newer', fromAccount: other111?.id })]);
      const left111 = await drafts111();
      assert(both111.every((r) => r.body.ok) && left111.length === 1 && left111[0].text === 'v2 newer', `下書きの保存が重なっても、後の内容が 1 通だけ残る (実際: ${JSON.stringify(left111)})`);
      assert(other111 && left111[0]?.from === other111.email, `差出人を変えて保存した下書きは、その差出人で残る (実際: ${left111[0]?.from})`);

      // (4) 人数と関係のない理由で断られたら、何度もやり直さない
      smtpCtl.reject = { code: 554, text: '5.7.1 Message rejected as spam' };
      smtpCtl.data = 0;
      const spam111 = await post111('/api/send', { account: acc111.id, to: Array.from({ length: 12 }, (_, i) => `s${i}@example.org`).join(', '), subject: '111 spam', text: 'x', sendId: '111-spam' });
      const tried111 = smtpCtl.data;
      smtpCtl.reject = null;
      assert(spam111.status >= 400 && /spam/.test(spam111.body.error || '') && tried111 === 1, `迷惑メールと判定されたら 1 回でやめ、理由を知らせる (試した回数: ${tried111} / ${String(spam111.body.error).slice(0, 60)})`);

      // (5) よその Web サイトからは触れない
      const raw111 = (pathname, headers, method = 'GET') => new Promise((resolve, reject) => {
        const rq = require('http').request({ host: '127.0.0.1', port: APP_PORT, path: pathname, method, headers }, (rs) => { rs.resume(); resolve(rs.statusCode); });
        rq.on('error', reject);
        rq.end();
      });
      const own111 = `localhost:${APP_PORT}`;
      const codes111 = [
        await raw111('/api/config', { Host: 'evil.example.com' }),
        await raw111('/', { Host: `evil.example.com:${APP_PORT}` }),
        await raw111('/api/config', { Host: own111, Origin: 'https://evil.example.com' }),
        await raw111('/api/config', { Host: own111, Origin: 'null' }),
        await raw111('/api/config', { Host: own111, 'Sec-Fetch-Site': 'cross-site' }),
        await raw111('/api/config', { Host: own111, Origin: `http://${own111}`, 'Sec-Fetch-Site': 'same-origin' }),
        await raw111('/api/config', { Host: `ando-pc:${APP_PORT}` }),
        await raw111('/api/config', { Host: `192.168.1.5:${APP_PORT}` }),
      ];
      assert(codes111.join(',') === '403,403,403,403,403,200,200,200', `ほかの Web サイトからの読み取り・操作は断り、このアプリの画面・PC の名前・IP アドレスは通す (実際: ${codes111.join(',')})`);

      // (6) 途中で切れたファイル・読めないファイルを「何も無い」と取り違えて消さない
      const sf = require('../lib/safe-file');
      const dir111 = fs.mkdtempSync(path.join(tmp, 'safe-'));
      const f111 = path.join(dir111, 'contacts.json');
      sf.writeFileSafe(f111, '[{"a":1}]');
      fs.writeFileSync(f111, '[{"a":1},{"b'); // 書いている途中で切れた形
      const known111 = sf.readJsonSafe(f111, []);
      const f111b = path.join(dir111, 'drafts.json');
      fs.writeFileSync(f111b, '[{"text":"half');
      const fresh111 = sf.readJsonSafe(f111b, []);
      const kept111 = fs.readdirSync(dir111).filter((n) => n.startsWith('drafts.json.broken-'));
      let refused111 = false;
      fs.mkdirSync(path.join(dir111, 'dir.json')); // 読めないもの(壊れているのではない)
      try { sf.readJsonSafe(path.join(dir111, 'dir.json'), []); } catch { refused111 = true; }
      assert(JSON.stringify(known111) === '[{"a":1}]' && Array.isArray(fresh111) && kept111.length === 1 && refused111 && !fs.readdirSync(dir111).some((n) => /\.tmp-/.test(n)),
        `途中で切れたファイルは最後に読めた中身を使い、壊れたものは別の名前で残す (実際: ${JSON.stringify({ known111, kept: kept111.length, refused111 })})`);
    }

    console.log('== 112. 迷惑メールの設定(手で移す・自動で移す・戻す・POP3・ほかのPCとの共有・移せないとき) ==');
    {
      const accs112 = (await httpJson(APP_PORT, '/api/config')).accounts;
      const acc112 = accs112.find((a) => a.email === USER);
      const pop112 = accs112.find((a) => a.email === POP_USER);
      const post112 = async (url, body, port = APP_PORT) => {
        const r = await fetch(`http://127.0.0.1:${port}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
      };
      let n112 = 0;
      const deliver = (from, subject) => {
        n112++;
        return imapCheck((client) =>
          client.append('INBOX', [`From: ${from}`, `To: ${USER}`, `Subject: ${/^[\x20-\x7e]*$/.test(subject) ? subject : `=?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`}`,
            `Date: ${new Date(Date.now() + n112 * 1000).toUTCString()}`, `Message-ID: <m112-${n112}@test>`, '', 'body112'].join('\r\n'))
        );
      };
      // メールサーバーの実際の中身(アプリの控えを通さない)
      const onServer = (box) =>
        imapCheck(async (client) => {
          if (!(await client.list()).some((b) => b.path === box)) return null;
          const lock = await client.getMailboxLock(box);
          try {
            const out = [];
            if (client.mailbox.exists) for await (const m of client.fetch('1:*', { envelope: true })) out.push(m.envelope.subject);
            return out;
          } finally {
            lock.release();
          }
        });
      const inbox = (accId = acc112.id, extra = '') => httpJson(APP_PORT, `/api/messages?account=${accId}&mailbox=INBOX${extra}`);
      const subjects = (r) => (r.messages || []).map((m) => m.subject);
      const unread112 = async () => (await httpJson(APP_PORT, '/api/unread-counts'))[acc112.id];

      // (1) メールを開いて「迷惑メール」→ サーバーに迷惑メールフォルダが無ければ作って移す。同じ差出人のほかのメールも移る
      await deliver('"Promo 112" <ad112@promo.example.net>', 'Ad112 first');
      await deliver('"Promo 112" <ad112@promo.example.net>', 'Ad112 second');
      await deliver('normal112@example.net', 'Normal112');
      const noJunkYet = (await onServer('Junk')) === null;
      await page.evaluate(async (id) => { await selectAccount(id); }, acc112.id);
      await page.waitForSelector('#list-items tr:has-text("Ad112 first")', { timeout: 10000 });
      await page.click('#list-items tr:has-text("Ad112 first")');
      await page.waitForSelector('#preview-pane #junk-btn', { timeout: 10000 });
      await page.click('#junk-btn');
      await page.waitForSelector('#junk-dialog[open]', { timeout: 5000 });
      const dlg112 = await page.evaluate(() => ({
        checked: document.querySelector('#junk-choices input:checked').value,
        shown: [...document.querySelectorAll('#junk-choices label')].filter((l) => l.offsetParent).map((l) => l.textContent.trim()),
      }));
      await page.screenshot({ path: path.join(SHOT_DIR, '112-junk-dialog.png') });
      await page.click('#junk-confirm');
      await page.waitForFunction(() => !/Ad112/.test(document.querySelector('#list-items').textContent) && /Normal112/.test(document.querySelector('#list-items').textContent), null, { timeout: 15000 });
      const junk1 = await onServer('Junk');
      const inbox1 = await onServer('INBOX');
      assert(noJunkYet && dlg112.checked === 'address' && dlg112.shown.length === 3 && /ad112@promo\.example\.net/.test(dlg112.shown[0]) && /@promo\.example\.net/.test(dlg112.shown[1]),
        `「迷惑メール」を押すと、今後の扱い(差出人・ドメイン・今回だけ)を選べる (実際: ${JSON.stringify(dlg112)})`);
      assert(junk1?.sort().join() === 'Ad112 first,Ad112 second' && !inbox1.some((s) => /Ad112/.test(s)) && inbox1.includes('Normal112'),
        `迷惑メールフォルダが無いサーバーでは作って移し、同じ差出人のほかのメールも移る (実際: ${JSON.stringify(junk1)})`);
      await page.waitForFunction(() => /迷惑メール/.test(document.querySelector('#folder-pane').textContent), null, { timeout: 10000 });
      assert(true, '新しくできた迷惑メールフォルダが、左の並びに出る');

      // (2) 新着: 未読の数にも入れない(「新着メール」の通知も出ない)
      const unreadBefore = await unread112();
      await deliver('ad112@promo.example.net', 'Ad112 third');
      const unreadAfter = await unread112();
      assert(typeof unreadBefore === 'number' && unreadAfter === unreadBefore && (await onServer('Junk')).includes('Ad112 third'),
        `登録した差出人の新着は、一覧を開く前でも移り、未読の数に入らない (実際: ${unreadBefore} → ${unreadAfter})`);

      // (3) たくさん移しても、ページのあいだでメールが抜けない・重ならない
      for (let i = 0; i < 60; i++) await deliver(i % 5 === 0 ? 'ad112@promo.example.net' : 'bulk112@example.org', `Page112-${i % 5 === 0 ? 'spam' : 'ok'}-${i}`);
      const p1 = await inbox();
      const p2 = await inbox(acc112.id, '&page=2');
      const ok112 = [...subjects(p1), ...subjects(p2)].filter((s) => /^Page112-ok/.test(s));
      assert(p1.messages.length === 50 && ok112.length === 48 && new Set(ok112).size === 48 && ![...subjects(p1), ...subjects(p2)].some((s) => /spam/.test(s)) && p1.total === (await onServer('INBOX')).length,
        `まとめて移しても、1 ページ目は 50 通そろい、次のページとのあいだで抜けも重なりもない (実際: ${p1.messages.length} 通, 残るべき 48 通中 ${new Set(ok112).size} 通)`);

      // (4) 「迷惑メールではない」で戻す → また移されない
      await page.evaluate(async () => {
        const box = state.foldersByAcc[state.accountId].find((b) => b.specialUse === '\\Junk');
        await selectMailbox(box, state.accountId);
      });
      await page.waitForSelector('#list-items tr:has-text("Ad112 second")', { timeout: 10000 });
      await page.click('#list-items tr:has-text("Ad112 second")');
      await page.waitForFunction(() => /迷惑メールではない/.test(document.querySelector('#junk-btn')?.textContent || ''), null, { timeout: 10000 });
      await page.screenshot({ path: path.join(SHOT_DIR, '112-junk-folder.png') });
      await page.click('#junk-btn');
      await page.waitForFunction(() => !/Ad112 second/.test(document.querySelector('#list-items').textContent), null, { timeout: 15000 });
      await deliver('ad112@promo.example.net', 'Ad112 fourth');
      const back = subjects(await inbox());
      assert(back.includes('Ad112 fourth') && (await onServer('INBOX')).includes('Ad112 second') && !(await onServer('Junk')).includes('Ad112 second'),
        '「迷惑メールではない」を押すと受信トレイへ戻り、その差出人の新着ももう移されない');

      // (5) 設定画面: 追加・断り・削除
      await page.click('#spam-settings-btn');
      await page.waitForSelector('#spam-dialog[open]', { timeout: 5000 });
      const addRule = async (sel, value) => {
        await page.fill(`${sel} input`, value);
        await page.click(`${sel} button`);
      };
      const blockForm = '.spam-add[data-kind="block"][data-type="sender"]';
      await addRule(blockForm, 'gmail.com');
      await page.waitForFunction(() => /アドレスで登録/.test(document.querySelector('#spam-error').textContent), null, { timeout: 5000 });
      await addRule(blockForm, USER);
      await page.waitForFunction(() => /自分のアドレス/.test(document.querySelector('#spam-error').textContent), null, { timeout: 5000 });
      assert(true, 'Gmail まるごと・自分のアドレスは、わけを出して断る');
      await addRule(blockForm, 'Shop112.example.com');
      await page.waitForFunction(() => /@shop112\.example\.com/.test(document.querySelector('#spam-list-block').textContent), null, { timeout: 5000 });
      await addRule('.spam-add[data-type="word"]', '当選 おめでとう');
      await page.waitForFunction(() => /当選/.test(document.querySelector('#spam-list-word').textContent), null, { timeout: 5000 });
      await page.screenshot({ path: path.join(SHOT_DIR, '112-settings.png') });
      await page.click('#spam-dialog .cancel');
      await httpJson(APP_PORT, '/api/contacts', { method: 'POST', body: JSON.stringify({ name: '知人112', email: 'friend112@shop112.example.com' }) });
      await deliver('news@mail.shop112.example.com', 'Shop112 news');
      await deliver('friend112@shop112.example.com', 'Shop112 friend');
      await deliver('x112@example.org', '【当選おめでとう】ございます112');
      await deliver(USER, '当選おめでとう 自分から112');
      const s5 = subjects(await inbox());
      assert(!s5.includes('Shop112 news') && s5.includes('Shop112 friend') && !s5.some((s) => /ございます112/.test(s)) && s5.some((s) => /自分から112/.test(s)),
        `ドメイン・件名の言葉に当たるメールは移り、アドレス帳の人と自分のメールは残る (実際: ${JSON.stringify(s5.slice(0, 5))})`);

      // 統合受信トレイでも同じ
      await deliver('news@shop112.example.com', 'Shop112 unified');
      const uni112 = await httpJson(APP_PORT, '/api/unified?page=1');
      assert(!subjects(uni112).includes('Shop112 unified') && (await onServer('Junk')).includes('Shop112 unified'), '「すべての受信トレイ」でも同じように移る');

      // 自動の振り分けを切ると、移さない
      await post112('/api/spam', { auto: false });
      await deliver('news@shop112.example.com', 'Shop112 auto off');
      const offList = subjects(await inbox());
      await post112('/api/spam', { auto: true });
      assert(offList.includes('Shop112 auto off') && !subjects(await inbox()).includes('Shop112 auto off'), '自動の振り分けは切ることができ、入れ直すとまた移る');

      // (6) POP3: この PC の迷惑メールフォルダへ
      const popMsg = (uid, from, subject) => ({ uid, raw: `From: ${from}\r\nTo: ${POP_USER}\r\nSubject: ${subject}\r\nMessage-ID: <${uid}@test>\r\nDate: ${new Date().toUTCString()}\r\n\r\npop body 112` });
      await post112('/api/messages/junk', { account: pop112.id, uids: ['no-such'], junk: true }).then((r) => assert(r.status === 404, 'POP3: 無いメールは 404'));
      pop3Messages.push(popMsg('pop112-a', 'news@shop112.example.com', 'Pop112 spam'), popMsg('pop112-b', 'normal@example.org', 'Pop112 normal'));
      const popIn = subjects(await inbox(pop112.id));
      const popJunk = await httpJson(APP_PORT, `/api/messages?account=${pop112.id}&mailbox=Junk`);
      const popBoxes = await httpJson(APP_PORT, `/api/mailboxes?account=${pop112.id}`);
      assert(popIn.includes('Pop112 normal') && !popIn.includes('Pop112 spam') && subjects(popJunk).join() === 'Pop112 spam' && popBoxes.some((b) => b.specialUse === '\\Junk'),
        `POP3 のアカウントでも、当てはまる新着は迷惑メールフォルダに入る (実際: ${JSON.stringify(popIn.slice(0, 3))} / ${JSON.stringify(subjects(popJunk))})`);
      await post112('/api/messages/junk', { account: pop112.id, mailbox: 'Junk', uids: [popJunk.messages[0].uid], junk: false, changes: [{ value: 'news@shop112.example.com', kind: 'allow' }] });
      assert(subjects(await inbox(pop112.id)).includes('Pop112 spam'), 'POP3 でも「迷惑メールではない」で受信トレイへ戻る');
      await post112('/api/spam', { changes: [{ value: 'normal@example.org', kind: 'block' }] });
      await new Promise((r) => setTimeout(r, 500));
      assert(!subjects(await inbox(pop112.id)).includes('Pop112 normal'), 'POP3 では、設定を足すと、すでに受信トレイにあるメールも移る');

      // (7) ほかの PC との共有(足したものも、消したものも)
      const dataS = path.join(tmp, 'dataS112');
      fs.mkdirSync(dataS, { recursive: true });
      const appS = await startApp({ PORT: '3978', DATA_DIR: dataS, HOME: path.join(tmp, 'homeS112'), NO_BROWSER: '1', SYNC_DISABLED: '1' });
      try {
        await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
        await post112('/api/accounts', { name: 'S', email: USER, user: USER, pass: PASS, imap: { host: '127.0.0.1', port: IMAP_PORT, secure: false }, smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false } }, 3978);
        await post112('/api/spam', { changes: [{ value: 'only-on-s@example.org', kind: 'block' }] }, 3978); // 取り込む前に、こちらでも足しておく
        await httpJson(3978, '/api/sync/now', { method: 'POST' });
        const onS = (await httpJson(3978, '/api/spam')).rules.map((r) => `${r.kind}:${r.key}`);
        await post112('/api/spam', { changes: [{ value: '@shop112.example.com', kind: 'off' }] }, 3978);
        // (元の PC の自動の送信が同じ瞬間に重なると、1 回目は上書きされることがある。次の同期で必ず追いつく)
        let onA = [];
        for (let i = 0; i < 3; i++) {
          await httpJson(3978, '/api/sync/now', { method: 'POST' });
          await httpJson(APP_PORT, '/api/sync/now', { method: 'POST' });
          onA = (await httpJson(APP_PORT, '/api/spam')).rules.map((r) => `${r.kind}:${r.key}`);
          if (!onA.includes('block:@shop112.example.com')) break;
        }
        assert(onS.includes('block:@shop112.example.com') && onS.includes('allow:ad112@promo.example.net') && onS.includes('block:only-on-s@example.org'),
          `設定がほかの PC に届き、先にその PC で足した分も残る (実際: ${JSON.stringify(onS)})`);
        assert(onA.includes('block:only-on-s@example.org') && !onA.some((x) => /@shop112/.test(x) && x.startsWith('block:@')), `ほかの PC で足した・消した設定が、元の PC にも反映される (実際: ${JSON.stringify(onA)})`);
        await httpJson(3978, '/api/sync/now', { method: 'POST' });
        const again = await httpJson(3978, '/api/sync/now', { method: 'POST' });
        assert(again.status?.lastPushSkipped === true, '変わっていないときは、同期データを書き直さない');
      } finally {
        appS.kill();
      }

      // (8) 移動先が使えないとき、メールを失わない(フォルダがほかのメールソフトで消された)
      await imapCheck((client) => client.mailboxDelete('Junk'));
      await deliver('only-on-s@example.org', 'Lost112');
      const l8 = subjects(await inbox());
      const p8 = (await httpJson(APP_PORT, '/api/spam')).problems;
      assert(l8.includes('Lost112') && (await onServer('INBOX')).includes('Lost112') && p8.length === 1 && /移せませんでした/.test(p8[0].message),
        `迷惑メールフォルダが使えないときは、メールを受信トレイに残し、設定画面で知らせる (実際: ${JSON.stringify(p8)})`);
      await post112('/api/spam', { auto: true }); // 設定を触ると、すぐ試し直す(フォルダも作り直す)
      await inbox();
      assert((await onServer('Junk'))?.includes('Lost112') && !(await onServer('INBOX')).includes('Lost112') && !(await httpJson(APP_PORT, '/api/spam')).problems.length, '次に試すときは、フォルダを作り直して移す');
      const uid8 = (await inbox()).messages.find((m) => m.subject === 'Normal112' || /^Page112-ok/.test(m.subject));
      const bad8 = await post112(`/api/messages/${uid8.uid}/move?account=${acc112.id}&mailbox=INBOX`, { target: 'NoSuchFolder112' });
      assert(bad8.status === 502 && (await onServer('INBOX')).includes(uid8.subject), `無いフォルダへの移動は失敗を知らせ、メールは元の場所に残る (実際: ${bad8.status} ${bad8.body.error})`);

      // (9) 一覧の複数選択から。アドレス帳の人が混じるときは「今回だけ」が選ばれている
      await page.evaluate(async (id) => { await reloadContacts(); await selectAccount(id); }, acc112.id);
      await page.waitForSelector('#list-items tr:has-text("Shop112 friend")', { timeout: 10000 });
      await page.check('#list-items tr:has-text("Shop112 friend") input[type="checkbox"]');
      await page.waitForSelector('#mail-bulk-junk', { state: 'visible', timeout: 5000 });
      await page.click('#mail-bulk-junk');
      await page.waitForSelector('#junk-dialog[open]', { timeout: 5000 });
      const c9 = await page.evaluate(() => ({ v: document.querySelector('#junk-choices input:checked').value, note: document.querySelector('#junk-note').textContent }));
      await page.click('#junk-confirm');
      await page.waitForFunction(() => !/Shop112 friend/.test(document.querySelector('#list-items').textContent), null, { timeout: 15000 });
      const rules9 = (await httpJson(APP_PORT, '/api/spam')).rules;
      assert(c9.v === 'none' && /アドレス帳/.test(c9.note) && (await onServer('Junk')).includes('Shop112 friend') && !rules9.some((r) => r.key === 'friend112@shop112.example.com'),
        `アドレス帳の人のメールは「今回だけ」を選んだ状態で出し、差出人は登録しない (実際: ${JSON.stringify(c9)})`);
    }

    console.log('== 113. AI の文面で、自分の名前の漢字を間違えない ==');
    {
      const acc113 = (await httpJson(APP_PORT, '/api/config')).accounts.find((a) => a.email === USER);
      const win113 = await composeWin(() => page.click('#compose-btn'));
      const gen113 = async (draft) => {
        claudeCtl.draft = draft;
        await win113.click('#ai-generate-btn');
        await win113.waitForFunction(() => document.querySelector('#ai-generate-btn').textContent.includes('下書きを生成'), null, { timeout: 10000 });
        return win113.evaluate(() => ({
          text: document.querySelector('#compose-text').value.split('\n\n')[0],
          err: document.querySelector('#ai-compose-error').textContent,
          toast: document.querySelector('#toast')?.textContent || '',
        }));
      };
      await win113.evaluate((id) => {
        document.querySelector('#compose-from').value = id;
        document.querySelector('#compose-subject').value = '名前の確認';
        const a = state.accounts.find((x) => x.id === id);
        a.name = 'さくら病院';
        a.signature = 'さくら病院 理事長\n山田 健隆\nTEL 03-0000-0000';
        state.ai.configured = true;
        renderAiPanel();
      }, acc113.id);
      const g1 = await gen113('いつもお世話になっております。\nさくら病院の山田秀隆でございます。\n\nよろしくお願いいたします。');
      const sys113 = String(claudeRequests[claudeRequests.length - 1].body.system);
      assert(/山田 健隆/.test(sys113) && /推測しない/.test(sys113) && !/03-0000/.test(sys113), 'AI に署名の名前を渡し、漢字を推測しないよう指示する(電話番号は渡さない)');
      assert(/さくら病院の山田健隆でございます/.test(g1.text) && /直しました/.test(g1.toast) && !g1.err, `読みの同じ別の漢字で名乗っても、登録してある名前に直して知らせる (実際: ${JSON.stringify(g1)})`);
      const g2 = await gen113('さくら病院の山田英孝でございます。\n\nよろしくお願いいたします。');
      assert(/山田英孝/.test(g2.text) && /山田英孝/.test(g2.err), `自動で直せない違いは、作成画面で知らせる (実際: ${JSON.stringify(g2)})`);
      claudeCtl.stop = 'max_tokens';
      const g3 = await gen113('さくら病院の山田健隆でございます。\n\n途中で切れた');
      assert(/途中で切れました/.test(g3.err) && !/途中で切れた/.test(await win113.inputValue('#compose-text')), `途中で切れた文面は本文に入れず、知らせる (実際: ${g3.err})`);
      claudeCtl.stop = null;
      claudeCtl.draft = null;
      await win113.evaluate(() => { document.querySelector('#compose-text').value = ''; document.querySelector('#compose-subject').value = ''; });
      await closeWin(win113, () => win113.click('#compose-dialog .cancel'));
    }

    console.log('== 114. 職員用の版では AI の機能を出さない ==');
    {
      assert(await page.isVisible('#ai-settings-btn'), 'メインの版では、これまでどおり「AI設定」が出る');
      const dir114 = path.join(tmp, 'noai');
      fs.mkdirSync(path.join(dir114, 'home'), { recursive: true });
      const acc114 = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).accounts.find((a) => a.email === USER);
      // (以前に API キーを入れてあった PC でも出ないことを確かめる)
      fs.writeFileSync(path.join(dir114, 'config.json'), JSON.stringify({ accounts: [acc114], ai: { apiKey: 'test-api-key' } }));
      const preset114 = { id: 't', domain: 'example.com', label: '病院のメール', type: 'pop3', ai: false, imap: { host: '127.0.0.1', port: POP3_PORT }, smtp: { host: '127.0.0.1', port: SMTP_PORT } };
      const app114 = await startApp({ PORT: '3986', DATA_DIR: dir114, HOME: path.join(dir114, 'home'), NO_BROWSER: '1', SYNC_DISABLED: '1', ORG_PRESETS_JSON: JSON.stringify([preset114]) });
      const page114 = await browser.newPage();
      page114.on('pageerror', (e) => errors.push(e.message));
      const asked114 = claudeRequests.length;
      try {
        await page114.goto('http://localhost:3986/');
        await page114.waitForSelector('#list-items tr', { timeout: 15000 });
        const seen114 = async (p) => p.evaluate(() => [...document.querySelectorAll('button, legend, p, label')].filter((e) => e.offsetParent && /AI|✨|Claude/.test(e.textContent)).map((e) => e.textContent.trim().slice(0, 30)));
        const main114 = await seen114(page114);
        assert(!(await page114.isVisible('#ai-settings-btn')) && !main114.length, `メールの画面に AI のボタンが出ない (実際: ${JSON.stringify(main114)})`);
        await page114.screenshot({ path: path.join(SHOT_DIR, '114-staff-main.png') });
        const [cw114] = await Promise.all([page114.waitForEvent('popup'), page114.click('#compose-btn')]);
        await cw114.waitForSelector('#compose-dialog[open]', { timeout: 10000 });
        await cw114.waitForFunction(() => typeof state !== 'undefined' && state.ai, null, { timeout: 10000 });
        const comp114 = await seen114(cw114);
        assert(!(await cw114.isVisible('#ai-panel')) && !comp114.length, `作成画面に AI の欄が出ない (実際: ${JSON.stringify(comp114)})`);
        await cw114.screenshot({ path: path.join(SHOT_DIR, '114-staff-compose.png') });
        // 件名が空のとき: AI に聞かず、空のまま送るかを確かめるだけ
        let asked = '';
        cw114.once('dialog', (d) => { asked = d.message(); d.dismiss(); });
        await cw114.evaluate(() => { document.querySelector('#compose-text').value = '本文です'; return confirmEmptySubject(); });
        assert(/件名が空です/.test(asked) && claudeRequests.length === asked114, '件名が空のときも、AI には聞かず確認だけにする');
        await cw114.close();
        const st114 = await Promise.all(['reply', 'subject', 'config'].map(async (k) => (await fetch(`http://localhost:3986/api/ai/${k}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'a', instructions: 'a' }) })).status));
        assert(st114.every((x) => x === 403) && claudeRequests.length === asked114, `画面を通さない呼び出しも受け付けない (実際: ${st114.join(', ')})`);
      } finally {
        await page114.close();
        app114.kill();
      }
    }

    assert(errors.length === 0, `ページ内 JS エラーなし (${errors.join(' / ') || 'なし'})`);
  } catch (err) {
    failures++;
    console.error(`  ❌ 例外: ${err.message}`);
    await page.screenshot({ path: path.join(SHOT_DIR, 'error.png') }).catch(() => {});
  } finally {
    await browser.close().catch(() => {});
    appProc.kill();
    if (appProcB) appProcB.kill();
    if (appProcC) appProcC.kill();
    if (appProcD) appProcD.kill();
    if (appProcE) appProcE.kill();
    if (appProcF) appProcF.kill();
    if (appProcG) appProcG.kill();
    if (appProcH) appProcH.kill();
    if (appProcI) appProcI.kill();
    if (appProcJ) appProcJ.kill();
    if (appProcK) appProcK.kill();
    oauthServer.close();
    if (imapServer2) imapServer2.close();
    if (imapServer3) imapServer3.close();
    if (appProcL) appProcL.kill();
    if (appProcM) appProcM.kill();
    imapServer.close();
    smtpServer.close();
    claudeMock.close();
    pop3Server.close();
  }

  console.log(`\n結果: ${checks - failures}/${checks} 成功, 失敗 ${failures}`);
  console.log(`スクリーンショット: ${SHOT_DIR}`);
  process.exit(failures ? 1 : 0);
})();
