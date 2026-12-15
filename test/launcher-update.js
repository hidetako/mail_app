// 起動しっぱなしでも新しい版を取り込んで立ち上げ直すこと(scripts/start.js)の確認。
// このリポジトリを「配布元」に見立てた bare リポジトリを作り、そこから取った複製で
// 起動スクリプトを動かし、配布元に新しい版を置いたら本体のバージョンが変わるのを見る。
// 使い方: node test/launcher-update.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 3977;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mailapp-upd-'));
const git = (cwd, args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const assert = (ok, msg) => {
  console.log(`  ${ok ? '✅' : '❌'} ${msg}`);
  if (!ok) failures++;
};

async function version() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/config`);
    return (await r.json()).version;
  } catch {
    return null;
  }
}

(async () => {
  const bare = path.join(tmp, 'origin.git');
  const app = path.join(tmp, 'app');
  const work = path.join(tmp, 'work');
  git(tmp, ['clone', '-q', '--bare', ROOT, bare]);
  git(tmp, ['clone', '-q', bare, app]);
  git(tmp, ['clone', '-q', bare, work]);
  const branch = git(app, ['rev-parse', '--abbrev-ref', 'HEAD']);
  // 部品は本体のものを使い回す(取り直すと時間がかかる)
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(app, 'node_modules'), 'junction');
  // まだコミットしていない手元の変更も試せるように、変更中のファイルは複製へ写す
  for (const line of git(ROOT, ['status', '--porcelain']).split('\n')) {
    const m = line.match(/^(?: ?[MA]M?|\?\?) (.+)$/); // 変更したファイルと、まだ追加していない新しいファイル
    if (!m) continue;
    const rel = m[1];
    if (rel === 'package.json' || rel === 'package-lock.json') continue;
    if (!fs.existsSync(path.join(ROOT, rel))) continue;
    fs.mkdirSync(path.dirname(path.join(app, rel)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), path.join(app, rel));
  }
  for (const cwd of [work]) {
    git(cwd, ['config', 'user.email', 'test@example.com']);
    git(cwd, ['config', 'user.name', 'test']);
  }
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir);
  // 更新用トークンが保存されていても、取得は今までどおり動く(github.com あての取得にだけ付く)
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ accounts: [], updateToken: 'github_pat_test' }));
  const statusPath = path.join(app, 'mailapp-update.json');
  const readStatus = () => {
    try {
      return JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    } catch {
      return null;
    }
  };
  const baseEnv = {
    ...process.env,
    PORT: String(PORT),
    DATA_DIR: dataDir,
    HOME: tmp,
    NO_BROWSER: '1',
    SYNC_DISABLED: '1',
    NO_UPDATE: '',
    MAILAPP_UPDATE_CHECK_MS: '2000', // 2秒ごとに確認
  };
  // 配布元に新しい版(バージョンを上げただけ)を置く
  const pkgPath = path.join(work, 'package.json');
  const pushBump = () => {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const m = pkg.version.match(/^(.*?)(\d+)(-test)?$/);
    pkg.version = `${m[1]}${Number(m[2]) + 1}-test`;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
    git(work, ['commit', '-qam', 'test: bump version']);
    git(work, ['push', '-q', 'origin', branch]);
    return pkg.version;
  };
  const uiRequest = () => fetch(`http://127.0.0.1:${PORT}/api/drafts`).then((r) => r.json()).catch(() => null); // 画面からの操作に相当
  const startSupervisor = (hours, idleMs = 20 * 1000, extraEnv = {}) => {
    const sup = spawn(process.execPath, [path.join(app, 'scripts', 'start.js')], {
      cwd: app,
      env: { ...baseEnv, MAILAPP_UPDATE_HOURS: hours, MAILAPP_IDLE_UPDATE_MS: String(idleMs), ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    sup.log = '';
    sup.stdout.on('data', (d) => (sup.log += d));
    sup.stderr.on('data', (d) => (sup.log += d));
    return sup;
  };
  const stopSupervisor = async (sup) => {
    // MailApp-Stop と同じ手順で止める(pidファイルを消してから)
    try {
      fs.rmSync(path.join(app, 'mailapp-supervisor.pid'), { force: true });
    } catch {}
    sup.kill();
    // 本体(孫プロセス)は起動パスで探して止める
    // (応答の有無だけで判断しない。立ち上げ直しの直後は問い合わせが 1 回失敗することがあり、
    //  止まったと見誤ると本体が残って次の場面の起動を邪魔する)
    for (let i = 0; i < 10; i++) {
      try {
        execFileSync('pkill', ['-f', path.join(app, 'server.js')]);
      } catch {}
      await sleep(500);
      if (!(await version()) && !(await version())) break;
    }
    await sleep(500);
  };
  const waitVersion = async (want, tries = 40) => {
    let v = null;
    for (let i = 0; i < tries && v !== want; i++) {
      await sleep(1000);
      v = (await version()) || v;
    }
    return v;
  };
  const logs = [];
  console.log('== 新しい版があっても深夜以外は取り込まず、アイコンの押し直し(open-window)で更新される ==');
  let sup = startSupervisor('25-25'); // 自動では決して取り込まない時間帯
  try {
    let v0 = null;
    for (let i = 0; i < 60 && !v0; i++) {
      await sleep(1000);
      v0 = await version();
    }
    assert(Boolean(v0), `起動スクリプト経由で本体が起動する (v${v0})`);
    await sleep(3000);
    let st = readStatus();
    assert(st && st.available === false && st.checkedAt > 0, '新しい版が無いときは「最新版」と記録される');
    assert(st.startup && st.startup.result === 'uptodate' && st.startup.at > 0, `起動時の更新確認の結果が記録される (実際: ${JSON.stringify(st.startup)})`);

    // 画面の「今すぐ更新」(新しい版が無い場合): 確認だけ行い manual として記録される
    fs.writeFileSync(path.join(app, 'mailapp-update-request'), String(Date.now()));
    await sleep(7000);
    st = readStatus();
    assert(st && st.startup?.manual === true && !fs.existsSync(path.join(app, 'mailapp-update-request')), `「今すぐ更新」の依頼を処理して記録する (実際: ${JSON.stringify(st?.startup)})`);

    await uiRequest(); // 画面を使っている最中
    const newVersion = pushBump();
    for (let i = 0; i < 15 && readStatus()?.available !== true; i++) await sleep(1000);
    st = readStatus();
    assert(st?.available === true && st.availableVersion === newVersion, `新しい版があることと、その版数が記録される (実際: ${JSON.stringify({ available: st?.available, availableVersion: st?.availableVersion })})`);
    await uiRequest();
    await sleep(3000);
    assert((await version()) === v0, '使っている最中(深夜以外)は勝手に取り込まない');

    // アイコンの押し直し: open-window.js は先に画面を開き、更新は裏で監視役に頼むだけ(待たない)。
    // 新しい版が入れば本体が立ち上げ直される(開いた画面は自分で読み込み直す)
    fs.writeFileSync(path.join(app, 'mailapp-click.stamp'), 'x'); // MailApp-App.vbs が作る「押した」控え
    const tOw = Date.now();
    // (Windows と同じく、窓の有無は窓の一覧で確かめる想定。ここでは「窓は無い」と答えを与える。
    //  Windows 以外では、立ち上げ直した直後は開いている画面の合図がそろうまで待つため、時間を測れない)
    const ow = execFileSync(process.execPath, [path.join(app, 'scripts', 'open-window.js')], {
      cwd: app,
      env: { ...baseEnv, MAILAPP_FAKE_OS_WINDOWS: '0' },
      encoding: 'utf8',
      timeout: 120 * 1000,
    });
    const owMs = Date.now() - tOw;
    assert(owMs < 4000 && ow.includes('すでに起動しています') && ow.includes('更新の確認を裏で頼みました') && (await version()) === v0,
      `open-window は更新を待たずにすぐ画面を開き、更新は裏で頼む (${owMs}ms / 出力: ${ow.trim().split('\n').join(' / ')})`);
    assert(!fs.existsSync(path.join(app, 'mailapp-click.stamp')), '画面を開き終えたら「押した」控えを消す(次に押されたときは待たせない)');
    const vAfterOw = await waitVersion(newVersion, 60);
    assert(vAfterOw === newVersion, `裏で頼んだ更新で、少しして新しい版で動く (v${v0} → v${vAfterOw})`);
    st = readStatus();
    assert(st?.startup?.result === 'updated' && st.startup.manual === true && st.available === false && !st.availableVersion, `手動更新の結果が記録され「新しい版あり」が消える (実際: ${JSON.stringify(st?.startup)})`);

    // すでに最新なら open-window はすぐ画面を開く
    const ow2 = execFileSync(process.execPath, [path.join(app, 'scripts', 'open-window.js')], {
      cwd: app,
      env: baseEnv,
      encoding: 'utf8',
      timeout: 60 * 1000,
    });
    assert(!ow2.includes('裏で頼みました') && ow2.includes('すでに起動しています'), '最新版と分かっていれば、更新は頼まずに画面を開くだけ');

    // 画面を閉じて放置(テストでは20秒操作なし)すれば、深夜を待たずに取り込む
    const idleVersion = pushBump();
    const vIdle = await waitVersion(idleVersion, 60);
    assert(vIdle === idleVersion, `画面を閉じて放置していれば深夜を待たずに取り込む (v${newVersion} → v${vIdle})`);
    st = readStatus();
    assert(st?.startup?.result === 'updated' && st.startup.version === idleVersion && !st.startup.manual, `放置中の更新も記録される (実際: ${JSON.stringify(st?.startup)})`);

    // 画面が開いているときは、アイコンを押し直しても新しい窓を開かない(その画面に前面へ出るよう頼む)
    await fetch(`http://127.0.0.1:${PORT}/api/presence`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'win-test', since: 0 }) });
    const owOpen = execFileSync(process.execPath, [path.join(app, 'scripts', 'open-window.js')], { cwd: app, env: baseEnv, encoding: 'utf8', timeout: 60 * 1000 });
    const ping = await fetch(`http://127.0.0.1:${PORT}/api/presence`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'win-test', since: 0 }) }).then((r) => r.json());
    assert(/すでに画面が開いています/.test(owOpen) && !/画面を開きました/.test(owOpen) && ping.focus > 0, `画面が開いていれば新しい窓を開かず、その画面に前面へ出るよう頼む (出力: ${owOpen.trim().split('\n').pop()})`);
    // 画面が開いたまま新しい版が出たとき: アイコンの押し直しで更新して立ち上げ直しても、新しい窓は開かない
    // (立ち上げ直しの直後は「開いている画面」の記録が空になる。以前はそこで窓が無いと判断して二重に開いていた)
    await uiRequest(); // 使っている最中(放置による自動更新はまだ走らない)
    const dupVersion = pushBump();
    for (let i = 0; i < 20 && readStatus()?.available !== true; i++) await sleep(500); // (1 時間ごとの確認に相当: 新しい版があると記録される)
    const owDup = execFileSync(process.execPath, [path.join(app, 'scripts', 'open-window.js')], { cwd: app, env: baseEnv, encoding: 'utf8', timeout: 120 * 1000 });
    // 前面に出すよう頼まれたことは、立ち上げ直しの前の本体が受け取っている
    const pingDup = await fetch(`http://127.0.0.1:${PORT}/api/presence`, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify({ id: 'win-test', since: 0 }) })
      .then((r) => r.json())
      .catch(() => ({}));
    const vDup = await waitVersion(dupVersion, 60);
    assert(vDup === dupVersion && /すでに画面が開いています/.test(owDup) && /裏で頼みました/.test(owDup) && !/すでに起動しています/.test(owDup) && pingDup.focus > 0,
      `画面が開いたまま新しい版が出ても、新しい窓は開かず前面に出すだけ。更新は裏で入る (v${vDup} / 出力: ${owDup.trim().split('\n').join(' / ')})`);
    // 立ち上げ直したあとも、開いていた画面はそのまま(合図を送り直せば数えられる)
    for (let i = 0; i < 10; i++) {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/presence`, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify({ id: 'win-test', since: 0 }) })
        .then((x) => x.json())
        .catch(() => ({}));
      if (r.ok) break;
      await sleep(500);
    }
    await fetch(`http://127.0.0.1:${PORT}/api/presence/win-test/close`, { method: 'POST' });
    const owClosed = execFileSync(process.execPath, [path.join(app, 'scripts', 'open-window.js')], { cwd: app, env: baseEnv, encoding: 'utf8', timeout: 60 * 1000 });
    assert(/すでに起動しています/.test(owClosed) && !/すでに画面が開いています/.test(owClosed), '画面を閉じた後は従来どおり画面を開く');

    // Windows では窓の有無を Windows 自身に聞く(ここでは答えを与えて確かめる)。最小化などで画面からの合図が
    // 途切れていても、窓があれば二つ目を開かない。逆に窓が無ければ、合図が残っていても開く
    const owOs1 = execFileSync(process.execPath, [path.join(app, 'scripts', 'open-window.js')], { cwd: app, env: { ...baseEnv, MAILAPP_FAKE_OS_WINDOWS: '1' }, encoding: 'utf8', timeout: 60 * 1000 });
    assert(/すでに画面が開いています/.test(owOs1) && !/すでに起動しています/.test(owOs1), '画面からの合図が無くても、窓が開いていると分かれば二つ目を開かない');
    // (本体の立ち上げ直しのあとは、前の本体とのつなぎっぱなしの接続が切れていることがあるので、失敗したらつなぎ直す)
    const post = async (p, body) => {
      for (let i = 0; i < 6; i++) {
        try {
          return await fetch(`http://127.0.0.1:${PORT}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify(body || {}) }).then((r) => r.json());
        } catch {
          await sleep(400);
        }
      }
      return null;
    };
    await post('/api/presence', { id: 'win-stale', since: 0 });
    const owOs0 = execFileSync(process.execPath, [path.join(app, 'scripts', 'open-window.js')], { cwd: app, env: { ...baseEnv, MAILAPP_FAKE_OS_WINDOWS: '0' }, encoding: 'utf8', timeout: 60 * 1000 });
    assert(/すでに起動しています/.test(owOs0) && !/すでに画面が開いています/.test(owOs0), '窓が無いと分かれば、合図が残っていても(ほかの端末の画面など)開く');
    await post('/api/presence/win-stale/close');

    // 監視役がいない(pid ファイルが無い)ときは待たずに画面を開く
    const pidBackup = fs.readFileSync(path.join(app, 'mailapp-supervisor.pid'), 'utf8');
    fs.rmSync(path.join(app, 'mailapp-supervisor.pid'));
    const t = Date.now();
    const ow3 = execFileSync(process.execPath, [path.join(app, 'scripts', 'open-window.js')], {
      cwd: app,
      env: baseEnv,
      encoding: 'utf8',
      timeout: 60 * 1000,
    });
    fs.writeFileSync(path.join(app, 'mailapp-supervisor.pid'), pidBackup);
    assert(Date.now() - t < 5000 && ow3.includes('すでに起動しています') && !fs.existsSync(path.join(app, 'mailapp-update-request')), '監視役がいなければ待たずに画面を開く');
  } finally {
    logs.push(sup.log);
    await stopSupervisor(sup);
  }

  console.log('== 起動しっぱなしのPCが深夜に新しい版へ更新される ==');
  // (画面を開こうとした回数を記録する。自動更新の立ち上げ直しで窓が増えないことを確かめるため)
  const openLog = path.join(tmp, 'open.log');
  const opens = () => (fs.existsSync(openLog) ? fs.readFileSync(openLog, 'utf8').split('\n').filter(Boolean).length : 0);
  sup = startSupervisor('0-24', 60 * 60 * 1000, { NO_BROWSER: '', MAILAPP_OPEN_LOG: openLog }); // いつでも取り込んでよい(放置判定は効かせない)
  try {
    let v0 = null;
    for (let i = 0; i < 60 && !v0; i++) {
      await sleep(1000);
      v0 = await version();
    }
    assert(Boolean(v0), `2回目の起動も本体が起動する (v${v0})`);
    await sleep(3000);
    const newVersion = pushBump();
    const v1 = await waitVersion(newVersion);
    assert(v1 === newVersion, `新しい版を取り込んで本体が立ち上げ直される (v${v0} → v${v1})`);
    const st = readStatus();
    assert(st && st.appliedAt > 0 && st.available === false, '更新を取り込んだ時刻が記録される');
    assert(st.startup && st.startup.result === 'updated' && st.startup.from && st.startup.version === newVersion, `深夜の更新も「v○→v○ に更新」として記録される (実際: ${JSON.stringify(st.startup)})`);
    assert(sup.log.includes('更新を反映するため立ち上げ直します'), '立ち上げ直しの記録が残る');
    assert(opens() === 1, `画面を開くのは最初の起動の 1 回だけ。自動更新の立ち上げ直しでは新しい窓を開かない (開いた回数: ${opens()})`);
  } finally {
    logs.push(sup.log);
    await stopSupervisor(sup);
    if (failures || process.env.DEBUG_LOG) console.log(logs.map((l) => l.split('\n').slice(-30).join('\n')).join('\n----\n'));
  }
  console.log('== 動き続けている古い監視役が立ち上げ直しても、本体の側で窓の有無を見て二つ目を開かない ==');
  {
    const runServer = async (fakeWindows, appliedAgoMs) => {
      const log = path.join(tmp, `open-${fakeWindows}-${appliedAgoMs}.log`);
      const d = path.join(tmp, `data-${fakeWindows}-${appliedAgoMs}`);
      fs.mkdirSync(d, { recursive: true });
      if (appliedAgoMs !== null) fs.writeFileSync(path.join(app, 'mailapp-update.json'), JSON.stringify({ appliedAt: Date.now() - appliedAgoMs }));
      // (同じポートで続けて起動するので、「ほかの起動口が開いている最中」の見張りは切っておく。見張り自体は下の場面で確かめる)
      const env = { ...baseEnv, PORT: '3976', DATA_DIR: d, NO_BROWSER: '', MAILAPP_OPEN_LOG: log, MAILAPP_SUPERVISOR: '', MAILAPP_OPENING_MS: '0' }; // 古い監視役は印を付けない
      if (fakeWindows !== null) env.MAILAPP_FAKE_OS_WINDOWS = String(fakeWindows);
      const proc = spawn(process.execPath, [path.join(app, 'server.js')], { cwd: app, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      proc.stdout.on('data', (x) => (out += x));
      for (let i = 0; i < 40 && !out.includes('起動しました'); i++) await sleep(500);
      await sleep(1500);
      proc.kill();
      await sleep(800);
      return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0;
    };
    assert((await runServer(1, null)) === 0, '窓がすでに開いていれば(Windows の窓の一覧)、本体は起動時に窓を開かない');
    assert((await runServer(0, null)) === 1, '窓が無ければ、本体は起動時に窓を開く');
    if (process.platform !== 'win32') {
      assert((await runServer(null, 5000)) === 0, '窓の一覧を見られない環境では、更新を取り込んだ直後の起動なら窓を開かない');
      assert((await runServer(null, 10 * 60 * 1000)) === 1, 'ふつうの起動(更新の直後でない)なら窓を開く');
    }
  }

  console.log('== 起動の途中でアイコンを押し直しても(起動口が二つ同時に走っても)、窓は一つしか開かない ==');
  {
    const P2 = 3975;
    const d2 = path.join(tmp, 'data-double');
    fs.mkdirSync(d2, { recursive: true });
    const log2 = path.join(tmp, 'open-double.log');
    const opens2 = () => (fs.existsSync(log2) ? fs.readFileSync(log2, 'utf8').split('\n').filter(Boolean).length : 0);
    // 窓の有無は「開こうとした回数の記録」で代用する(開いた窓はそのまま開いている、という想定)
    const env2 = { ...baseEnv, PORT: String(P2), DATA_DIR: d2, NO_BROWSER: '', MAILAPP_OPEN_LOG: log2, MAILAPP_FAKE_OS_WINDOWS: 'log', MAILAPP_UPDATE_HOURS: '25-25' };
    const up2 = async () => {
      try {
        return (await (await fetch(`http://127.0.0.1:${P2}/api/version`, { headers: { Connection: 'close' } })).json()).version;
      } catch {
        return null;
      }
    };
    const launchOne = () => {
      const p = spawn(process.execPath, [path.join(app, 'scripts', 'start.js')], { cwd: app, env: env2, stdio: ['ignore', 'pipe', 'pipe'] });
      p.log = '';
      p.stdout.on('data', (x) => (p.log += x));
      p.stderr.on('data', (x) => (p.log += x));
      p.exited = false;
      p.on('exit', () => (p.exited = true));
      return p;
    };
    // アイコンの連打: 二つの起動口がほぼ同時に走る
    const a = launchOne();
    const b = launchOne();
    let v = null;
    for (let i = 0; i < 60 && !v; i++) {
      await sleep(1000);
      v = await up2();
    }
    // 二つ目の起動口は、本体が立ち上がるのを待ってから「すでに開いている」と判断して終わる
    for (let i = 0; i < 90 && !(a.exited || b.exited); i++) await sleep(1000);
    await sleep(1500);
    const waited = /別の起動口が起動の途中です/.test(a.log + b.log);
    assert(Boolean(v) && opens2() === 1, `起動口が二つ同時に走っても、窓を開くのは 1 回だけ (開いた回数: ${opens2()})`);
    assert(waited && a.exited !== b.exited, `二つ目の起動口は自分では起動せず、先の起動口が立ち上げるのを待って終わる (待った: ${waited} / 終わった数: ${Number(a.exited) + Number(b.exited)})`);
    const supPid = Number(fs.readFileSync(path.join(app, 'mailapp-supervisor.pid'), 'utf8').trim());
    const survivor = a.exited ? b : a;
    assert(supPid === survivor.pid && !fs.existsSync(path.join(app, 'mailapp-starting.lock')), '監視役の控えは先の起動口のまま(二つ目に書き換えられない)。起動の途中の控えは外れている');

    // 起動口をすり抜けて本体が二つ目として起動されても(ポートが使用中)、窓が開いていれば開かない
    const second = async (extra) => {
      const p = spawn(process.execPath, [path.join(app, 'server.js')], { cwd: app, env: { ...env2, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (x) => (out += x));
      await new Promise((r) => p.on('exit', r));
      return out;
    };
    const before = opens2();
    const out1 = await second({});
    assert(/すでに起動しています/.test(out1) && opens2() === before, `本体が二つ目として起動されても、窓が開いていれば開かない (開いた回数: ${opens2()})`);
    // 窓がまだ一覧に出ていなくても、ほかの起動口が開いた直後なら開かない(開いている最中)
    fs.rmSync(log2, { force: true });
    execFileSync(process.execPath, ['-e', "require('./lib/find-window').markWindowOpening()"], { cwd: app, env: env2 });
    await second({});
    assert(opens2() === 0, `ほかの起動口が窓を開いた直後は、まだ窓が見えなくても二つ目を開かない (開いた回数: ${opens2()})`);
    // 窓が無く、開いている最中でもなければ、従来どおり開く(開けなくなることはない)
    await second({ MAILAPP_OPENING_MS: '0' });
    assert(opens2() === 1, `窓が無ければ従来どおり開く (開いた回数: ${opens2()})`);
    // 開く処理が同時に二つ走っても、開くのは一つだけ(控えは「無ければ作る」で取る)
    fs.rmSync(log2, { force: true });
    fs.rmSync(path.join(os.tmpdir(), `mailapp-window-opening-${P2}.json`), { force: true });
    const racers = [0, 1, 2].map(
      () =>
        new Promise((r) => {
          const p = spawn(process.execPath, ['-e', "console.log(require('./lib/open-browser').openBrowser('http://x', { checked: true, who: 'race' }))"], {
            cwd: app,
            env: { ...env2, MAILAPP_FAKE_OS_WINDOWS: '0' },
            stdio: ['ignore', 'pipe', 'ignore'],
          });
          let out = '';
          p.stdout.on('data', (x) => (out += x));
          p.on('exit', () => r(out.trim()));
        })
    );
    const results = await Promise.all(racers);
    assert(opens2() === 1 && results.filter((x) => x === 'logged').length === 1 && results.filter((x) => x === 'opening').length === 2,
      `開く処理が同時に三つ走っても、開くのは一つだけ (結果: ${results.join(', ')})`);
    // 開いた画面が読み込まれて合図を送ってきたら、「開いている最中」の控えは外れる
    // (外れないと、窓を閉じてすぐアイコンを押したとき、控えの期限が切れるまで 15 秒待たされる)
    const stampFile = path.join(os.tmpdir(), `mailapp-window-opening-${P2}.json`);
    execFileSync(process.execPath, ['-e', "require('./lib/find-window').markWindowOpening()"], { cwd: app, env: env2 });
    const second2 = await (async () => {
      const p = spawn(process.execPath, [path.join(app, 'server.js')], { cwd: app, env: { ...env2, MAILAPP_OPEN_LOG: path.join(tmp, 'open-ping.log'), MAILAPP_FAKE_OS_WINDOWS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (x) => (out += x));
      await new Promise((r) => p.on('exit', r));
      return out;
    })();
    const stampBefore = fs.existsSync(stampFile);
    await fetch(`http://127.0.0.1:${P2}/api/presence`, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify({ id: 'win-new', since: 0 }) });
    assert(/すでに起動しています/.test(second2) && stampBefore && !fs.existsSync(stampFile),
      '開いた画面が読み込まれて合図を送ってきたら、「開いている最中」の控えが外れる(窓を閉じてすぐ押しても待たされない)');
    // 合図を待たずに、メインの画面が読み込みを始めた時点で外れる(合図の前に窓が閉じられても、次に押したとき待たされない)。
    // 別ウィンドウ(作成・メール表示)の読み込みでは外さない
    execFileSync(process.execPath, ['-e', "require('./lib/find-window').markWindowOpening()"], { cwd: app, env: env2 });
    await fetch(`http://127.0.0.1:${P2}/?standalone=compose`, { headers: { Connection: 'close' } }).then((r) => r.text());
    const keptForSub = fs.existsSync(stampFile);
    await fetch(`http://127.0.0.1:${P2}/`, { headers: { Connection: 'close' } }).then((r) => r.text());
    assert(keptForSub && !fs.existsSync(stampFile),
      `メインの画面が読み込みを始めたら、合図を待たずに「開いている最中」の控えが外れる(別ウィンドウでは外さない: ${keptForSub})`);
    const wlog = fs.existsSync(path.join(app, 'mailapp-window.log')) ? fs.readFileSync(path.join(app, 'mailapp-window.log'), 'utf8') : '';
    assert(/server-start[^\n]*開いた/.test(wlog) && /port-in-use[^\n]*開かない/.test(wlog), '窓を開いた・開かなかった判断が記録に残る(mailapp-window.log)');
    logs.push(a.log, b.log);
    try {
      fs.rmSync(path.join(app, 'mailapp-supervisor.pid'), { force: true });
    } catch {}
    survivor.kill();
    for (let i = 0; i < 10; i++) {
      try {
        execFileSync('pkill', ['-f', path.join(app, 'server.js')]);
      } catch {}
      await sleep(500);
      if (!(await up2())) break;
    }
    if (failures) console.log(`${a.log}\n----\n${b.log}\n----\n${wlog}`);
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n結果: 失敗 ${failures}`);
  process.exit(failures ? 1 : 0);
})();
