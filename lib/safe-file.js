// 設定・アドレス帳・下書きなど、失うと困るファイルの読み書き。
//
// 書く: いきなり上書きすると、書いている途中で電源が切れた・強制終了されたときに、中身が途切れたファイルが残る。
//   次に読むと「何も無い」と同じ扱いになり、そのまま保存されて設定や下書きが消える。
//   そこで、別の名前で書き終えてから、名前を付け替えて置き換える(途中で止まっても、元のファイルが残る)。
// 読む: ウイルス対策ソフトやバックアップが一瞬つかんでいて読めないことがある。これを「何も無い」と取り違えると、
//   次の保存で中身を消してしまう。少し待って読み直し、それでも読めなければ、最後に読めた中身を使う。
const fs = require('fs');

const lastGood = new Map(); // ファイル → 最後に読み書きできた中身(文字)
const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES', 'EIO', 'EMFILE', 'ENFILE']);
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function retryBusy(fn, times = 6) {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (err) {
      if (!BUSY.has(err.code) || i >= times - 1) throw err;
      nap(20 * (i + 1));
    }
  }
}

// flush: 置き換える前に、中身がディスクに届くのを待つ(電源断に備える)
// remember: 読めなくなったときのために、中身を覚えておく(大きいファイルでは false)
function writeFileSafe(file, text, { mode, flush = true, remember = true } = {}) {
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    const fd = fs.openSync(tmp, 'w', mode);
    try {
      fs.writeFileSync(fd, text);
      if (flush) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    retryBusy(() => fs.renameSync(tmp, file));
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    if (!BUSY.has(err.code)) throw err; // (空きが無い など。元のファイルはそのまま残っている)
    fs.writeFileSync(file, text, mode ? { mode } : undefined); // 付け替えられない環境では、これまでどおり上書きする
  }
  if (remember) lastGood.set(file, text);
}

function readJsonSafe(file, fallback, { remember = true } = {}) {
  let text;
  try {
    text = retryBusy(() => fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') {
      lastGood.delete(file);
      return fallback;
    }
    if (lastGood.has(file)) return JSON.parse(lastGood.get(file));
    throw err; // 「何も無い」とは扱わない(次の保存で消してしまわないように)
  }
  try {
    const value = JSON.parse(text);
    if (remember) lastGood.set(file, text);
    return value;
  } catch {
    if (lastGood.has(file)) return JSON.parse(lastGood.get(file));
    // 壊れている: 後から取り出せるように別の名前で残し、無いものとして始める
    const keep = `${file}.broken-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      fs.renameSync(file, keep);
      console.error(`ファイルが壊れていたため、別の名前で残しました: ${keep}`);
    } catch {}
    return fallback;
  }
}

module.exports = { writeFileSafe, readJsonSafe };
