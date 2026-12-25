// 通常の更新(git)ができない PC でも、アプリ内の「更新」だけで新しい版になること(lib/installer-update.js と
// scripts/start.js のつなぎ)の確認。
// 自動更新の部品(.git)が無い複製を「古い PC」に見立てて起動し、手元の HTTP サーバーを「GitHub のリリース」に、
// 小さなスクリプトを「インストーラー」に見立てる(実物の Windows での確認は test/installer-selfupdate.ps1)。
// 使い方: node test/installer-update.js
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const inst = require('../lib/installer-update');

const ROOT = path.join(__dirname, '..');
const PORT = 3978;
const REL_PORT = 3979;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mailapp-inst-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const assert = (ok, msg) => {
  console.log(`  ${ok ? '✅' : '❌'} ${msg}`);
  if (!ok) failures++;
};
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function version() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/version`);
    return (await r.json()).version;
  } catch {
    return null;
  }
}
async function waitFor(fn, tries = 60, ms = 1000) {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(ms);
  }
  return null;
}

(async () => {
  const realVersion = require(path.join(ROOT, 'package.json')).version;
  // ---- 「GitHub のリリース」役: 情報(json)とインストーラー(exe)を返す。転送(302)も本番と同じく挟む ----
  const payload = Buffer.from(`fake installer ${realVersion} ${'x'.repeat(5000)}`);
  const release = { manifest: { version: realVersion, size: payload.length, sha256: crypto.createHash('sha256').update(payload).digest('hex') }, payload, hits: { manifest: 0, exe: 0 } };
  const relServer = http.createServer((req, res) => {
    if (req.url === '/latest/MailApp-Setup.json') {
      res.writeHead(302, { Location: '/asset/MailApp-Setup.json' });
      return res.end();
    }
    if (req.url === '/asset/MailApp-Setup.json') {
      release.hits.manifest++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(release.manifest));
    }
    if (req.url === '/latest/MailApp-Setup.exe') {
      res.writeHead(302, { Location: '/asset/MailApp-Setup.exe' });
      return res.end();
    }
    if (req.url === '/asset/MailApp-Setup.exe') {
      release.hits.exe++;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return res.end(release.payload);
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((r) => relServer.listen(REL_PORT, '127.0.0.1', r));
  const manifestUrl = `http://127.0.0.1:${REL_PORT}/latest/MailApp-Setup.json`;
  const installerUrl = `http://127.0.0.1:${REL_PORT}/latest/MailApp-Setup.exe`;

  console.log('== 部品: 版の比較・情報の読み取り・中身の確認 ==');
  assert(inst.compareVersions('1.14.62', '1.14.9') > 0 && inst.compareVersions('1.14.100', '1.14.99') > 0 && inst.compareVersions('1.14.62', '1.14.62') === 0 && inst.compareVersions('0.0.1', '1.0.0') < 0, '版は数字として比べる(1.14.62 は 1.14.9 より新しい)');
  const m = await inst.readManifest(manifestUrl);
  assert(m.version === realVersion && m.sha256 === release.manifest.sha256, '転送をたどってインストーラーの情報(版・SHA-256)を読める');
  let badManifest = '';
  const badPath = path.join(tmp, 'bad.json');
  fs.writeFileSync(badPath, JSON.stringify({ version: 'latest', sha256: 'zz' }));
  await inst.readManifest(badPath).catch((e) => (badManifest = e.message));
  assert(/形式/.test(badManifest), '形式のおかしい情報は受け付けない');
  const ch = { installerUrl };
  const got = await inst.download(ch, m);
  assert(fs.existsSync(got) && fs.readFileSync(got).equals(payload), 'インストーラーを取ってきて、SHA-256 が合えば受け取る');
  let mismatch = '';
  await inst.download(ch, { ...m, sha256: 'a'.repeat(64) }).catch((e) => (mismatch = e.message));
  assert(/一致しません/.test(mismatch) && !fs.existsSync(got), '中身が公開情報と違うインストーラーは使わず、消す');
  const plain = await inst.check(tmp, '0.0.1');
  assert(process.platform === 'win32' || plain.supported === false, 'インストーラーで入れた PC でなければ、この道は使わない');
  assert(inst.channel(tmp).name === 'main' && /releases\/latest\/download\/MailApp-Setup\.json$/.test(inst.channel(tmp).manifestUrl), 'メインは「最新版」のリリースの MailApp-Setup を見る');
  fs.writeFileSync(path.join(tmp, 'org-presets.json'), '[]');
  assert(inst.channel(tmp).name === 'staff' && /staff-installer\/MailApp-Staff-Setup\.exe$/.test(inst.channel(tmp).installerUrl), '職員用(org-presets.json あり)は staff-installer の MailApp-Staff-Setup を見る');
  fs.rmSync(path.join(tmp, 'org-presets.json'));

  // ---- 「古い PC」役: このリポジトリの複製から .git を消し、版を 0.0.1 に見せる ----
  const app = path.join(tmp, 'app');
  git(tmp, ['clone', '-q', ROOT, app]);
  fs.rmSync(path.join(app, 'org-presets.json'), { force: true }); // 職員用のブランチで動かしても同じ手順で確かめる
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(app, 'node_modules'), 'junction');
  for (const line of git(ROOT, ['status', '--porcelain']).split('\n')) {
    const mm = line.match(/^(?: ?[MA]M?|\?\?) (.+)$/); // まだコミットしていない手元の変更も試せるように写す
    if (!mm || mm[1] === 'package.json' || mm[1] === 'package-lock.json' || !fs.existsSync(path.join(ROOT, mm[1]))) continue;
    if (fs.statSync(path.join(ROOT, mm[1])).isDirectory()) continue;
    fs.mkdirSync(path.dirname(path.join(app, mm[1])), { recursive: true });
    fs.copyFileSync(path.join(ROOT, mm[1]), path.join(app, mm[1]));
  }
  fs.renameSync(path.join(app, '.git'), path.join(tmp, 'git-backup'));
  const pkgPath = path.join(app, 'package.json');
  const setVersion = (v) => {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.version = v;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  };
  setVersion('0.0.1');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir);
  // 「インストーラー」役: 動いているアプリを止め、新しい版を置き、起動し直す(実物と同じ順)
  const fake = path.join(tmp, 'fake-installer.js');
  const argsLog = path.join(tmp, 'installer-args.json');
  fs.writeFileSync(
    fake,
    `const fs = require('fs'); const path = require('path'); const { execFileSync, spawn } = require('child_process');
const args = process.argv.slice(2);
const dir = args.find((a) => a.startsWith('/DIR=')).slice(5);
const relaunch = (args.find((a) => a.startsWith('/RELAUNCHARGS=')) || '=').split('=')[1];
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args));
const pidPath = path.join(dir, 'mailapp-supervisor.pid');
const pid = Number(fs.readFileSync(pidPath, 'utf8'));
fs.rmSync(pidPath, { force: true });
try { process.kill(pid, 'SIGKILL'); } catch {}
for (let i = 0; i < 20; i++) { try { execFileSync('pkill', ['-f', path.join(dir, 'server.js')]); } catch { break; } }
setTimeout(() => {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  pkg.version = ${JSON.stringify(realVersion)};
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\\n');
  const env = { ...process.env };
  if (/quiet/.test(relaunch)) env.NO_BROWSER = '1';
  spawn(process.execPath, [path.join(dir, 'scripts', 'start.js')], { cwd: dir, env, detached: true, stdio: 'ignore' }).unref();
}, 1500);
`
  );
  const statusPath = path.join(app, 'mailapp-update.json');
  const readStatus = () => {
    try {
      return JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    } catch {
      return {};
    }
  };
  const start = (extra = {}) => {
    const sup = spawn(process.execPath, [path.join(app, 'scripts', 'start.js')], {
      cwd: app,
      env: {
        ...process.env,
        PORT: String(PORT),
        DATA_DIR: dataDir,
        HOME: tmp,
        NO_BROWSER: '1', // 起動時に画面は開かない(入れ直しのあとに開くかどうかは別に確かめる)
        SYNC_DISABLED: '1',
        NO_UPDATE: '',
        MAILAPP_UPDATE_HOURS: '25-25',
        MAILAPP_UPDATE_CHECK_MS: '3600000',
        MAILAPP_INSTALLER_MANIFEST_URL: manifestUrl,
        MAILAPP_INSTALLER_URL: installerUrl,
        MAILAPP_INSTALLER_EXEC: JSON.stringify([process.execPath, fake]),
        ...extra,
      },
      stdio: 'ignore',
      detached: true,
    });
    sup.unref();
    return sup;
  };
  const stopAll = async () => {
    try {
      const pid = Number(fs.readFileSync(path.join(app, 'mailapp-supervisor.pid'), 'utf8'));
      fs.rmSync(path.join(app, 'mailapp-supervisor.pid'), { force: true });
      process.kill(pid, 'SIGKILL');
    } catch {}
    for (let i = 0; i < 10 && (await version()); i++) {
      try {
        execFileSync('pkill', ['-f', path.join(app, 'server.js')]);
      } catch {}
      await sleep(500);
    }
    await sleep(500);
  };

  try {
    console.log('== 画面の「今すぐ更新」だけで、インストーラーでの入れ直しまで終わる ==');
    start();
    assert((await waitFor(async () => (await version()) === '0.0.1')) === true, '自動更新の部品(.git)が無い古い PC として起動する (v0.0.1)');
    await sleep(1500);
    assert(readStatus().startup?.result === 'disabled', `起動時の更新は「通常の更新はできない」と記録される (実際: ${readStatus().startup?.result})`);
    const st0 = await (await fetch(`http://127.0.0.1:${PORT}/api/sync/status`)).json();
    assert(st0.installerUpdate === true, '画面には「インストーラーで自動的に入れ直せる PC」と伝わる');
    const t0 = Date.now();
    const r = await fetch(`http://127.0.0.1:${PORT}/api/update/now`, { method: 'POST' });
    assert(r.ok, '画面からの更新の依頼を受け付ける');
    const done = await waitFor(async () => (await version()) === realVersion, 90);
    assert(done === true, `依頼だけで本来の版(v${realVersion})になり、起動し直される (実際: v${await version()})`);
    await sleep(1500);
    const args = JSON.parse(fs.readFileSync(argsLog, 'utf8'));
    assert(args.includes('/VERYSILENT') && args.includes('/SUPPRESSMSGBOXES') && args.includes(`/DIR=${app}`) && args.includes('/RELAUNCH=1'), `インストーラーは画面なしで、今の場所へ入れ直し、起動し直すよう指示される (実際: ${args.slice(1).join(' ')})`);
    assert(args.includes('/RELAUNCHARGS='), '画面が開いていないときの依頼(アイコンの押し直し)なら、入れ直しのあとに画面を開く');
    assert(fs.readFileSync(args[0]).equals(payload), '動かしたのは、取ってきて中身を確かめたインストーラー');
    const st1 = readStatus();
    assert(st1.installer?.state === 'done' && st1.installer.from === '0.0.1' && st1.installer.version === realVersion, `入れ直しの結果が記録される (実際: ${JSON.stringify(st1.installer)})`);
    assert(st1.installer.at >= t0, '記録は今回の依頼のもの');
    await stopAll();

    console.log('== 放置中の自動更新でも入れ直す。同じ版を何度も取りに行かない ==');
    setVersion('0.0.1');
    release.hits.exe = 0;
    start({ MAILAPP_UPDATE_CHECK_MS: '2000', MAILAPP_UPDATE_HOURS: '0-24' });
    assert((await waitFor(async () => (await version()) === '0.0.1')) === true, '再び古い版として起動する');
    const avail = await waitFor(async () => readStatus().available === true && readStatus().via === 'installer', 20, 500);
    assert(avail === true && readStatus().availableVersion === realVersion, `新しい版があることはインストーラーの情報で分かる(画面に「新しい版があります」と出る) (実際: ${readStatus().availableVersion})`);
    await sleep(6000);
    assert((await version()) === '0.0.1' && release.hits.exe === 0, '同じ版の入れ直しを試したばかりなら、自動では取りに行かない(失敗の繰り返しで通信を使い続けない)');
    await stopAll();
    start({ MAILAPP_UPDATE_CHECK_MS: '2000', MAILAPP_UPDATE_HOURS: '0-24', MAILAPP_INSTALLER_RETRY_MS: '1' });
    const auto = await waitFor(async () => (await version()) === realVersion, 90);
    assert(auto === true && release.hits.exe === 1, `待ち時間が明ければ、何も押さなくても入れ直して本来の版になる (実際: v${await version()})`);
    await sleep(1500);
    const args2 = JSON.parse(fs.readFileSync(argsLog, 'utf8'));
    assert(args2.includes('/RELAUNCHARGS=quiet'), '自動のときは、入れ直しのあとに画面を開かない');
    await stopAll();

    console.log('== 中身が合わないインストーラーは動かさない ==');
    setVersion('0.0.1');
    fs.rmSync(argsLog, { force: true });
    release.payload = Buffer.from('tampered'); // 情報(SHA-256)と違う中身
    start();
    assert((await waitFor(async () => (await version()) === '0.0.1')) === true, '古い版として起動する');
    await fetch(`http://127.0.0.1:${PORT}/api/update/now`, { method: 'POST' });
    const failed = await waitFor(async () => readStatus().startup?.manual && readStatus().startup.result === 'failed', 30);
    assert(failed === true && /一致しません/.test(readStatus().startup.error || '') && !fs.existsSync(argsLog), `中身が合わなければ入れ直さず、理由を記録する (実際: ${readStatus().startup?.error})`);
    assert((await version()) === '0.0.1', 'アプリは古い版のまま動き続ける(壊さない)');
  } finally {
    await stopAll();
    relServer.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n結果: 失敗 ${failures}`);
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
