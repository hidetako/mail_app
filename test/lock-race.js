// 控え(lib/lock-file.js)は、同時に何個の処理が取りに来ても 1 つだけが取れることの確認。
// 起動口が二つ同時に走ったとき(アイコンの連打)に窓が二つ開かないための土台。
// 使い方: node test/lock-race.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROUNDS = Number(process.env.ROUNDS) || 40;
const PROCS = 6;
const lib = path.join(__dirname, '..', 'lib', 'lock-file.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailapp-lock-'));

// 決めた時刻まで待ってから一斉に取りに行く(取れたかどうかを出力し、しばらく生きている)
const child = `
const { claimLock } = require(${JSON.stringify(lib)});
const [file, at, checkPid] = process.argv.slice(1);
while (Date.now() < Number(at)) {}
console.log(claimLock(file, 60000, { checkPid: checkPid === '1' }) ? 'won' : 'lost');
setTimeout(() => {}, 400);
`;

function round(i, checkPid) {
  const file = path.join(dir, `lock-${checkPid ? 'pid' : 'time'}-${i}.json`);
  const at = Date.now() + 250;
  return Promise.all(
    Array.from({ length: PROCS }, () =>
      new Promise((resolve) => {
        const p = spawn(process.execPath, ['-e', child, file, String(at), checkPid ? '1' : '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.on('exit', () => resolve(out.trim()));
      })
    )
  ).then((r) => r.filter((x) => x === 'won').length);
}

(async () => {
  let bad = 0;
  for (const checkPid of [true, false]) {
    const winners = [];
    for (let i = 0; i < ROUNDS; i++) winners.push(await round(i, checkPid));
    const wrong = winners.filter((n) => n !== 1);
    console.log(`  ${wrong.length ? '❌' : '✅'} ${PROCS} 個の処理が同時に取りに来ても、取れるのは毎回 1 つだけ (${checkPid ? '起動の控え' : '窓を開く控え'}: ${ROUNDS} 回中、外れ ${wrong.length} 回${wrong.length ? ` [${wrong.join(',')}]` : ''})`);
    bad += wrong.length;
  }
  // 古い控え(取った処理がもういない)は、取り直せる
  const { claimLock } = require(lib);
  const stale = path.join(dir, 'stale.json');
  fs.writeFileSync(stale, JSON.stringify({ pid: 999999999, at: Date.now() }));
  const okStale = claimLock(stale, 60000, { checkPid: true });
  // 時間の切れた控えも取り直せる
  const old = path.join(dir, 'old.json');
  fs.writeFileSync(old, JSON.stringify({ pid: process.pid + 1, at: Date.now() - 120000 }));
  const okOld = claimLock(old, 60000);
  // 中身の読めない古いファイル(壊れた控え)が残っていても、取り直せる(起動できなくなることはない)
  const broken = path.join(dir, 'broken.json');
  fs.writeFileSync(broken, '');
  fs.utimesSync(broken, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  const okBroken = claimLock(broken, 60000, { checkPid: true });
  console.log(`  ${okStale && okOld && okBroken ? '✅' : '❌'} 持ち主のいない控え・期限の切れた控え・壊れた控えは、取り直せる (${okStale} / ${okOld} / ${okBroken})`);
  if (!(okStale && okOld && okBroken)) bad++;
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n結果: 失敗 ${bad}`);
  process.exit(bad ? 1 : 0);
})();
