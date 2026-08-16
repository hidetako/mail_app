// アプリが動いているか(ポートが開いているか)だけを調べる小さな確認用。
// 開いていれば終了コード 0、開いていなければ 1。
// 起動用スクリプトから「待たされない確認」として呼ぶ。
const net = require('net');

const port = Number(process.env.PORT) || 3000;
const sock = net.connect({ port, host: '127.0.0.1' });
const finish = (open) => {
  sock.destroy();
  process.exit(open ? 0 : 1);
};

sock.setTimeout(1000);
sock.on('connect', () => finish(true));
sock.on('timeout', () => finish(false));
sock.on('error', () => finish(false));
