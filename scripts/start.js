// アプリの起動口。更新の取り込みから起動までを Node で行う。
//
// なぜバッチではなく Node でやるのか:
//   git pull は実行中のバッチファイル自身を書き換えることがある。
//   cmd は読み込み位置を覚えたままなので、書き換わると文の途中から
//   実行を再開してしまい、起動に失敗する(原因の分かりにくい不具合になる)。
//   Node は起動時にスクリプトを読み込み切るため、この問題が起きない。
//
// 使い方: node scripts/start.js [--lan]

const fs = require('fs');
const net = require('net');
const path = require('path');
const readline = require('readline');
const { execFileSync, spawnSync } = require('child_process');
const { openBrowser } = require('../lib/open-browser');
const { updateRunningApp, windowAlreadyOpen, hasOpenWindow } = require('../lib/request-update');
const inst = require('../lib/installer-update');

const root = path.join(__dirname, '..');
const lan = process.argv.includes('--lan');
const port = Number(process.env.PORT) || 3000;
const url = `http://localhost:${port}`;

process.chdir(root);

// インストーラー版は Node.js と Git を tools フォルダに同梱している。
// 更新(git)や部品の取り込み(npm)もそれを使えるよう PATH の先頭に足す
for (const dir of [path.join(root, 'tools', 'git', 'cmd'), path.join(root, 'tools', 'node')]) {
  if (fs.existsSync(dir)) process.env.PATH = `${dir}${path.delimiter}${process.env.PATH || ''}`;
}

// すでに動いているか(接続できるかどうかだけを短時間で確認する)
function isRunning() {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: '127.0.0.1' });
    const done = (result) => {
      sock.destroy();
      resolve(result);
    };
    sock.setTimeout(1000);
    sock.on('connect', () => done(true));
    sock.on('timeout', () => done(false));
    sock.on('error', () => done(false));
  });
}

// 非公開の置き場所(GitHub)から更新を取るための読み取り専用トークン。設定画面で 1 回入れると
// 全 PC に(パスワードと同じく暗号化して)同期され、ここで git の取得にだけ付ける(.git/config には書かない)
const dataDir = process.env.DATA_DIR || root;
function updateAuthArgs() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    const t = String(cfg.updateToken || '').trim();
    if (!t) return [];
    return ['-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${t}`).toString('base64')}`];
  } catch {
    return [];
  }
}

function git(args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    timeout: 60 * 1000,
    stdio: ['ignore', 'pipe', 'pipe'],
    // 認証を求められても待たない(画面が見えない起動で止まらないように)
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  }).trim();
}

// 最新版に更新する。失敗しても起動は続ける。更新できたら true。
// 結果は mailapp-update.json に残し、設定画面の「同期の状況」で確認できるようにする
function readVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  } catch {
    return '';
  }
}

function update() {
  if (process.env.NO_UPDATE || !fs.existsSync(path.join(root, '.git'))) {
    writeUpdateStatus({ startup: { at: Date.now(), result: 'disabled', version: readVersion() } });
    return false;
  }
  let before = '';
  try {
    before = git(['rev-parse', 'HEAD']);
  } catch {
    writeUpdateStatus({ startup: { at: Date.now(), result: 'no-git', version: readVersion() } });
    return false; // git が無い・リポジトリでない
  }
  const versionBefore = readVersion();
  console.log('更新を確認しています…');
  try {
    // npm install が書き換える package-lock.json は更新の邪魔になるので戻す
    git(['checkout', '--', 'package-lock.json']);
  } catch {}
  try {
    git([...updateAuthArgs(), 'pull', '--ff-only']);
  } catch (err) {
    const reason = String(err.stderr || err.message).split('\n').filter(Boolean).slice(-1)[0] || String(err.message);
    console.log(`更新はスキップしました(このまま起動します): ${reason}`);
    writeUpdateStatus({
      error: reason,
      checkedAt: Date.now(),
      startup: { at: Date.now(), result: 'failed', error: reason, version: versionBefore },
    }); // 設定画面の「同期の状況」に出す
    return false;
  }
  let after = before;
  try {
    after = git(['rev-parse', 'HEAD']);
  } catch {}
  if (after === before) {
    writeUpdateStatus({ startup: { at: Date.now(), result: 'uptodate', version: versionBefore } });
    return false;
  }
  writeUpdateStatus({
    startup: { at: Date.now(), result: 'updated', from: versionBefore, version: readVersion() },
    available: false,
    error: '',
  });
  // 部品(依存パッケージ)が変わったときだけ npm install を走らせる
  let depsChanged = true;
  try {
    depsChanged = git(['diff', '--name-only', before, after, '--', 'package-lock.json']) !== '';
  } catch {}
  if (depsChanged) {
    console.log('最新版に更新しました。必要な部品を確認しています…');
    spawnSync('npm', ['install', '--no-fund', '--no-audit'], { cwd: root, stdio: 'inherit', shell: true });
  } else {
    console.log('最新版に更新しました。');
  }
  return true;
}

// ---- 起動しっぱなしのPC向け: 実行中も更新を確認し、使っていない深夜に取り込む ----
// 起動時にしか更新しないと、電源を入れっぱなしのPCはいつまでも古い版のまま
// (他のPCと同期データの形式が合わなくなる)。1時間ごとに新しい版があるか確かめ、
// 深夜(既定 3〜5時)なら取り込んで本体だけ立ち上げ直す。状況は mailapp-update.json に
// 書き、本体が設定画面の「同期の状況」に出す
const updateStatusPath = path.join(root, 'mailapp-update.json');
const UPDATE_CHECK_MS = Number(process.env.MAILAPP_UPDATE_CHECK_MS) || 60 * 60 * 1000;
const [UPDATE_HOUR_FROM, UPDATE_HOUR_TO] = String(process.env.MAILAPP_UPDATE_HOURS || '3-5')
  .split('-')
  .map((n) => Number(n));

function readUpdateStatus() {
  try {
    return JSON.parse(fs.readFileSync(updateStatusPath, 'utf8'));
  } catch {
    return {};
  }
}

function writeUpdateStatus(patch) {
  const text = JSON.stringify({ ...readUpdateStatus(), ...patch });
  // 別名で書いてから置き換える(書いている途中の空のファイルを、本体や起動側が読んでしまわないように)
  try {
    fs.writeFileSync(`${updateStatusPath}.tmp`, text);
    fs.renameSync(`${updateStatusPath}.tmp`, updateStatusPath);
  } catch {
    try {
      fs.writeFileSync(updateStatusPath, text); // 置き換えられない(読まれている最中など)ときは直接書く
    } catch {}
  }
}

// ---- git で更新できない PC 向け: インストーラーを取ってきて入れ直す ----
// インストーラーの古い版で入れた PC(.git が無い)や、git の取り込みが失敗し続ける PC でも、
// 画面の「更新」や放置中の自動更新だけで新しい版になるようにする(利用者に入れ直しをさせない)。
// 自動のときは同じ版を何度も取りに行かない(失敗を繰り返して通信を使い続けないように)
const INSTALLER_RETRY_MS = Number(process.env.MAILAPP_INSTALLER_RETRY_MS) || 6 * 60 * 60 * 1000;
let installerBusy = false;

// 戻り値の result: 'installing'(入れ直しを始めた。まもなくこの処理ごと止められ、新しい版で起動し直される)
//                  'uptodate' / 'failed'(error に理由) / 'waiting'(同じ版を試したばかり) /
//                  'unsupported'(インストーラーで入れた PC ではない) / 'none'(更新しない設定・処理中)
async function installerUpdate({ manual }) {
  if (process.env.NO_UPDATE || installerBusy) return { result: 'none' };
  const from = readVersion();
  const c = await inst.check(root, from);
  if (!c.supported) return { result: 'unsupported' };
  if (c.available === null) return { result: 'failed', error: c.error };
  if (!c.available) return { result: 'uptodate', version: from };
  const prev = readUpdateStatus().installer || {};
  if (!manual && prev.version === c.version && Date.now() - (prev.at || 0) < INSTALLER_RETRY_MS) return { result: 'waiting' };
  installerBusy = true;
  const record = (state, extra = {}) => writeUpdateStatus({ installer: { at: Date.now(), from, version: c.version, state, ...extra } });
  try {
    console.log(`インストーラーで v${from} → v${c.version} に入れ直します(通常の更新ができないため)…`);
    record('downloading');
    const exe = await inst.download(c.channel, c.manifest, { log: console.log });
    // 画面が開いていれば、入れ直しのあとは画面を開かずに起動する(開いている画面がつなぎ直す)。
    // アイコンの押し直しで来た依頼で画面が無ければ、入れ直しのあとに画面を開く
    const windows = await hasOpenWindow(port, { focus: false }); // 数えるだけ(放置中の自動更新で窓を前面に出さない)
    const relaunchArgs = [manual && !windows ? '' : 'quiet', lan ? 'lan' : ''].filter(Boolean).join(' ');
    record('installing');
    inst.launch(exe, root, { relaunchArgs });
    // インストーラーがこの処理ごと止めに来る。10 分たっても動いていたら失敗と見なす
    setTimeout(() => {
      installerBusy = false;
      record('failed', { error: 'インストーラーが完了しませんでした' });
    }, 10 * 60 * 1000);
    return { result: 'installing', from, version: c.version };
  } catch (err) {
    installerBusy = false;
    const error = String(err.message || err);
    console.log(`インストーラーでの更新に失敗しました: ${error}`);
    record('failed', { error });
    return { result: 'failed', error };
  }
}

// 新しい版があるか(取り込みはしない)。確認できなかったときは null と理由を返す
// (GitHub に接続できない・認証が無いなど。「最新版です」と誤って出さないため)
function updateAvailable() {
  if (process.env.NO_UPDATE || !fs.existsSync(path.join(root, '.git'))) return { available: false };
  try {
    git([...updateAuthArgs(), 'fetch', '--quiet']);
    const available = git(['rev-parse', 'HEAD']) !== git(['rev-parse', '@{u}']);
    let availableVersion = '';
    if (available) {
      try {
        availableVersion = JSON.parse(git(['show', '@{u}:package.json'])).version || '';
      } catch {}
    }
    return { available, availableVersion };
  } catch (err) {
    const reason = String(err.stderr || err.message).split('\n').filter(Boolean).slice(-1)[0] || String(err.message);
    console.log(`更新の確認に失敗しました(次回また確認します): ${reason}`);
    return { available: null, error: reason };
  }
}

function inUpdateHours() {
  const h = new Date().getHours();
  return h >= UPDATE_HOUR_FROM && h < UPDATE_HOUR_TO;
}

// 画面を閉じて放置している(この時間以上、画面からの操作が無い)なら深夜を待たずに更新してよい。
// 深夜に PC が眠っている・窓を閉じて開き直すだけで立ち上げ直さない、という使い方でも
// 新しい版が届くようにするため
const IDLE_UPDATE_MS = Number(process.env.MAILAPP_IDLE_UPDATE_MS) || 15 * 60 * 1000;
function idleLongEnough() {
  return new Promise((resolve) => {
    const req = require('http').get({ host: '127.0.0.1', port, path: '/api/idle', timeout: 3000 }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body).idleMs >= IDLE_UPDATE_MS);
        } catch {
          resolve(false);
        }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

// 初回起動(まだ node_modules が無い)なら、必要な部品を取り込む。
// 以前のバッチにはあった確認で、Node 化のときに抜けていた
function ensureDeps() {
  if (fs.existsSync(path.join(root, 'node_modules'))) return;
  console.log('初回起動の準備をしています(1分ほどかかります)…');
  const r = spawnSync('npm', ['install', '--no-fund', '--no-audit'], {
    cwd: root,
    stdio: 'inherit',
    shell: true,
  });
  if (r.status !== 0 || !fs.existsSync(path.join(root, 'node_modules'))) {
    console.log('必要な部品を取り込めませんでした。ネットワークを確認してから、もう一度お試しください。');
    process.exit(1);
  }
}

// LAN モード(iPad などから使う)。暗証番号(PIN)が要る
async function prepareLan() {
  process.env.HOST = '0.0.0.0';
  const pinPath = path.join(root, 'lan-pin.txt');
  let pin = '';
  try {
    pin = fs.readFileSync(pinPath, 'utf8').split(/\r?\n/)[0].trim();
  } catch {}
  if (!pin) {
    if (!process.stdin.isTTY) {
      console.log('LANモードには暗証番号(PIN)が必要ですが、まだ決まっていません。');
      console.log('MailApp-LAN.bat を直接実行して PIN を決めてから、もう一度お試しください。');
      process.exit(1);
    }
    pin = await ask('他の端末から接続するときの暗証番号(PIN)を決めてください(例: 1234): ');
    pin = pin.trim();
    if (!pin) {
      console.log('PIN が入力されなかったので終了します。');
      process.exit(1);
    }
    fs.writeFileSync(pinPath, pin + '\n');
    console.log('lan-pin.txt に保存しました。次回からは聞かれません。');
  }
  process.env.LAN_PIN = pin;
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (answer) => {
    rl.close();
    resolve(answer);
  }));
}

// ---- 起動口が二つ同時に走らないようにする ----
// アイコンを押してから画面が出るまでには、更新の確認などで数秒〜数十秒かかる。そのあいだにもう一度
// アイコンを押すと、本体がまだ応答していないので二つ目の起動口も「動いていない」と判断して起動を始め、
// 窓が二つ開いていた(二つ目の本体は「ポートが使用中」で終わるが、その前に窓を開く)。
// 起動を始める前に控え(mailapp-starting.lock)を取り、先に起動を始めた起動口がいれば、
// 二つ目は起動せずに本体が立ち上がるのを待つ
const startingLock = path.join(root, 'mailapp-starting.lock');
const STARTING_MS = 5 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function pidAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}
// 起動の途中の別の起動口(控えが新しく、その処理が生きている)
function otherStarting() {
  try {
    const l = JSON.parse(fs.readFileSync(startingLock, 'utf8'));
    return Date.now() - (l.at || 0) < STARTING_MS && pidAlive(Number(l.pid));
  } catch {
    return false;
  }
}
// 動いている監視役(本体を立ち上げ直している最中かもしれない)
function otherSupervisor() {
  try {
    return pidAlive(Number(fs.readFileSync(path.join(root, 'mailapp-supervisor.pid'), 'utf8').trim()));
  } catch {
    return false;
  }
}
// 控えを取る(取れたら true)。「無ければ作る」で取るので、同時に走っても取れるのは一つ
function claimStarting() {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(startingLock, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') return true; // 控えを書けない環境では、起動を止めない
      if (otherStarting()) return false;
      try {
        fs.rmSync(startingLock, { force: true }); // 古い控え(前回の起動の残り)は片付けて取り直す
      } catch {}
    }
  }
  return !otherStarting();
}
function releaseStarting() {
  try {
    if (JSON.parse(fs.readFileSync(startingLock, 'utf8')).pid === process.pid) fs.rmSync(startingLock, { force: true });
  } catch {}
}
process.on('exit', releaseStarting);
// 別の起動口が本体を立ち上げるのを待つ。立ち上がったら true。
// 待っても立ち上がらなければ false(控えが残っていただけ等。その場合はこちらで起動する = 起動できなくなることはない)
async function waitForOtherLauncher() {
  const limit = otherStarting() ? 3 * 60 * 1000 : otherSupervisor() ? 30 * 1000 : 0;
  if (!limit) return false;
  console.log('別の起動口が起動の途中です。立ち上がるのを待ちます…');
  const t0 = Date.now();
  while (Date.now() - t0 < limit) {
    if (await isRunning()) return true;
    if (!otherStarting() && !otherSupervisor()) return isRunning();
    await sleep(700);
  }
  return isRunning();
}

(async () => {
  let running = await isRunning();
  if (!running) running = await waitForOtherLauncher();
  // 控えを取れなかった = ほぼ同時にもう一つの起動口が起動を始めた。そちらに任せて待つ
  if (!running && !claimStarting()) running = await waitForOtherLauncher();
  if (running) {
    // 裏で動いている監視役に「いま更新して」と頼み、新しい版で立ち上がってから画面を開く
    // (そうしないと「立ち上げ直したのに版が変わらない」ように見える)
    // 画面が開いているかは、更新を頼む前に確かめる(更新で本体が立ち上げ直されると、しばらく分からなくなる)
    const hadWindow = await hasOpenWindow(port);
    const r = await updateRunningApp({ port, log: console.log });
    if (r === 'updated') console.log('新しい版に更新しました。');
    else if (r === 'failed') console.log('更新できませんでした(理由は設定画面の「同期の状況」に出ます)。');
    else if (r === 'unsupported') console.log('監視役が古いため更新できません。MailApp-Stop.bat で止めてから起動し直してください。');
    if (hadWindow) {
      await windowAlreadyOpen(port); // 開いている画面に、前面へ出るよう頼む
      console.log('すでに画面が開いています(その画面を使ってください。新しい窓は開きません)');
      setTimeout(() => process.exit(0), 200);
      return;
    }
    console.log(`すでに起動しています → ${url} を開きます`);
    // (更新を待っているあいだに窓が開いたかもしれないので、開く側でもう一度確かめる)
    openBrowser(url, { who: 'second-launch' });
    setTimeout(() => process.exit(0), 500); // ブラウザの起動を投げ切ってから終了
    return;
  }
  update();
  ensureDeps();
  if (lan) await prepareLan();
  supervise();
})();

// 本体を子プロセスとして起動し、不意に落ちたら自動で立ち上げ直す。
// 意図的な停止(終了コード0)や外部からの停止(シグナル)ではそのまま終わる。
//
// 自分の PID を mailapp-supervisor.pid に書いておき、MailApp-Stop.bat は
// このファイルを消してから止める。Windows では taskkill による停止と
// 本体のクラッシュが終了コードで見分けられないため、ファイルの有無を
// 「停止の意思表示」として使う(ファイルが無ければ立ち上げ直さない)
function supervise() {
  const { spawn } = require('child_process');
  const pidPath = path.join(root, 'mailapp-supervisor.pid');
  const stillMine = () => {
    try {
      return fs.readFileSync(pidPath, 'utf8').trim() === String(process.pid);
    } catch {
      return false;
    }
  };
  try {
    fs.writeFileSync(pidPath, String(process.pid) + '\n');
  } catch {}
  process.on('exit', () => {
    try {
      if (stillMine()) fs.rmSync(pidPath, { force: true });
    } catch {}
  });
  let recentCrashes = [];
  let child = null;
  let restartingForUpdate = false;
  let launchedOnce = false;
  const launch = () => {
    if (!stillMine()) process.exit(0); // MailApp-Stop で止められた
    child = spawn(process.execPath, [path.join(root, 'server.js')], {
      cwd: root,
      stdio: 'inherit',
      // prepareLan で設定した HOST / LAN_PIN も引き継ぐ。
      // 画面を開くのは最初の起動のときだけ。更新や異常終了のあとの立ち上げ直しでは開かない
      // (開いていた画面がそのままつなぎ直す。ここで開くと、自動更新のたびに窓が増える)
      // MAILAPP_SUPERVISOR は「画面を開くかどうかは監視役が決めている」という本体への印
      env: { ...process.env, MAILAPP_SUPERVISOR: '2', ...(launchedOnce ? { NO_BROWSER: '1' } : {}) },
    });
    launchedOnce = true;
    child.on('exit', (code, signal) => {
      if (restartingForUpdate) {
        // 深夜の自動更新: 新しい版で立ち上げ直す
        restartingForUpdate = false;
        console.log('更新を反映するため立ち上げ直します…');
        setTimeout(launch, 1000);
        return;
      }
      if (code === 0 || signal) process.exit(code || 0);
      if (!stillMine()) process.exit(0); // 停止操作による終了は立ち上げ直さない
      const now = Date.now();
      recentCrashes = recentCrashes.filter((ts) => now - ts < 10 * 60 * 1000);
      recentCrashes.push(now);
      if (recentCrashes.length > 5) {
        console.log('短時間に何度も停止したため、自動での立ち上げ直しをやめます。');
        process.exit(1);
      }
      console.log('アプリが停止しました。3秒後に立ち上げ直します…');
      setTimeout(launch, 3000);
    });
  };
  launch();
  // 本体が応答を始めたら、起動の途中の控えを外す(以後は「動いている」ことが本体の応答で分かる)
  const lockTimer = setInterval(async () => {
    if (await isRunning()) {
      releaseStarting();
      clearInterval(lockTimer);
    }
  }, 1000);
  setTimeout(() => {
    releaseStarting();
    clearInterval(lockTimer);
  }, STARTING_MS).unref();

  // 実行中の更新確認(起動直後は起動時の更新が済んでいるので、少し待ってから)
  writeUpdateStatus({ available: null, error: '', checkedAt: 0, startedAt: Date.now() }); // まだ確認していない
  // インストーラーでの入れ直しのあとの起動なら、うまくいったかを記録する(設定画面の「同期の状況」に出る)
  const prevInst = readUpdateStatus().installer;
  if (prevInst && (prevInst.state === 'installing' || prevInst.state === 'downloading')) {
    const ok = inst.compareVersions(readVersion(), prevInst.version) >= 0;
    writeUpdateStatus({
      installer: { ...prevInst, state: ok ? 'done' : 'failed', doneAt: Date.now(), error: ok ? '' : '入れ直しのあとも版が変わっていません' },
    });
  }
  let checking = false;
  const check = async () => {
    if (!stillMine() || restartingForUpdate || checking) return;
    checking = true;
    try {
      let { available, availableVersion, error } = updateAvailable();
      let via = 'git';
      // git で確かめられない PC(.git が無い・git の確認に失敗)は、公開されているインストーラーの版で確かめる
      const hasGit = fs.existsSync(path.join(root, '.git'));
      if (available !== true && !process.env.NO_UPDATE && (available === null || !hasGit)) {
        const c = await inst.check(root, readVersion());
        if (c.supported && c.available) {
          available = true;
          availableVersion = c.version;
          error = '';
          via = 'installer';
        } else if (c.supported && !hasGit) {
          available = c.available;
          error = c.error || '';
          via = 'installer';
        }
      }
      writeUpdateStatus({ available, availableVersion: availableVersion || '', error: error || '', checkedAt: Date.now(), via });
      if (!available) return;
      // 深夜か、画面を閉じて放置しているときだけ取り込む(使っている最中に止めない)
      if (!inUpdateHours() && !(await idleLongEnough())) return;
      if (!stillMine() || restartingForUpdate) return;
      await applyUpdate();
    } finally {
      checking = false;
    }
  };
  const applyUpdate = async () => {
    if (!update()) {
      // git では取り込めなかった。インストーラーで入れ直せる PC ならそちらで更新する
      // (できなければ次回また試す)
      if ((readUpdateStatus().startup || {}).result !== 'uptodate') await installerUpdate({ manual: false });
      return;
    }
    writeUpdateStatus({ available: false, availableVersion: '', appliedAt: Date.now() });
    restartingForUpdate = true;
    if (child && child.exitCode === null) child.kill();
    else launch();
  };
  setTimeout(check, Math.min(UPDATE_CHECK_MS, 10 * 60 * 1000));
  setInterval(check, UPDATE_CHECK_MS);
  // 新しい版があると分かっている間は、放置に入ったら早めに(1分ごとに見て)取り込む
  setInterval(() => {
    let st = {};
    try {
      st = JSON.parse(fs.readFileSync(updateStatusPath, 'utf8'));
    } catch {}
    if (st.available === true) check();
  }, Math.min(UPDATE_CHECK_MS, 60 * 1000));

  // 画面の「今すぐ更新」: 本体が mailapp-update-request を置いたら、時間帯に関係なく
  // すぐ更新して立ち上げ直す(新しい版が無ければ確認結果だけ記録する)
  const requestPath = path.join(root, 'mailapp-update-request');
  let handlingRequest = false;
  setInterval(async () => {
    if (!fs.existsSync(requestPath) || !stillMine() || restartingForUpdate || handlingRequest) return;
    handlingRequest = true;
    try {
      try {
        fs.rmSync(requestPath, { force: true });
      } catch {}
      console.log('画面からの指示で更新を確認します…');
      const updated = update();
      let startup = readUpdateStatus().startup || {};
      if (!updated && startup.result !== 'uptodate') {
        // git では更新できない(.git が無い・取り込みに失敗)。インストーラーで入れ直す
        const r = await installerUpdate({ manual: true });
        if (r.result === 'installing') startup = { at: Date.now(), result: 'installing', from: r.from, version: r.version };
        else if (r.result === 'uptodate') startup = { at: Date.now(), result: 'uptodate', version: r.version };
        else if (r.result === 'failed') startup = { at: Date.now(), result: 'failed', error: r.error, version: readVersion() };
        // それ以外(インストーラーで入れた PC ではない等)は git の結果のまま
      }
      // manual: true が付いたものが「画面からの依頼の最終結果」(画面と起動側はこれを待つ)
      writeUpdateStatus({ startup: { ...startup, manual: true }, available: false, availableVersion: '', checkedAt: Date.now() });
      if (!updated) return;
      writeUpdateStatus({ appliedAt: Date.now() });
      restartingForUpdate = true;
      if (child && child.exitCode === null) child.kill();
      else launch();
    } finally {
      handlingRequest = false;
    }
  }, 5000);
}
