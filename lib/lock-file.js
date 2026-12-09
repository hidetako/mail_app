// 「いま自分がやっている」という控え(ファイル)を、複数の処理のあいだで 1 つだけが取れるようにする。
//
// 控えは「無ければ作る」で取るので、同時に走っても作れるのは 1 つだけ。ただし、作った直後・中身を書き込む前の
// 一瞬に別の処理が読むと、中身が空で「誰のものでもない古い控え」に見えてしまう。以前はそれを片付けて取り直して
// いたため、ごくまれに二つの処理が両方とも「取れた」と思い込んでいた(= 窓が二つ開く)。
// 中身が読めなくても、できたばかりのファイルなら「取られている」と見なす
const fs = require('fs');

const FRESH_MS = 10 * 1000; // 中身が読めない控えを「書き込みの途中」と見なす時間

function pidAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// ほかの処理が控えを持っているか。ms: 控えの有効期間。checkPid: 取った処理が生きていることも確かめる
function lockHeld(file, ms, { checkPid = false } = {}) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false; // 控えが無い
  }
  try {
    const l = JSON.parse(text);
    if (checkPid && Number(l.pid) === process.pid) return false; // 自分のもの
    if (!(Date.now() - (l.at || 0) < ms)) return false;
    return checkPid ? pidAlive(Number(l.pid)) : true;
  } catch {
    // 中身が読めない: 作った直後で、まだ書き込まれていないのかもしれない
    try {
      return Date.now() - fs.statSync(file).mtimeMs < Math.min(FRESH_MS, ms);
    } catch {
      return false;
    }
  }
}

// 控えを取る(取れたら true)
function claimLock(file, ms, opts = {}) {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(file, 'wx');
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') return true; // 控えを書けない環境では、処理を止めない
      if (lockHeld(file, ms, opts)) return false;
      try {
        fs.rmSync(file, { force: true }); // 古い控えは片付けて取り直す
      } catch {}
    }
  }
  return !lockHeld(file, ms, opts);
}

// 自分の控えを外す
function releaseLock(file) {
  try {
    if (Number(JSON.parse(fs.readFileSync(file, 'utf8')).pid) === process.pid) fs.rmSync(file, { force: true });
  } catch {}
}

module.exports = { pidAlive, lockHeld, claimLock, releaseLock };
