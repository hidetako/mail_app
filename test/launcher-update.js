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
    const m = line.match(/^ ?[MA]M? (.+)$/);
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
  console.log('== 起動しっぱなしのPCが深夜に新しい版へ更新される ==');
  const sup = spawn(process.execPath, [path.join(app, 'scripts', 'start.js')], {
    cwd: app,
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR: dataDir,
      HOME: tmp,
      NO_BROWSER: '1',
      SYNC_DISABLED: '1',
      NO_UPDATE: '',
      MAILAPP_UPDATE_CHECK_MS: '2000', // 2秒ごとに確認
      MAILAPP_UPDATE_HOURS: '0-24', // いつでも取り込んでよい
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  sup.stdout.on('data', (d) => (log += d));
  sup.stderr.on('data', (d) => (log += d));
  try {
    let v0 = null;
    for (let i = 0; i < 60 && !v0; i++) {
      await sleep(1000);
      v0 = await version();
    }
    assert(Boolean(v0), `起動スクリプト経由で本体が起動する (v${v0})`);
    const statusPath = path.join(app, 'mailapp-update.json');
    await sleep(3000);
    let st = null;
    try {
      st = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    } catch {}
    assert(st && st.available === false && st.checkedAt > 0, '新しい版が無いときは「最新版」と記録される');
    assert(st.startup && st.startup.result === 'uptodate' && st.startup.at > 0, `起動時の更新確認の結果が記録される (実際: ${JSON.stringify(st.startup)})`);

    // 画面の「今すぐ更新」(新しい版が無い場合): 確認だけ行い manual として記録される
    fs.writeFileSync(path.join(app, 'mailapp-update-request'), String(Date.now()));
    await sleep(7000);
    try {
      st = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    } catch {}
    assert(st && st.startup?.manual === true && !fs.existsSync(path.join(app, 'mailapp-update-request')), `「今すぐ更新」の依頼を処理して記録する (実際: ${JSON.stringify(st?.startup)})`);

    // 配布元に新しい版(バージョンを上げただけ)を置く
    const pkgPath = path.join(work, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const newVersion = pkg.version.replace(/\d+$/, (n) => String(Number(n) + 1)) + '-test';
    pkg.version = newVersion;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
    git(work, ['commit', '-qam', 'test: bump version']);
    git(work, ['push', '-q', 'origin', branch]);

    let v1 = v0;
    for (let i = 0; i < 40 && v1 !== newVersion; i++) {
      await sleep(1000);
      v1 = (await version()) || v1;
    }
    assert(v1 === newVersion, `新しい版を取り込んで本体が立ち上げ直される (v${v0} → v${v1})`);
    try {
      st = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    } catch {}
    assert(st && st.appliedAt > 0 && st.available === false, '更新を取り込んだ時刻が記録される');
    assert(st.startup && st.startup.result === 'updated' && st.startup.from && st.startup.version === newVersion, `深夜の更新も「v○→v○ に更新」として記録される (実際: ${JSON.stringify(st.startup)})`);
    assert(log.includes('更新を反映するため立ち上げ直します'), '立ち上げ直しの記録が残る');
  } finally {
    // MailApp-Stop と同じ手順で止める(pidファイルを消してから)
    try {
      fs.rmSync(path.join(app, 'mailapp-supervisor.pid'), { force: true });
    } catch {}
    sup.kill();
    // 本体(孫プロセス)は起動パスで探して止める
    for (let i = 0; i < 10 && (await version()); i++) {
      try {
        execFileSync('pkill', ['-f', path.join(app, 'server.js')]);
      } catch {}
      await sleep(500);
    }
    if (failures || process.env.DEBUG_LOG) console.log(log.split('\n').slice(-30).join('\n'));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n結果: 失敗 ${failures}`);
  process.exit(failures ? 1 : 0);
})();
