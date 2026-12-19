// 接続の自動診断。
// 「接続できませんでした」で止まらず、どの段階(名前解決・接続・暗号化・ログイン・SMTP)で
// 何がサーバーから返ってきたかを調べ、その場で対処を示す。
// 使う側: server.js の /api/accounts/diagnose、画面の「🩺 接続を診断」

const dns = require('dns').promises;
const net = require('net');
const tls = require('tls');
const nodemailer = require('nodemailer');
const { Pop3Client } = require('./pop3');

const STEP_TIMEOUT = 15 * 1000;

const isGoogleHost = (h) => /(^|\.)(gmail\.com|googlemail\.com|google\.com)$/i.test(String(h || ''));
// Microsoft(Hotmail・Outlook.com・Microsoft 365)のサーバー
const isMicrosoftHost = (h) => /(^|\.)(office365\.com|outlook\.com|hotmail\.com|live\.com)$/i.test(String(h || ''));
const isGmoHost = (h) => /gmoserver\.jp$|onamae\.ne\.jp$|lolipop\.jp$|sakura\.ne\.jp$/i.test(String(h || ''));

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}が ${ms / 1000} 秒以内に終わりませんでした`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function resolveHost(host) {
  const r = await dns.lookup(host, { all: true });
  return r.map((x) => x.address).join(', ');
}

function connectSocket({ host, port, secure }) {
  return new Promise((resolve, reject) => {
    const sock = secure
      ? tls.connect({ host, port, servername: host }, () => resolve(sock))
      : net.connect({ host, port }, () => resolve(sock));
    sock.once('error', reject);
    sock.setTimeout(STEP_TIMEOUT, () => {
      sock.destroy(new Error('応答がありません(タイムアウト)'));
    });
  });
}

// 1行ずつ読むための小さな読み取り器(STARTTLS で socket が入れ替わっても使える)
function lineReader(initialSocket) {
  let socket = null;
  let buf = '';
  const queue = [];
  let waiter = null;
  let closed = null;
  const onData = (d) => {
    buf += d.toString('binary');
    let i;
    while ((i = buf.indexOf('\r\n')) !== -1) {
      queue.push(Buffer.from(buf.slice(0, i), 'binary').toString('utf8'));
      buf = buf.slice(i + 2);
    }
    if (waiter && queue.length) waiter(queue.shift());
  };
  const onClose = () => {
    closed = new Error('サーバーに接続を切られました');
    if (waiter) waiter(null);
  };
  const attach = (s) => {
    socket = s;
    s.on('data', onData);
    s.on('close', onClose);
    s.on('error', () => {});
  };
  attach(initialSocket);
  return {
    attach,
    get socket() {
      return socket;
    },
    next() {
      if (queue.length) return Promise.resolve(queue.shift());
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => {
        waiter = (line) => {
          waiter = null;
          resolve(line);
        };
      });
    },
    write(s) {
      socket.write(s + '\r\n');
    },
  };
}

const imapQuote = (s) => '"' + String(s).replace(/(["\\])/g, '\\$1') + '"';

const xoauth2String = (user, accessToken) => Buffer.from(`user=${user}\x01auth=Bearer ${accessToken}\x01\x01`).toString('base64');

// IMAP: 挨拶 → CAPABILITY → (必要なら STARTTLS) → LOGIN(または XOAUTH2)。返事を文字どおり残す
async function imapLoginProbe({ host, port, secure, user, pass, accessToken }) {
  const out = { greeting: '', capabilities: '', startTls: false, login: null, untagged: [] };
  const sock = await withTimeout(connectSocket({ host, port, secure }), STEP_TIMEOUT, '接続');
  const r = lineReader(sock);
  try {
    const greeting = await withTimeout(r.next(), STEP_TIMEOUT, 'サーバーの挨拶');
    out.greeting = greeting || '';
    if (!greeting || !/^\* (OK|PREAUTH)/i.test(greeting)) {
      throw new Error(`IMAP サーバーの挨拶が異常です: ${greeting || '(なし)'}`);
    }
    const collect = async (tag) => {
      const lines = [];
      for (;;) {
        const line = await withTimeout(r.next(), STEP_TIMEOUT, 'サーバーの応答');
        if (line === null) throw new Error('サーバーに接続を切られました');
        if (line.startsWith(tag + ' ')) return { final: line.slice(tag.length + 1), lines };
        lines.push(line);
      }
    };
    r.write('A1 CAPABILITY');
    const cap = await collect('A1');
    out.capabilities = cap.lines.find((l) => /^\* CAPABILITY/i.test(l)) || cap.final;
    if (!secure && /STARTTLS/i.test(out.capabilities)) {
      r.write('A2 STARTTLS');
      const st = await collect('A2');
      if (/^OK/i.test(st.final)) {
        const upgraded = await withTimeout(
          new Promise((resolve, reject) => {
            const t = tls.connect({ socket: sock, servername: host }, () => resolve(t));
            t.once('error', reject);
          }),
          STEP_TIMEOUT,
          '暗号化(STARTTLS)'
        );
        r.attach(upgraded);
        out.startTls = true;
      }
    }
    if (accessToken) {
      // Google でログイン(OAuth): AUTHENTICATE XOAUTH2。失敗時サーバーは「+ <base64 JSON>」で
      // 続きを促すので、空行を返して最終応答(NO ...)をもらう
      r.write(`A3 AUTHENTICATE XOAUTH2 ${xoauth2String(user, accessToken)}`);
    } else {
      r.write(`A3 LOGIN ${imapQuote(user)} ${imapQuote(pass)}`);
    }
    let lg;
    for (;;) {
      lg = await collect('A3');
      const cont = lg.lines.find((l) => l.startsWith('+'));
      if (!cont || !accessToken) break;
      // 継続要求(エラーの詳細 JSON)が来たら空行で締める
      let detail = '';
      try {
        detail = Buffer.from(cont.slice(1).trim(), 'base64').toString('utf8');
      } catch {}
      r.write('');
      const fin = await collect('A3');
      lg = { final: fin.final, lines: [...lg.lines.filter((l) => !l.startsWith('+')), ...(detail ? [detail] : []), ...fin.lines] };
      break;
    }
    out.untagged = lg.lines;
    const m = lg.final.match(/^(OK|NO|BAD)\s*(.*)$/i);
    out.login = { ok: Boolean(m) && m[1].toUpperCase() === 'OK', status: m ? m[1].toUpperCase() : '?', text: m ? m[2] : lg.final };
    try {
      r.write('A4 LOGOUT');
    } catch {}
    return out;
  } finally {
    try {
      r.socket.destroy();
    } catch {}
  }
}

async function pop3LoginProbe({ host, port, secure, user, pass }) {
  const client = new Pop3Client({ host, port, secure, user, pass, timeout: STEP_TIMEOUT });
  try {
    await withTimeout(client.connect(), STEP_TIMEOUT, '接続');
    try {
      await withTimeout(client.login(), STEP_TIMEOUT, 'ログイン');
      return { login: { ok: true, status: '+OK', text: '' } };
    } catch (e) {
      return { login: { ok: false, status: '-ERR', text: e.message } };
    }
  } finally {
    await client.quit().catch(() => {});
  }
}

async function smtpProbe({ host, port, secure, user, pass, accessToken }) {
  const transporter = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: accessToken ? { type: 'OAuth2', user, accessToken } : { user, pass },
    connectionTimeout: STEP_TIMEOUT,
    greetingTimeout: STEP_TIMEOUT,
    socketTimeout: STEP_TIMEOUT,
    tls: { servername: host },
  });
  try {
    await transporter.verify();
    return { ok: true, text: '' };
  } catch (e) {
    return { ok: false, text: String(e.response || e.message || e), code: e.responseCode || e.code || '' };
  } finally {
    transporter.close();
  }
}

// 集めた結果から「原因」と「対処」を決める
function explainFailure(ctx) {
  const { recvHost, user, pass, dnsError, connectError, tlsError, loginText, loginOk, smtpOk, smtpText, type } = ctx;
  const google = isGoogleHost(recvHost);
  const all = `${loginText || ''} ${smtpText || ''}`;
  const steps = [];
  const v = (title, severity = 'error', kind = 'account') => ({ title, severity, kind, steps });

  if (dnsError) {
    steps.push(`受信サーバー名「${recvHost}」が見つかりません。綴りを確認してください(例: imap.gmail.com、pop4.gmoserver.jp)`);
    steps.push('他のサイトも開けない場合はネットワーク(Wi-Fi/有線)の接続を確認してください');
    return v('サーバー名が解決できません', 'error', 'network');
  }
  if (connectError) {
    steps.push(`サーバー「${recvHost}」のこのポートに接続できません(${connectError})`);
    steps.push('ポート番号と「接続の保護」の組み合わせを確認してください(IMAP: 993=SSL/TLS, 143=STARTTLS / POP3: 995=SSL/TLS, 110=なし)');
    steps.push('院内ネットワークのファイアウォールやセキュリティソフトがメールのポートを塞いでいないか確認してください');
    return v('サーバーに接続できません', 'error', 'network');
  }
  if (tlsError) {
    steps.push(`暗号化の確立に失敗しました(${tlsError})`);
    steps.push('「接続の保護」を SSL/TLS と STARTTLS/なし で切り替えて試してください');
    steps.push('セキュリティソフトの「メールの保護」機能が通信に割り込んでいる場合は、その設定を見直してください');
    return v('暗号化(TLS)で失敗しました', 'error', 'network');
  }
  if (/Application-specific password required/i.test(all)) {
    steps.push('Google は通常のパスワードではなく「アプリパスワード」(16文字)を要求しています');
    steps.push('そのアカウントでログインした状態で myaccount.google.com/apppasswords を開き、新しいアプリパスワードを作って貼り付けてください');
    return v('Google: アプリパスワードが必要です');
  }
  if (/not enabled for IMAP|IMAP access is disabled|IMAP is disabled|POP access is disabled/i.test(all)) {
    steps.push('このアカウントは IMAP/POP が無効になっています');
    steps.push('Gmail の設定(歯車 → すべての設定 → 転送と POP/IMAP)で IMAP を有効にしてください');
    steps.push('Google Workspace の場合は管理コンソール → アプリ → Google Workspace → Gmail → エンドユーザーのアクセス で POP/IMAP を許可する必要があります');
    return v('Google: IMAP/POP が無効です');
  }
  if (/Web login required|log in via your web browser|Please log in via/i.test(all)) {
    steps.push('Google が「ブラウザからログインしてください」と求めています(新しい端末・場所からのアクセスを疑っています)');
    steps.push('そのアカウントでブラウザから mail.google.com にログインし、セキュリティの通知があれば「自分の操作です」と承認してください');
    steps.push('それでも続く場合は accounts.google.com/DisplayUnlockCaptcha を開いて「続行」を押し、10 分以内にもう一度保存してください');
    return v('Google: ブラウザでのログイン確認が必要です');
  }
  if (/Too many simultaneous connections|too many connections/i.test(all)) {
    steps.push('同時接続数の上限に達しています。他のメールソフトや他のPCの接続を減らすか、数分待ってから再度お試しください');
    return v('同時接続が多すぎます', 'warn');
  }
  if (/locked|lockout|temporarily (blocked|disabled)/i.test(all)) {
    steps.push('アカウントが一時的にロックされています。失敗の繰り返しが原因です。30 分〜1 時間ほど待ってから、正しいパスワードで再度お試しください');
    return v('アカウントが一時ロックされています', 'warn');
  }
  const authFail = /Invalid credentials|AUTHENTICATIONFAILED|Authentication failed|auth(entication)? failed|Login failed|Username and Password not accepted|535|\[AUTH\]|invalid_token|Invalid token|401/i.test(all) || loginOk === false;
  if (authFail) {
    if (ctx.auth === 'oauth' && ctx.provider === 'microsoft') {
      steps.push(`サーバーが Microsoft でログインしたときの許可(トークン)を受け付けませんでした: ${(loginText || smtpText || '').slice(0, 200)}`);
      steps.push('設定画面でこのアカウントの「Microsoft でログイン」をやり直してください(' + user + ' でログインします)');
      steps.push('Microsoft 365(職場・学校のアカウント)の場合は、管理者が IMAP / SMTP AUTH を無効にしていないかを確認してください');
      return v('Microsoft のログイン(OAuth)が拒否されました');
    }
    if (ctx.auth === 'oauth') {
      steps.push(`サーバーが Google でログインしたときの許可(トークン)を受け付けませんでした: ${(loginText || smtpText || '').slice(0, 200)}`);
      steps.push('設定画面でこのアカウントの「Google でログイン」をやり直してください(' + user + ' でログインします)');
      steps.push('Google Workspace の場合、管理コンソールでこのアプリ(クライアント ID)が制限されていないか、IMAP が許可されているかを確認してください');
      return v('Google のログイン(OAuth)が拒否されました');
    }
    if (isMicrosoftHost(recvHost)) {
      steps.push('Hotmail・Outlook.com など Microsoft のメールは、パスワードでの接続が廃止されています(Microsoft の仕様)');
      steps.push('「認証方式」を「Google / Microsoft でログイン」に切り替え、「Microsoft でログイン」を押して ' + user + ' でログインしてください(パスワードはこのアプリに入れません)');
      return v('Microsoft のメールはパスワードでは接続できません');
    }
    if (google) {
      const compact = String(pass || '').replace(/\s+/g, '');
      if (user && !user.includes('@')) {
        steps.push(`Google のユーザー名はメールアドレス全体です(「${user}」ではなく「${user}@...」)`);
      }
      if (!/^[a-z]{16}$/i.test(compact)) {
        steps.push(`入力されたパスワードはアプリパスワードの形(英字16文字)ではありません(${compact.length}文字)。Google の通常のパスワードはメールソフトでは使えません`);
        steps.push('myaccount.google.com/apppasswords で作った 16 文字を貼り付けてください');
      } else {
        steps.push(`Google はこのアプリパスワードを「${user}」のものとして受け付けませんでした`);
        steps.push('最も多い原因は「別の Google アカウントでログインした状態でアプリパスワードを作った」ことです。ブラウザのシークレットウィンドウで mail.google.com に ' + user + ' でログインし、その窓で myaccount.google.com/apppasswords を開いて作り直してください(右上のアイコンがこのアカウントであることを確認)');
        steps.push('Google のパスワード変更や 2 段階認証の設定変更をすると、それまでのアプリパスワードは全部無効になります。その場合も作り直しが必要です');
        steps.push('Google Workspace のアカウントでアプリパスワードの画面自体が出ない場合は、管理コンソールで 2 段階認証が有効か、IMAP が許可されているかを確認してください');
      }
      return v('Google がユーザー名/パスワードを拒否しました');
    }
    if (isGmoHost(recvHost)) {
      steps.push('サーバーがユーザー名/パスワードを拒否しました。プロバイダのコントロールパネルやウェブメールに同じパスワードで入れるか確認してください');
      steps.push('ユーザー名はメールアドレス全体(例: name@example.co.jp)が必要なサーバーが多いです');
      steps.push('失敗が続いたあとは 1 時間ほどロックされることがあります。他のPCやスマホが古いパスワードで自動受信を続けていないかも確認してください');
      return v('サーバーがユーザー名/パスワードを拒否しました');
    }
    steps.push('サーバーがユーザー名/パスワードを拒否しました。ウェブメールなどで同じパスワードでログインできるか確認してください');
    steps.push('ユーザー名の形式(アドレス全体か、@ より前だけか)はプロバイダの案内に従ってください');
    return v('サーバーがユーザー名/パスワードを拒否しました');
  }
  if (loginOk && smtpOk === false) {
    steps.push(`受信はできますが送信サーバーで失敗しました: ${smtpText || ''}`);
    steps.push('SMTP のホスト名・ポート(465=SSL/TLS、587=STARTTLS)・接続の保護を確認してください');
    if (google) steps.push('Google の場合、SMTP も同じアプリパスワードです(smtp.gmail.com、465、SSL/TLS)');
    return v('送信サーバー(SMTP)の設定に問題があります', 'warn');
  }
  if (loginOk && smtpOk !== false) return { title: '問題は見つかりませんでした。受信・送信ともにログインできます', severity: 'ok', kind: 'ok', steps: [] };
  steps.push(loginText || smtpText || '原因を特定できませんでした');
  return v('ログインに失敗しました(詳細は上の結果を参照)');
}

// アカウント設定(保存前の入力でもよい)を診断する
async function diagnoseAccount(acc) {
  const checks = [];
  const type = acc.type === 'pop3' ? 'pop3' : 'imap';
  const recv = acc.imap || {};
  const smtp = acc.smtp || {};
  const secure = recv.secure !== false;
  const ctx = { recvHost: recv.host, user: acc.user, pass: acc.pass, type, auth: acc.auth === 'oauth' ? 'oauth' : 'password', provider: acc.oauthProvider || '' };
  const accessToken = acc.auth === 'oauth' ? acc.accessToken : '';
  const push = (name, ok, detail = '') => checks.push({ name, ok, detail });

  // 1. 名前解決
  try {
    push(`受信サーバー名の解決(${recv.host})`, true, await withTimeout(resolveHost(recv.host), STEP_TIMEOUT, '名前解決'));
  } catch (e) {
    ctx.dnsError = e.message;
    push(`受信サーバー名の解決(${recv.host})`, false, e.message);
    return { checks, verdict: explainFailure(ctx) };
  }
  // 2. 接続(+TLS)
  try {
    const sock = await withTimeout(connectSocket({ host: recv.host, port: recv.port, secure }), STEP_TIMEOUT, '接続');
    sock.destroy();
    push(`受信サーバーへの接続(${recv.port}/${secure ? 'SSL/TLS' : '平文'})`, true);
  } catch (e) {
    if (/certificate|SSL|TLS|handshake|wrong version/i.test(e.message)) ctx.tlsError = e.message;
    else ctx.connectError = e.message;
    push(`受信サーバーへの接続(${recv.port})`, false, e.message);
    return { checks, verdict: explainFailure(ctx) };
  }
  // 3. ログイン
  try {
    const probe =
      type === 'pop3'
        ? await pop3LoginProbe({ host: recv.host, port: recv.port, secure, user: acc.user, pass: acc.pass })
        : await imapLoginProbe({ host: recv.host, port: recv.port, secure, user: acc.user, pass: acc.pass, accessToken });
    if (probe.capabilities) push('サーバーの機能(CAPABILITY)', true, probe.capabilities.replace(/^\* CAPABILITY\s*/i, ''));
    if (probe.startTls) push('暗号化(STARTTLS)', true);
    ctx.loginOk = probe.login.ok;
    ctx.loginText = [probe.login.status, probe.login.text, ...(probe.untagged || [])].filter(Boolean).join(' ');
    push(`${type === 'pop3' ? 'POP3' : 'IMAP'} ログイン(${acc.user}${accessToken ? `・${acc.oauthProvider === 'microsoft' ? 'Microsoft' : 'Google'} でログイン` : ''})`, probe.login.ok, probe.login.ok ? '' : ctx.loginText);
  } catch (e) {
    ctx.loginOk = false;
    ctx.loginText = e.message;
    push(`${type === 'pop3' ? 'POP3' : 'IMAP'} ログイン(${acc.user})`, false, e.message);
  }
  // 4. SMTP
  if (smtp.host) {
    try {
      const r = await withTimeout(
        smtpProbe({ host: smtp.host, port: Number(smtp.port) || 465, secure: smtp.secure !== false, user: acc.user, pass: acc.pass, accessToken }),
        STEP_TIMEOUT * 2,
        'SMTP'
      );
      ctx.smtpOk = r.ok;
      ctx.smtpText = r.text;
      push(`送信サーバー(SMTP ${smtp.host}:${smtp.port}) ログイン`, r.ok, r.ok ? '' : r.text);
    } catch (e) {
      ctx.smtpOk = false;
      ctx.smtpText = e.message;
      push(`送信サーバー(SMTP ${smtp.host}:${smtp.port}) ログイン`, false, e.message);
    }
  }
  return { checks, verdict: explainFailure(ctx) };
}

module.exports = { diagnoseAccount, explainFailure, imapLoginProbe, isGoogleHost, isMicrosoftHost };
